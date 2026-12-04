import type { RestoreCandidate } from "../src/station-restore.js";
import type { StationWorld } from "./fakes/station-world.js";

import { describe, expect, test } from "bun:test";

import { endSession } from "../src/commands/session-stop.js";
import { messagesFor } from "../src/messages.js";
import { apiFail, apiOk } from "../src/output.js";
import { readOwnerEndedAt } from "../src/session-owner-end.js";
import { readSession } from "../src/session-core.js";
import { DOCKER_VALUE, RUN_KEY, STARTUP_APPROVED_KEY } from "../src/station-docker.js";
import { collectCandidates, RESTORE_STATE_FILE, restoreSessions, selectSessions } from "../src/station-restore.js";
import { BOOT_ZERO, createStationWorld, STATION_ROOT } from "./fakes/station-world.js";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const NOW = BOOT_ZERO + 2 * MINUTE;
const OPTIONS = { bootStartMs: BOOT_ZERO, nowMs: NOW, maxAgeMs: 48 * HOUR, max: 6 };
const iso = (ms: number): string => new Date(ms).toISOString();
const microseconds = (ms: number): string => iso(ms).replace("Z", "123Z");

const process = (startedMs: number, createdMs: number | null = startedMs - 1000) => ({ pid: 100, pidCreated: createdMs === null ? null : microseconds(createdMs), startedAt: iso(startedMs) });
const candidate = (id: string, overrides: Partial<RestoreCandidate> = {}): RestoreCandidate => ({
	id, cwd: `/work/${id}`, cwdExists: true, processes: [process(BOOT_ZERO - 3 * HOUR)], live: false, lastActivityMs: BOOT_ZERO - HOUR, ownerEndedAtMs: null, ...overrides,
});
const reasons = (candidates: RestoreCandidate[], options = OPTIONS) => Object.fromEntries(selectSessions(candidates, options).skipped.map((skip) => [skip.id, skip.reason]));

describe("which sessions count as open at shutdown", () => {
	test("a session whose process file survived the reboot, recent, with its folder, is selected", () => {
		expect(selectSessions([candidate("a")], OPTIONS)).toEqual({ selected: [candidate("a")], skipped: [] });
	});

	test("a session that is running now is left alone", () => expect(reasons([candidate("a", { live: true })])).toEqual({ a: "running" }));

	test("a clean end deletes the process file, so a session with none was closed on purpose", () => expect(reasons([candidate("a", { processes: [] })])).toEqual({ a: "clean-end" }));

	test("a process that started after the boot did not die with it", () => {
		expect(reasons([candidate("a", { processes: [process(BOOT_ZERO + MINUTE)] })])).toEqual({ a: "not-before-boot" });
		// One process from before the boot is enough, however many newer files there are.
		expect(selectSessions([candidate("a", { processes: [process(BOOT_ZERO + MINUTE), process(BOOT_ZERO - 2 * HOUR)] })], OPTIONS).selected).toHaveLength(1);
	});

	test("a process with no creation time proves nothing about the boot", () => expect(reasons([candidate("a", { processes: [process(BOOT_ZERO - HOUR, null)] })])).toEqual({ a: "not-before-boot" }));

	test("a session the owner ended after its last process started is not brought back, one resumed later is", () => {
		const started = BOOT_ZERO - 3 * HOUR;
		expect(reasons([candidate("a", { ownerEndedAtMs: started + HOUR })])).toEqual({ a: "owner-ended" });
		expect(reasons([candidate("a", { ownerEndedAtMs: started - HOUR })])).toEqual({});
		// Ended at the very moment of its newest start: the owner's end wins (a stop is never earlier than the start it stops).
		expect(reasons([candidate("a", { ownerEndedAtMs: started })])).toEqual({ a: "owner-ended" });
	});

	test("a session idle for longer than the age bound is too old, and one with no known activity too", () => {
		expect(reasons([candidate("a", { lastActivityMs: NOW - 48 * HOUR - 1 })])).toEqual({ a: "too-old" });
		expect(reasons([candidate("b", { lastActivityMs: NOW - 48 * HOUR })])).toEqual({});
		expect(reasons([candidate("c", { lastActivityMs: null })])).toEqual({ c: "too-old" });
	});

	test("a session whose directory is gone is skipped before it counts against the cap", () => {
		const result = selectSessions([candidate("gone", { cwdExists: false, lastActivityMs: BOOT_ZERO - 1 }), candidate("a"), candidate("b")], { ...OPTIONS, max: 2 });
		expect(result.selected.map((entry) => entry.id)).toEqual(["a", "b"]);
		expect(result.skipped).toEqual([{ id: "gone", reason: "no-directory" }]);
	});

	test("the most recent come first and the cap cuts the rest", () => {
		const list = ["old", "newest", "mid", "oldest"].map((id, index) => candidate(id, { lastActivityMs: [BOOT_ZERO - 5 * HOUR, BOOT_ZERO - MINUTE, BOOT_ZERO - 2 * HOUR, BOOT_ZERO - 9 * HOUR][index] ?? null }));
		const result = selectSessions(list, { ...OPTIONS, max: 3 });
		expect(result.selected.map((entry) => entry.id)).toEqual(["newest", "mid", "old"]);
		expect(result.skipped).toEqual([{ id: "oldest", reason: "over-cap" }]);
	});

	test("a cap of zero selects nothing", () => expect(selectSessions([candidate("a")], { ...OPTIONS, max: 0 }).selected).toEqual([]));
});

const ID = (n: number): string => `${String(n).padStart(8, "0")}-1111-1111-1111-111111111111`;
const sessionsDir = `${STATION_ROOT}/sessions`;

// A session record the way the hooks leave it: the record, a process file, a transcript.
const seedSession = (world: StationWorld, n: number, options: { startedMs?: number; activityMs?: number; processStartedMs?: number | null; cwd?: string } = {}): string => {
	const id = ID(n);
	const cwd = options.cwd ?? `/work/p${n}`;
	world.harness.fs.directories.add(cwd);
	world.harness.fs.seed(`${sessionsDir}/${id}.json`, JSON.stringify({ session_id: id, cwd, transcript_path: `/transcripts/${id}.jsonl`, config_dir: "", started_at: iso(BOOT_ZERO - 5 * HOUR) }));
	if (options.processStartedMs !== null) {
		const started = options.processStartedMs ?? BOOT_ZERO - 3 * HOUR;
		world.harness.fs.seed(`${sessionsDir}/${id}/processes/${100 + n}.json`, JSON.stringify({ pid: 100 + n, pid_created: microseconds(started - 1000), started_at: iso(started) }));
	}
	world.harness.fs.seed(`/transcripts/${id}.jsonl`, "{}\n");
	world.harness.fs.mtimes.set(`/transcripts/${id}.jsonl`, options.activityMs ?? BOOT_ZERO - HOUR - n * MINUTE);
	return id;
};

const launches = (world: StationWorld) => {
	const started: string[] = [];
	// The first message each launch was given, by session (null: none).
	const prompts: Record<string, string | null> = {};
	const launch = async (_runtime: unknown, session: { id: string }, _mode: string | null, prompt: string | null) => { started.push(session.id); prompts[session.id] = prompt; return apiOk({}); };
	return { started, prompts, launch: launch as Parameters<typeof restoreSessions>[2] };
};
// Transcript records, as the CLI writes them (docs/superpowers/specs/telegram-hub-design.md, "Transcript file").
const assistant = (stop: string | null, content: unknown[] = [{ type: "text", text: "x" }]) => ({ type: "assistant", message: { id: "m", role: "assistant", stop_reason: stop, content } });
const human = (text: string) => ({ type: "user", origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content: text } });
const toolResult = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } };
const seedTranscript = (world: StationWorld, id: string, records: unknown[]): void => {
	world.harness.fs.seed(`/transcripts/${id}.jsonl`, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
	world.harness.fs.mtimes.set(`/transcripts/${id}.jsonl`, BOOT_ZERO - HOUR);
};
const eventTexts = (world: StationWorld): Array<{ type: string; text: string }> =>
	(world.harness.fs.files.get(`${STATION_ROOT}/events.jsonl`) ?? "").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { type: string; text: string });

describe("restoring after a reboot", () => {
	test("every selected session is launched in order, newest first, with a gap between launches, and each gets one notice", async () => {
		const world = createStationWorld();
		const [a, b, c] = [seedSession(world, 1), seedSession(world, 2), seedSession(world, 3)];
		const { started, launch } = launches(world);
		const result = await restoreSessions(world.runtime, { dryRun: false, force: false }, launch);
		expect(result).toMatchObject({ ok: true, value: { status: "done", restored: [a, b, c], failed: [] } });
		expect(started).toEqual([a, b, c]);
		// The default gap, 5 s, between launches and not before the first.
		expect(world.harness.sleeps.filter((ms) => ms === 5000)).toHaveLength(2);
		const notices = eventTexts(world).filter((event) => event.type === "session-restored");
		expect(notices).toHaveLength(3);
		expect(notices[0]?.text).toContain("restored after the reboot");
		expect(notices[0]?.text).toContain("p1");
	});

	// Wake-up: a session the reboot cut off mid-work gets the first message, the others open and wait. Mutation checks by hand: forcing the
	// verdict to idle fails the first two tests; passing the prompt to every launch fails the idle one; dropping `woken` fails the result checks.
	test("a session cut off after a tool call or a user message is launched with the first message, an idle one without", async () => {
		const world = createStationWorld();
		const [tool, answered, asked, results] = [seedSession(world, 1), seedSession(world, 2), seedSession(world, 3), seedSession(world, 4)];
		seedTranscript(world, tool, [human("go"), assistant("tool_use", [{ type: "tool_use", id: "t", name: "Bash", input: {} }])]);
		seedTranscript(world, answered, [human("go"), assistant("tool_use"), toolResult, assistant("end_turn")]);
		seedTranscript(world, asked, [assistant("end_turn"), human("next")]);
		seedTranscript(world, results, [human("go"), assistant("tool_use"), toolResult]);
		const { prompts, launch } = launches(world);
		const result = await restoreSessions(world.runtime, { dryRun: false, force: false }, launch);
		const wake = "The station rebooted; continue the interrupted work from where it stopped.";
		expect(prompts).toEqual({ [tool]: wake, [answered]: null, [asked]: wake, [results]: wake });
		expect(result).toMatchObject({ ok: true, value: { restored: [tool, answered, asked, results], woken: [tool, asked, results] } });
		const notices = eventTexts(world).filter((event) => event.type === "session-restored");
		expect(notices.map((event) => event.text.includes("first message"))).toEqual([true, false, true, true]);
		expect(JSON.parse(world.harness.fs.files.get(`${STATION_ROOT}/station/${RESTORE_STATE_FILE}`) ?? "{}")).toMatchObject({ woken: [tool, asked, results] });
	});

	test("the first message is in the station language, and a failed launch is not counted as woken", async () => {
		const world = createStationWorld();
		const [one, two] = [seedSession(world, 1), seedSession(world, 2)];
		seedTranscript(world, one, [human("go")]);
		seedTranscript(world, two, [human("go")]);
		const prompts: Array<string | null> = [];
		const launch = (async (_runtime: unknown, session: { id: string }, _mode: string | null, prompt: string | null) => { prompts.push(prompt); return session.id === one ? apiFail("launch-failed", "no terminal") : apiOk({}); }) as Parameters<typeof restoreSessions>[2];
		const result = await restoreSessions({ ...world.runtime, language: "ru" }, { dryRun: false, force: false }, launch);
		const wakePrompt = messagesFor("ru").station.wakePrompt();
		expect(prompts).toEqual([wakePrompt, wakePrompt]);
		expect(result).toMatchObject({ ok: true, value: { restored: [two], woken: [two], failed: [{ id: one, code: "launch-failed" }] } });
	});

	test("the first message travels on a cmd.exe line, so neither language holds a character cmd.exe treats specially", async () => {
		for (const language of ["en", "ru"] as const) expect(messagesFor(language).station.wakePrompt()).not.toMatch(/["%^&|<>!]/);
	});

	test("a dry run lists the sessions it would wake, and launches nothing", async () => {
		const world = createStationWorld();
		const [cut, idle] = [seedSession(world, 1), seedSession(world, 2)];
		seedTranscript(world, cut, [human("go")]);
		seedTranscript(world, idle, [human("go"), assistant("end_turn")]);
		const { started, launch } = launches(world);
		expect(await restoreSessions(world.runtime, { dryRun: true, force: false }, launch)).toMatchObject({ ok: true, value: { status: "dry-run", selected: [cut, idle], woken: [cut], restored: [] } });
		expect(started).toEqual([]);
	});

	test("the cap is a setting, and the sessions over it are reported, not launched", async () => {
		const world = createStationWorld();
		world.harness.fs.seed(`${STATION_ROOT}/station/config.json`, JSON.stringify({ restoreMax: 2 }));
		for (const n of [1, 2, 3, 4]) seedSession(world, n);
		const { started, launch } = launches(world);
		const result = await restoreSessions(world.runtime, { dryRun: false, force: false }, launch);
		expect(started).toEqual([ID(1), ID(2)]);
		expect(result).toMatchObject({ ok: true, value: { skipped: [{ id: ID(3), reason: "over-cap" }, { id: ID(4), reason: "over-cap" }], config: { restoreMax: 2 } } });
	});

	test("a failed launch is reported with a warning notice and does not stop the next one", async () => {
		const world = createStationWorld();
		seedSession(world, 1);
		seedSession(world, 2);
		const started: string[] = [];
		const launch = async (_runtime: unknown, session: { id: string }) => { started.push(session.id); return session.id === ID(1) ? apiFail("launch-failed", "no terminal") : apiOk({}); };
		const result = await restoreSessions(world.runtime, { dryRun: false, force: false }, launch as Parameters<typeof restoreSessions>[2]);
		expect(started).toEqual([ID(1), ID(2)]);
		expect(result).toMatchObject({ ok: true, value: { restored: [ID(2)], failed: [{ id: ID(1), code: "launch-failed" }] } });
		expect(eventTexts(world).map((event) => event.type)).toEqual(["session-restore-failed", "session-restored"]);
	});

	test("it runs once per boot: a second logon of the same boot launches nothing, --force does, a new boot does", async () => {
		const world = createStationWorld();
		seedSession(world, 1);
		const { started, launch } = launches(world);
		await restoreSessions(world.runtime, { dryRun: false, force: false }, launch);
		expect(await restoreSessions(world.runtime, { dryRun: false, force: false }, launch)).toMatchObject({ ok: true, value: { status: "already-restored", restored: [] } });
		expect(started).toHaveLength(1);
		await restoreSessions(world.runtime, { dryRun: false, force: true }, launch);
		expect(started).toHaveLength(2);
		world.clock.now += 3 * HOUR;
		world.boot("restart");
		// The new boot: the old process files predate it, so the same session is open at shutdown again.
		await restoreSessions(world.runtime, { dryRun: false, force: false }, launch);
		expect(started).toHaveLength(3);
	});

	test("across a Fast Startup resume, the sessions open at shutdown are restored though the uptime says they started after the boot", async () => {
		const world = createStationWorld();
		// The machine cold-started at BOOT_ZERO; the owner opened these during the day, and "Shut down" logged the user off at +10 h.
		const open = seedSession(world, 1, { processStartedMs: BOOT_ZERO + 30 * MINUTE, activityMs: BOOT_ZERO + 9 * HOUR });
		const closed = seedSession(world, 2, { processStartedMs: null });
		world.clock.now = BOOT_ZERO + 10 * HOUR;
		// Power on the next morning: the kernel resumes from the image (the uptime goes on), Autologon signs in, the task fires.
		world.clock.now += 12 * HOUR;
		world.boot("fast-startup");
		world.clock.now += 40_000;
		// A session that started after the resume, of this boot, and left its file behind, is not a casualty of it.
		const afterResume = seedSession(world, 3, { processStartedMs: world.clock.now - 10_000, activityMs: world.clock.now - 5_000 });
		const { started, launch } = launches(world);
		const dry = await restoreSessions(world.runtime, { dryRun: true, force: false }, launch);
		expect(dry).toMatchObject({ ok: true, value: { status: "dry-run", selected: [open] } });
		expect(dry.ok && dry.value.skipped).toEqual(expect.arrayContaining([{ id: closed, reason: "clean-end" }, { id: afterResume, reason: "not-before-boot" }]));
		// The same selection by the old rule (this boot began at now - uptime) would have lost the session: it started after that.
		expect(world.uptimeMs()).toBeGreaterThan(22 * HOUR);
		expect(BOOT_ZERO + 30 * MINUTE).toBeGreaterThan(world.clock.now - world.uptimeMs());
		const real = await restoreSessions(world.runtime, { dryRun: false, force: false }, launch);
		expect(real).toMatchObject({ ok: true, value: { status: "done", restored: [open] } });
		expect(started).toEqual([open]);
		expect(JSON.parse(world.harness.fs.files.get(`${STATION_ROOT}/station/${RESTORE_STATE_FILE}`) ?? "{}")).toMatchObject({ bootId: expect.stringContaining("@") });
		// The owner's later sign-in of the same resumed boot restores nothing more.
		world.clock.now += 3 * HOUR;
		expect(await restoreSessions(world.runtime, { dryRun: false, force: false }, launch)).toMatchObject({ ok: true, value: { status: "already-restored" } });
	});

	test("a restart restores the sessions of the boot it ended", async () => {
		const world = createStationWorld();
		const id = seedSession(world, 1, { processStartedMs: BOOT_ZERO + 30 * MINUTE });
		world.clock.now = BOOT_ZERO + 5 * HOUR;
		world.boot("restart");
		world.clock.now += 40_000;
		const { started, launch } = launches(world);
		expect(await restoreSessions(world.runtime, { dryRun: false, force: false }, launch)).toMatchObject({ ok: true, value: { restored: [id] } });
		expect(started).toEqual([id]);
	});

	test("an unreadable System log refuses the restore, with a reason, and launches nothing", async () => {
		const world = createStationWorld();
		seedSession(world, 1);
		world.eventLog.readable = false;
		const { started, launch } = launches(world);
		const result = await restoreSessions(world.runtime, { dryRun: false, force: false }, launch);
		expect(result).toMatchObject({ ok: false, error: { code: "station-boot" } });
		expect(started).toEqual([]);
		expect(world.harness.fs.files.has(`${STATION_ROOT}/station/${RESTORE_STATE_FILE}`)).toBe(false);
	});

	test("a dry run names the selection and changes nothing", async () => {
		const world = createStationWorld();
		const id = seedSession(world, 1);
		const { started, launch } = launches(world);
		const writes = world.harness.fs.operations.length;
		const result = await restoreSessions(world.runtime, { dryRun: true, force: false }, launch);
		expect(result).toMatchObject({ ok: true, value: { status: "dry-run", selected: [id], restored: [] } });
		expect(started).toEqual([]);
		expect(world.harness.fs.operations).toHaveLength(writes);
		expect(world.harness.fs.files.has(`${STATION_ROOT}/station/${RESTORE_STATE_FILE}`)).toBe(false);
	});

	test("a cap of zero turns the restore off", async () => {
		const world = createStationWorld();
		seedSession(world, 1);
		world.harness.fs.seed(`${STATION_ROOT}/station/config.json`, JSON.stringify({ restoreMax: 0 }));
		const { started, launch } = launches(world);
		expect(await restoreSessions(world.runtime, { dryRun: false, force: false }, launch)).toMatchObject({ ok: true, value: { status: "disabled" } });
		expect(started).toEqual([]);
	});

	// The hub's Scheduled Task goes back to Ready while the hub keeps running, so the wait asks the hub's process (src/hub-process.ts), found by its
	// command line. `service.isRunning` is the task's state in these worlds and says "not running" throughout: asking it would wait forever.
	const TELEGRAM_STATE = JSON.stringify({ mode: "dev", paths: { repo: "/repo", hub: "/hub" }, features: { telegram: true }, records: {}, badPairs: [], pendingHubRestart: null });
	const isHubQuery = (command: string, args: readonly string[]): boolean => command === "powershell.exe" && String(args.at(-1)).includes("Win32_Process");
	// A world whose process table answers the hub query with `answer(call)` (the pids, one per line) and counts the queries.
	const withHub = (world: StationWorld, answer: (call: number) => number[]) => {
		const state = { queries: 0, taskAsked: 0 };
		const run = world.runtime.process.run;
		const runtime = {
			...world.runtime,
			service: { ...world.runtime.service, isRunning: async () => { state.taskAsked += 1; return { ok: true as const, value: false }; } },
			process: {
				...world.runtime.process,
				run: async (command: string, args: readonly string[], options?: Parameters<typeof run>[2]) => {
					if (!isHubQuery(command, args)) return run(command, args, options);
					state.queries += 1;
					return { ok: true as const, value: { stdout: answer(state.queries).map((pid) => `${pid}\r\n`).join(""), stderr: "", exitCode: 0 } };
				},
			},
		};
		return { runtime, state };
	};

	test("a live hub process ends the wait at once, whatever state its task is in (the task is Ready while the hub runs)", async () => {
		const world = createStationWorld();
		world.harness.fs.seed(`${STATION_ROOT}/state.json`, TELEGRAM_STATE);
		seedSession(world, 1);
		const hub = withHub(world, () => [4100]);
		const { started, launch } = launches(world);
		expect(await restoreSessions(hub.runtime, { dryRun: false, force: false }, launch)).toMatchObject({ ok: true, value: { hub: "running" } });
		expect(hub.state.queries).toBe(1);
		expect(hub.state.taskAsked).toBe(0);
		expect(world.harness.sleeps.filter((ms) => ms === 5000)).toHaveLength(0);
		expect(started).toHaveLength(1);
	});

	test("it waits for the hub's process, up to the setting, and launches anyway when the hub never comes", async () => {
		const world = createStationWorld();
		world.harness.fs.seed(`${STATION_ROOT}/state.json`, TELEGRAM_STATE);
		seedSession(world, 1);
		const hub = withHub(world, (call) => (call >= 3 ? [4100] : []));
		const { started, launch } = launches(world);
		expect(await restoreSessions(hub.runtime, { dryRun: false, force: false }, launch)).toMatchObject({ ok: true, value: { hub: "running" } });
		expect(hub.state.queries).toBe(3);
		expect(world.harness.sleeps.filter((ms) => ms === 5000)).toHaveLength(2);
		expect(started).toHaveLength(1);

		const never = createStationWorld();
		never.harness.fs.seed(`${STATION_ROOT}/state.json`, TELEGRAM_STATE);
		never.harness.fs.seed(`${STATION_ROOT}/station/config.json`, JSON.stringify({ hubWaitMinutes: 1 }));
		seedSession(never, 1);
		const idle = withHub(never, () => []);
		const second = launches(never);
		expect(await restoreSessions(idle.runtime, { dryRun: false, force: false }, second.launch)).toMatchObject({ ok: true, value: { hub: "not-running" } });
		expect(second.started).toHaveLength(1);
		// A minute of waiting in five-second looks, on the injected clock.
		expect(never.harness.sleeps.filter((ms) => ms === 5000)).toHaveLength(12);
	});

	// Docker's engine: `docker info` answers with an exit code. `answer(call)` is the exit code of that call; the calls are counted.
	const FACTORY_STATE = JSON.stringify({ mode: "dev", paths: { repo: "/repo", hub: "/hub" }, features: { factory: true }, records: {}, badPairs: [], pendingHubRestart: null });
	const withDocker = (world: StationWorld, answer: (call: number) => number) => {
		const state = { probes: 0 };
		const run = world.runtime.process.run;
		const runtime = {
			...world.runtime,
			process: {
				...world.runtime.process,
				run: async (command: string, args: readonly string[], options?: Parameters<typeof run>[2]) => {
					if (command !== "docker") return run(command, args, options);
					state.probes += 1;
					return { ok: true as const, value: { stdout: "", stderr: "", exitCode: answer(state.probes) } };
				},
			},
		};
		return { runtime, state };
	};
	const dockerEvents = (world: StationWorld) => eventTexts(world).filter((event) => event.type === "docker-engine-down");

	test("an engine that never answers within the hub wait window gives one event, after the sessions launched", async () => {
		const world = createStationWorld();
		world.harness.fs.seed(`${STATION_ROOT}/state.json`, FACTORY_STATE);
		seedSession(world, 1);
		const docker = withDocker(world, () => 1);
		const { started, launch } = launches(world);
		expect(await restoreSessions(docker.runtime, { dryRun: false, force: false }, launch)).toMatchObject({ ok: true, value: { docker: "not-running" } });
		expect(started).toHaveLength(1);
		expect(dockerEvents(world)).toHaveLength(1);
		// The default window is five minutes: five-second looks on the injected clock, the first at once.
		expect(world.harness.sleeps.filter((ms) => ms === 5000)).toHaveLength(60);
		expect(docker.state.probes).toBe(61);
	});

	test("a down engine's event names the failing startup switch (the same check as status); with all three on it names none", async () => {
		const disabled = createStationWorld();
		disabled.harness.fs.seed(`${STATION_ROOT}/state.json`, FACTORY_STATE);
		disabled.setReg(RUN_KEY, DOCKER_VALUE, "docker -Autostart");
		disabled.setReg(STARTUP_APPROVED_KEY, DOCKER_VALUE, "bin:030000000000000000000000");
		disabled.harness.environment.set("APPDATA", "/appdata");
		disabled.harness.fs.seed("/appdata/Docker/settings-store.json", JSON.stringify({ AutoStart: true }));
		await restoreSessions(withDocker(disabled, () => 1).runtime, { dryRun: false, force: false }, launches(disabled).launch);
		expect(dockerEvents(disabled).map((event) => event.text)).toEqual([messagesFor("en").station.dockerEngineDown(5, "startup-disabled")]);
		expect(dockerEvents(disabled)[0]?.text).toContain("Task Manager, Startup apps");

		const allOn = createStationWorld();
		allOn.harness.fs.seed(`${STATION_ROOT}/state.json`, FACTORY_STATE);
		allOn.setReg(RUN_KEY, DOCKER_VALUE, "docker -Autostart");
		allOn.harness.environment.set("APPDATA", "/appdata");
		allOn.harness.fs.seed("/appdata/Docker/settings-store.json", JSON.stringify({ AutoStart: true }));
		await restoreSessions(withDocker(allOn, () => 1).runtime, { dryRun: false, force: false }, launches(allOn).launch);
		expect(dockerEvents(allOn).map((event) => event.text)).toEqual([messagesFor("en").station.dockerEngineDown(5, null)]);
	});

	test("an engine that answers late ends the wait with no event, one that answers at once is probed once, and no factory feature means no probe", async () => {
		const late = createStationWorld();
		late.harness.fs.seed(`${STATION_ROOT}/state.json`, FACTORY_STATE);
		const lateDocker = withDocker(late, (call) => (call >= 3 ? 0 : 1));
		expect(await restoreSessions(lateDocker.runtime, { dryRun: false, force: false }, launches(late).launch)).toMatchObject({ ok: true, value: { docker: "running" } });
		expect(lateDocker.state.probes).toBe(3);
		expect(dockerEvents(late)).toEqual([]);

		const off = createStationWorld();
		const offDocker = withDocker(off, () => 1);
		expect(await restoreSessions(offDocker.runtime, { dryRun: false, force: false }, launches(off).launch)).toMatchObject({ ok: true, value: { docker: "not-checked" } });
		expect(offDocker.state.probes).toBe(0);
		expect(dockerEvents(off)).toEqual([]);
	});

	// The hub itself starts a session when a topic message arrives, and the wait above can last minutes. Session 1 gets a live process during
	// the wait; session 2 has a terminal relay that holds its lock (the relay is up before the Claude process registers); session 3 is plain.
	// Reverting the check before the launch starts all three. (Mutation check by hand: removing the `runningNow` line fails this test.)
	test("a session that is running when its turn comes, by a process or by a relay holding its terminal lock, is skipped and never launched twice", async () => {
		const world = createStationWorld();
		world.harness.fs.seed(`${STATION_ROOT}/state.json`, TELEGRAM_STATE);
		const [one, two, three] = [seedSession(world, 1), seedSession(world, 2), seedSession(world, 3)];
		const relayPid = 777;
		const lockPath = `${STATION_ROOT}/terminals/${two}.lock`;
		world.harness.fs.seed(lockPath, JSON.stringify({ pid: relayPid, generation: "g", argv: [] }));
		world.harness.fs.mtimes.set(lockPath, BOOT_ZERO + 30_000);
		const table: Record<string, string | null> = { [String(relayPid)]: microseconds(BOOT_ZERO + 20_000) };
		world.runtime.process.createdAt = async (pids) => ({ ok: true, value: Object.fromEntries(pids.map((pid) => [String(pid), table[String(pid)] ?? null])) });
		// The first look at the hub finds none; by the second, the hub has started session 1.
		const hub = withHub(world, (call) => {
			if (call >= 2) table["101"] = microseconds(BOOT_ZERO - 3 * HOUR - 1000);
			return call >= 2 ? [4100] : [];
		});
		const { started, launch } = launches(world);
		const result = await restoreSessions(hub.runtime, { dryRun: false, force: false }, launch);
		expect(result).toMatchObject({ ok: true, value: { hub: "running", restored: [three], failed: [] } });
		expect(started).toEqual([three]);
		expect(result.ok && result.value.skipped).toEqual(expect.arrayContaining([{ id: one, reason: "running" }, { id: two, reason: "running" }]));
		expect(eventTexts(world).filter((event) => event.type === "session-restore-failed")).toEqual([]);
	});
});

describe("the records the rule reads", () => {
	test("a stale process file after the reboot is a candidate, a clean end is not, and nothing is deleted by looking", async () => {
		const world = createStationWorld();
		const crashed = seedSession(world, 1);
		const closed = seedSession(world, 2, { processStartedMs: null });
		const collected = await collectCandidates(world.runtime);
		expect(collected.ok).toBe(true);
		if (!collected.ok) return;
		const byId = new Map(collected.value.map((entry) => [entry.id, entry]));
		expect(byId.get(crashed)).toMatchObject({ live: false, cwdExists: true });
		expect(byId.get(crashed)?.processes).toHaveLength(1);
		expect(byId.get(closed)?.processes).toEqual([]);
		expect(selectSessions(collected.value, { bootStartMs: BOOT_ZERO, nowMs: NOW, maxAgeMs: 48 * HOUR, max: 6 }).selected.map((entry) => entry.id)).toEqual([crashed]);
		// The record whose transcript is gone is still there (lookupSession would have removed it).
		world.harness.fs.files.delete(`/transcripts/${crashed}.jsonl`);
		await collectCandidates(world.runtime);
		expect((await readSession(world.runtime, crashed)).ok).toBe(true);
	});

	test("a process that is still alive after the reboot makes the session running", async () => {
		const world = createStationWorld();
		const id = seedSession(world, 1);
		world.runtime.process.createdAt = async () => ({ ok: true, value: { "101": microseconds(BOOT_ZERO - 3 * HOUR - 1000) } });
		const collected = await collectCandidates(world.runtime);
		expect(collected.ok && collected.value.find((entry) => entry.id === id)?.live).toBe(true);
	});

	test("a session the owner stopped through rig is marked, and the marker beats the surviving process file", async () => {
		const world = createStationWorld();
		const id = seedSession(world, 1, { processStartedMs: NOW - HOUR });
		const created = microseconds(NOW - HOUR - 1000);
		let alive = true;
		world.runtime.process.createdAt = async () => ({ ok: true, value: { "101": alive ? created : null } });
		world.runtime.process.killTree = async () => { alive = false; return { ok: true, value: undefined }; };
		const record = await readSession(world.runtime, id);
		if (!record.ok) throw new Error(record.error.message);
		expect(await endSession(world.runtime, record.value)).toEqual(apiOk(true));
		expect(await readOwnerEndedAt(world.runtime, id)).toBe(world.clock.now);
		// The process file is still there (a kill leaves it) and the process is dead: only the marker says the owner did it.
		const collected = await collectCandidates(world.runtime);
		if (!collected.ok) throw new Error(collected.error.message);
		// The boot is later than the process, so the process died with it, as far as the process file can tell.
		const result = selectSessions(collected.value, { bootStartMs: NOW, nowMs: world.clock.now, maxAgeMs: 48 * HOUR, max: 6 });
		expect(result.skipped).toEqual([{ id, reason: "owner-ended" }]);
	});
});
