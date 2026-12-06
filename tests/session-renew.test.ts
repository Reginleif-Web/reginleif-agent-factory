import type { ApiResult } from "../src/output.js";

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { renewSession } from "../src/commands/session-renew.js";
import { runCli } from "../src/cli.js";
import { buildLaunchCommand } from "../src/launch-command.js";
import { messagesFor } from "../src/messages.js";
import { ok } from "../src/result.js";
import { COMPACT_TIMEOUT_MS, readSession } from "../src/session-core.js";
import { finishRenewal, incompleteSections, readRenewMarker, RENEW_FINISHER_TOTAL_MS, RENEW_IDLE_SETTLE_MS, RENEW_IDLE_WAIT_MS, RENEW_REGISTRATION_WAIT_MS, REQUIRED_SECTIONS, SUCCESSOR_VARIABLE, writeRenewMarker } from "../src/session-renew.js";
import { collectCandidates, selectSessions } from "../src/station-restore.js";
import { promptKind } from "../src/terminal-screen.js";
import { baseManifest, createMemoryRuntime, seedFeature, seedHubManifest } from "./fakes/memory-runtime.js";

// `raf session renew` and its finisher, against the in-memory runtime: no real Claude session, relay, process or terminal is touched. Time is a fake clock
// that only the poll sleeps advance, so a bound of minutes runs in microseconds.

const OLD = "148888c2-d5a1-4504-8180-6ac277cb290e";
const NEW = "22222222-2222-4222-8222-222222222222";
const ROOT = "/home/test/.raf";
const PORT = 41234;
const TOKEN = "ab".repeat(32);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const HANDOFF_PATH = "/handoff.md";
const HANDOFF_TEXT = REQUIRED_SECTIONS.map((name) => `## ${name}\n\nSome text for ${name}.\n`).join("\n");
const RULE_LINE = "─".repeat(40);
const screenOf = (footer: string): string => ["output of the session", RULE_LINE, "❯ ", RULE_LINE, footer].join("\n");
const IDLE_SCREEN = screenOf("  ? for shortcuts");
const BUSY_SCREEN = screenOf("  esc to interrupt");

type Control = {
	dirty: boolean; upstream: boolean; ahead: number; gitFails: boolean;
	// Process creation times by pid as the fake process table reports them; a pid not listed is gone.
	created: Record<string, string | null>;
	spawns: string[][]; kills: Array<{ pid: number; at: number }>;
	launchExit: number | null; finisherFails: boolean;
	// When the new session registers its process (fake ms), or never.
	newRegistersAt: number | null;
	// The old session's screen: idle from this time on, or a fixed sequence of screens (one per poll, the last one repeating).
	idleAt: number | null; screens: string[] | null; polls: number;
	account: number | null;
};

const world = (options: { telegram?: boolean; renewal?: boolean | null } = {}) => {
	const h = createMemoryRuntime();
	const control: Control = { dirty: false, upstream: true, ahead: 0, gitFails: false, created: { "10": iso(T0), "11": iso(T0) }, spawns: [], kills: [], launchExit: null, finisherFails: false,
		newRegistersAt: null, idleAt: 0, screens: null, polls: 0, account: null };
	let now = T0 + HOUR;
	h.runtime.clock.now = () => new Date(now);
	h.runtime.clock.nowText = () => iso(now);
	h.runtime.clock.sleep = async (milliseconds, cancel) => {
		// A timer armed with a cancel signal is a request timeout: it never fires in these tests, it only ends when the caller cancels it.
		if (cancel !== undefined) return new Promise<void>((resolve) => { cancel.addEventListener("abort", () => resolve()); });
		now += milliseconds;
		if (control.newRegistersAt !== null && now >= control.newRegistersAt && control.created["50"] === undefined) {
			h.fs.seed(`${ROOT}/sessions/${NEW}/processes/50.json`, JSON.stringify({ pid: 50, pid_created: iso(T0 + 30 * MINUTE), started_at: iso(T0 + 30 * MINUTE) }));
			control.created["50"] = iso(T0 + 30 * MINUTE);
		}
	};
	h.runtime.process.createdAt = async (pids) => ok(Object.fromEntries(pids.map((pid) => [String(pid), control.created[String(pid)] ?? null])));
	h.runtime.process.killTree = async (pid) => { control.kills.push({ pid, at: now }); control.created[String(pid)] = null; return ok(undefined); };
	h.runtime.process.spawnDetached = async (command) => {
		control.spawns.push([...command]);
		const finisher = command.includes("renew-finish");
		if (finisher) return control.finisherFails ? { ok: false, error: "no spawn" } : ok({ exited: false, exitCode: null, stderr: "", pid: 777 });
		if (control.launchExit !== null) return ok({ exited: true, exitCode: control.launchExit, stderr: "boom" });
		return ok({ exited: false, exitCode: null, stderr: "", pid: 888 });
	};
	h.runtime.process.run = async (command, args) => {
		if (command === "git") {
			if (control.gitFails) return ok({ stdout: "", stderr: "fatal: not a git repository", exitCode: 128 });
			if (args[0] === "status") return ok({ stdout: control.dirty ? " M file.ts\n" : "", stderr: "", exitCode: 0 });
			if (args[0] === "rev-parse") return control.upstream ? ok({ stdout: "origin/main\n", stderr: "", exitCode: 0 }) : ok({ stdout: "", stderr: "fatal: no upstream configured for branch", exitCode: 128 });
			if (args[0] === "rev-list") return ok({ stdout: `${control.ahead}\n`, stderr: "", exitCode: 0 });
		}
		return control.account === null ? ok({ stdout: "not json", stderr: "", exitCode: 0 })
			: ok({ stdout: JSON.stringify({ accounts: { "/cfg/1-test": { present: true, account: control.account } }, categories: {} }), stderr: "", exitCode: 0 });
	};
	h.runtime.http = { request: async (url) => {
		if (url === `http://127.0.0.1:${PORT}/screen`) {
			const screen = control.screens !== null ? control.screens[Math.min(control.polls, control.screens.length - 1)] : control.idleAt !== null && now >= control.idleAt ? IDLE_SCREEN : BUSY_SCREEN;
			control.polls += 1;
			return { status: 200, json: async () => ({ status: "running", screen }) };
		}
		return { status: 200, json: async () => ({}) };
	} };
	h.environment.set("CLAUDE_CODE_SESSION_ID", OLD);
	h.fs.directories.add("/work");
	h.fs.seed(`${ROOT}/state.json`, JSON.stringify({ mode: "dev", paths: { repo: "/repo", hub: "/hub" }, features: { telegram: options.telegram !== false, ...(options.renewal === null ? {} : { "session-renewal": options.renewal !== false }) }, records: {}, badPairs: [], pendingHubRestart: null }));
	seedFeature(h.fs, "/repo", { ...baseManifest(), name: "telegram", plugins: ["telegram-hub"] });
	seedHubManifest(h.fs, "/hub", "telegram-hub");
	for (const file of ["/hub/terminal/main.mjs", "/hub/terminal/node_modules/node-pty/package.json", "/usr/bin/node", "/usr/bin/claude"]) h.fs.seed(file, "");
	h.fs.seed("/transcript", `{"type":"permission-mode","permissionMode":"plan"}\n`);
	h.fs.seed(`${ROOT}/sessions/${OLD}.json`, JSON.stringify({ session_id: OLD, cwd: "/work", transcript_path: "/transcript", config_dir: "/cfg/1-test", started_at: iso(T0) }));
	h.fs.seed(`${ROOT}/sessions/${OLD}/processes/11.json`, JSON.stringify({ pid: 11, pid_created: iso(T0), started_at: iso(T0) }));
	h.fs.seed(`${ROOT}/terminals/${OLD}.json`, JSON.stringify({ schemaVersion: 1, session: OLD, generation: "g1", pid: 10, childPid: 11, port: PORT, token: TOKEN, cwd: "/work" }));
	h.fs.mtimes.set(`${ROOT}/terminals/${OLD}.json`, T0 + 1000);
	h.fs.seed(HANDOFF_PATH, HANDOFF_TEXT);
	h.fs.mtimes.set(HANDOFF_PATH, T0 + 10 * MINUTE);
	return { h, control, now: () => now };
};
type World = ReturnType<typeof world>;

const renew = (w: World, args: string[] = ["--handoff", HANDOFF_PATH]) => renewSession(w.h.runtime, args, { newId: () => NEW });
const failure = (result: ApiResult<unknown>): { code: string; message: string } => {
	if (result.ok) throw new Error("expected a refusal");
	return result.error;
};
const launchPayload = (w: World): { session: string; cwd: string; command: string; args: string[]; env?: Record<string, string>; home: string; transcript: string | null } => {
	const launch = w.control.spawns.find((command) => !command.includes("renew-finish"));
	if (launch === undefined) throw new Error("no launch");
	return JSON.parse(Buffer.from(launch[2] ?? "", "base64url").toString("utf8"));
};
const refusedClean = (w: World): void => {
	expect(w.control.spawns).toEqual([]);
	expect(w.h.fs.files.has(`${ROOT}/sessions/${NEW}.json`)).toBe(false);
	expect(w.h.fs.files.has(`${ROOT}/sessions/${NEW}/handoff.md`)).toBe(false);
	expect(w.h.fs.files.has(`${ROOT}/sessions/${OLD}/renew.json`)).toBe(false);
};

describe("the launch command can start a fresh session under an id", () => {
	const facts = { platform: "linux" as const, cwd: "/work", session: "s1", account: "", mode: "plan", plugins: [], approvedChannels: [], cswap: null, terminal: null, tmux: "/usr/bin/tmux" };
	test("resume stays the default; `new` names the id with --session-id and nothing else changes", () => {
		const resume = buildLaunchCommand(facts) ?? [];
		const fresh = buildLaunchCommand({ ...facts, start: "new" }) ?? [];
		expect(resume.slice(-4)).toEqual(["--resume", "s1", "--permission-mode", "plan"]);
		expect(fresh.slice(-4)).toEqual(["--session-id", "s1", "--permission-mode", "plan"]);
		expect(fresh).not.toContain("--resume");
	});
	test("the environment travels in the relay payload only, and only when there is one", () => {
		const relay = { node: "/bin/node", script: "/hub/terminal/main.mjs", home: "/home/test", transcript: null, claude: "/bin/claude" };
		const payload = (environment?: Record<string, string>) => JSON.parse(Buffer.from((buildLaunchCommand({ ...facts, relay, environment }) ?? [])[2] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
		expect(payload({ [SUCCESSOR_VARIABLE]: OLD }).env).toEqual({ RAF_SUCCESSOR_OF: OLD });
		expect("env" in payload()).toBe(false);
		expect("env" in payload({})).toBe(false);
		// Without a relay no launch form carries it.
		expect((buildLaunchCommand({ ...facts, environment: { [SUCCESSOR_VARIABLE]: OLD } }) ?? []).join(" ")).not.toContain(OLD);
	});
});

describe("session renewal ships switched off", () => {
	test("while the session-renewal feature is off or was never set, a fully valid renewal is refused and nothing starts", async () => {
		for (const renewal of [false, null] as const) {
			for (const language of ["en", "ru"] as const) {
				const w = world({ renewal });
				w.h.runtime.language = language;
				const refusal = failure(await renew(w));
				expect(refusal.code).toBe("renew-disabled");
				expect(refusal.message).toBe(messagesFor(language).session.renewDisabled());
				refusedClean(w);
			}
		}
	});
	test("the feature is off by default and carries the rule, which reaches the generated rules only while it is on", () => {
		const manifest = JSON.parse(readFileSync(new URL("../features/session-renewal/feature.json", import.meta.url), "utf8")) as { enabledByDefault: boolean; rules: Array<{ path: string; target: string; whenEnabled?: string[] }> };
		expect(manifest.enabledByDefault).toBe(false);
		expect(manifest.rules).toEqual([{ path: "rules/claude-session-renewal.md", target: "claude", whenEnabled: ["session-renewal"] }]);
		expect(readFileSync(new URL("../base/feature.json", import.meta.url), "utf8")).not.toContain("session-renewal");
	});
});

describe("raf session renew refuses before it starts anything", () => {
	test("without --handoff, with other arguments, or with an empty path: usage", async () => {
		for (const args of [[], ["--handoff"], ["--handoff", ""], ["--handoff", "a", "b"], ["handoff.md"]]) {
			const w = world();
			expect(failure(await renew(w, args)).code).toBe("usage");
			refusedClean(w);
		}
	});
	test("outside a session, or with an id that is no plain id", async () => {
		for (const id of [undefined, "../escape"]) {
			const w = world();
			if (id === undefined) w.h.environment.delete("CLAUDE_CODE_SESSION_ID"); else w.h.environment.set("CLAUDE_CODE_SESSION_ID", id);
			expect(failure(await renew(w)).code).toBe("renew-not-in-session");
			refusedClean(w);
		}
	});
	test("a session with no relay record, or whose relay child is gone", async () => {
		const missing = world();
		missing.h.fs.files.delete(`${ROOT}/terminals/${OLD}.json`);
		expect(failure(await renew(missing)).code).toBe("renew-no-relay");
		refusedClean(missing);
		const dead = world();
		dead.control.created["11"] = null;
		expect(failure(await renew(dead)).code).toBe("renew-no-relay");
		refusedClean(dead);
	});
	test("a renewal already in progress, but not a marker whose finisher cannot be running any more", async () => {
		const busy = world();
		await writeRenewMarker(busy.h.runtime, { old: OLD, new: NEW, handoff: "/x", state: "waiting-idle", startedAt: iso(busy.now() - MINUTE), updatedAt: iso(busy.now()), reason: null });
		const refusal = failure(await renew(busy));
		expect(refusal.code).toBe("renew-in-progress");
		expect(busy.control.spawns).toEqual([]);
		const stale = world();
		await writeRenewMarker(stale.h.runtime, { old: OLD, new: "33333333-3333-4333-8333-333333333333", handoff: "/x", state: "waiting-idle", startedAt: iso(stale.now() - RENEW_FINISHER_TOTAL_MS - 1), updatedAt: iso(stale.now()), reason: null });
		expect((await renew(stale)).ok).toBe(true);
		const failed = world();
		await writeRenewMarker(failed.h.runtime, { old: OLD, new: "33333333-3333-4333-8333-333333333333", handoff: "/x", state: "failed", startedAt: iso(failed.now() - MINUTE), updatedAt: iso(failed.now()), reason: "renew-new-not-up" });
		expect((await renew(failed)).ok).toBe(true);
	});
	test("the handoff file is missing, older than the session's current process, or incomplete", async () => {
		const missing = world();
		missing.h.fs.files.delete(HANDOFF_PATH);
		expect(failure(await renew(missing)).code).toBe("renew-handoff-missing");
		refusedClean(missing);
		for (const modified of [T0, T0 - HOUR]) {
			const stale = world();
			stale.h.fs.mtimes.set(HANDOFF_PATH, modified);
			expect(failure(await renew(stale)).code).toBe("renew-handoff-stale");
			refusedClean(stale);
		}
		for (const name of REQUIRED_SECTIONS) {
			const lacking = world();
			lacking.h.fs.seed(HANDOFF_PATH, HANDOFF_TEXT.replace(`## ${name}`, "## Something else"));
			const refusal = failure(await renew(lacking));
			expect(refusal.code).toBe("renew-handoff-incomplete");
			expect(refusal.message).toContain(name);
			refusedClean(lacking);
			const empty = world();
			empty.h.fs.seed(HANDOFF_PATH, HANDOFF_TEXT.replace(`Some text for ${name}.`, "   "));
			expect(failure(await renew(empty)).code).toBe("renew-handoff-incomplete");
			refusedClean(empty);
		}
	});
	test("a dirty working tree, a branch without upstream, commits not on the upstream, a repository that cannot be read", async () => {
		const cases: Array<[Partial<Control>, string]> = [[{ dirty: true }, "renew-dirty-tree"], [{ upstream: false }, "renew-no-upstream"], [{ ahead: 2 }, "renew-unpushed"], [{ gitFails: true }, "renew-git-failed"]];
		for (const [change, code] of cases) {
			const w = world();
			Object.assign(w.control, change);
			expect(failure(await renew(w)).code).toBe(code);
			refusedClean(w);
		}
	});
	test("a launch that is not a relay launch could not carry the successor variable: refused, nothing left behind", async () => {
		const w = world({ telegram: false });
		w.h.fs.seed("/usr/bin/tmux", "");
		expect(failure(await renew(w)).code).toBe("renew-no-relay-launch");
		refusedClean(w);
	});
	test("the refusal is the JSON error object in the user's language", async () => {
		const w = world();
		w.control.dirty = true;
		w.h.runtime.language = "ru";
		const output: string[] = [];
		const code = await runCli(["session", "renew", "--handoff", HANDOFF_PATH], (line) => output.push(line), w.h.runtime);
		expect(code).not.toBe(0);
		const error = (JSON.parse(output[0] ?? "") as { error: { code: string; message: string } }).error;
		expect(error.code).toBe("renew-dirty-tree");
		expect(error.message).toBe(messagesFor("ru").session.renewDirtyTree());
	});
});

describe("raf session renew starts the successor", () => {
	test("the launch carries --session-id, the handoff prompt, the old mode and channel flags, the old directory and the successor variable", async () => {
		const w = world();
		const result = await renew(w);
		expect(result).toEqual({ ok: true, value: { old: OLD, new: NEW, handoff: `${ROOT}/sessions/${NEW}/handoff.md`, finisherPid: 777 } });
		const payload = launchPayload(w);
		expect(w.control.spawns[1]?.[0]).toBe("/usr/bin/node");
		expect(payload.session).toBe(NEW);
		expect(payload.cwd).toBe("/work");
		expect(payload.command).toBe("/usr/bin/claude");
		expect(payload.args.slice(0, 4)).toEqual(["--dangerously-load-development-channels", "plugin:telegram-hub@telegram-hub", "--session-id", NEW]);
		expect(payload.args).not.toContain("--resume");
		expect(payload.args.slice(4, 6)).toEqual(["--permission-mode", "plan"]);
		const prompt = payload.args.at(-1) ?? "";
		expect(prompt).toBe(messagesFor("en").session.renewPrompt(`${ROOT}/sessions/${NEW}/handoff.md`));
		expect(prompt).toContain("Next step");
		expect(payload.env).toEqual({ RAF_SUCCESSOR_OF: OLD });
		expect(payload.home).toBe("/home/test");
		expect(payload.transcript).toBeNull();
	});
	test("the account of the old session is kept: the new session runs under the same cswap account", async () => {
		const w = world();
		w.h.fs.seed("/usr/bin/cswap", "");
		w.control.account = 12;
		expect((await renew(w)).ok).toBe(true);
		expect(launchPayload(w)).toMatchObject({ command: "/usr/bin/cswap", args: ["run", "12", "--share-history", "--", "--dangerously-load-development-channels", "plugin:telegram-hub@telegram-hub", "--session-id", NEW, "--permission-mode", "plan", expect.any(String)] });
	});
	test("the new session has its Rig record, its copy of the handoff and the marker before anything runs; the old session is untouched", async () => {
		const w = world();
		await renew(w);
		expect(JSON.parse(w.h.fs.files.get(`${ROOT}/sessions/${NEW}.json`) ?? "")).toEqual({ session_id: NEW, cwd: "/work", transcript_path: null, config_dir: "/cfg/1-test", pid_error: null, started_at: iso(w.now()) });
		expect(w.h.fs.files.get(`${ROOT}/sessions/${NEW}/handoff.md`)).toBe(HANDOFF_TEXT);
		const record = await readSession(w.h.runtime, NEW);
		expect(record.ok && record.value.cwd).toBe("/work");
		expect(await readRenewMarker(w.h.runtime, OLD)).toMatchObject({ old: OLD, new: NEW, state: "starting", reason: null });
		expect(w.control.kills).toEqual([]);
		expect(w.h.fs.files.has(`${ROOT}/sessions/${OLD}/owner-ended.json`)).toBe(false);
	});
	test("the finisher is a hidden detached `raf session renew-finish <old> <new>`, started before the launch", async () => {
		const w = world();
		await renew(w);
		expect(w.control.spawns[0]).toEqual(["/bun/bun", "/repo/src/cli.ts", "session", "renew-finish", OLD, NEW]);
		expect(w.control.spawns).toHaveLength(2);
	});
	test("a relative handoff path is taken from the working directory", async () => {
		const w = world();
		w.h.fs.seed("/repo/notes/handoff.md", HANDOFF_TEXT);
		w.h.fs.mtimes.set("/repo/notes/handoff.md", T0 + 10 * MINUTE);
		expect((await renew(w, ["--handoff", "notes/handoff.md"])).ok).toBe(true);
	});
	test("a launch that fails stops the finisher and leaves nothing behind", async () => {
		const w = world();
		w.control.launchExit = 1;
		expect(failure(await renew(w)).code).toBe("launch-failed");
		expect(w.control.kills.map((kill) => kill.pid)).toEqual([777]);
		expect(w.h.fs.files.has(`${ROOT}/sessions/${NEW}.json`)).toBe(false);
		expect(w.h.fs.files.has(`${ROOT}/sessions/${OLD}/renew.json`)).toBe(false);
	});
	test("a finisher that does not start means no launch at all", async () => {
		const w = world();
		w.control.finisherFails = true;
		expect(failure(await renew(w)).code).toBe("renew-finisher-failed");
		expect(w.control.spawns.some((command) => !command.includes("renew-finish"))).toBe(false);
		expect(w.h.fs.files.has(`${ROOT}/sessions/${NEW}.json`)).toBe(false);
		expect(w.h.fs.files.has(`${ROOT}/sessions/${OLD}/renew.json`)).toBe(false);
	});
	test("through the CLI it answers one JSON object with a fresh UUID", async () => {
		const w = world();
		const output: string[] = [];
		expect(await runCli(["session", "renew", "--handoff", HANDOFF_PATH], (line) => output.push(line), w.h.runtime)).toBe(0);
		const value = JSON.parse(output[0] ?? "") as { old: string; new: string; handoff: string; finisherPid: number };
		expect(value.old).toBe(OLD);
		expect(value.new).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
		expect(value.new).not.toBe(OLD);
		expect(value.finisherPid).toBe(777);
	});
});

// The state `raf session renew` leaves for the finisher: the new session's record and the marker.
const startedRenewal = async (w: World): Promise<void> => {
	w.h.fs.seed(`${ROOT}/sessions/${NEW}.json`, JSON.stringify({ session_id: NEW, cwd: "/work", transcript_path: null, config_dir: "/cfg/1-test", pid_error: null, started_at: iso(w.now()) }));
	await writeRenewMarker(w.h.runtime, { old: OLD, new: NEW, handoff: `${ROOT}/sessions/${NEW}/handoff.md`, state: "starting", startedAt: iso(w.now()), updatedAt: iso(w.now()), reason: null });
};
const events = (w: World): Array<{ type: string; level: string; text: string }> =>
	(w.h.fs.files.get(`${ROOT}/events.jsonl`) ?? "").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { type: string; level: string; text: string });
const ownerEnded = (w: World, id: string): boolean => w.h.fs.files.has(`${ROOT}/sessions/${id}/owner-ended.json`);

describe("the finisher", () => {
	test("stops the old session only after the new one registered and the old one is idle, and marks it owner-ended", async () => {
		const w = world();
		// A session with the window module: a stop that compacted first would write a request file.
		w.h.fs.seed(`${ROOT}/sessions/${OLD}/usage.json`, "{}");
		await startedRenewal(w);
		const start = w.now();
		w.control.newRegistersAt = start + 7000;
		w.control.idleAt = start + 3000;
		const result = await finishRenewal(w.h.runtime, OLD, NEW);
		expect(result).toEqual({ ok: true, value: { old: OLD, new: NEW, outcome: "renewed" } });
		expect(w.control.kills).toHaveLength(1);
		expect(w.control.kills[0]?.pid).toBe(11);
		// The old session was idle from +3 s but the new one registered at +7 s: nothing was stopped before that.
		expect(w.control.kills[0]?.at).toBeGreaterThanOrEqual(start + 7000);
		expect(ownerEnded(w, OLD)).toBe(true);
		expect(ownerEnded(w, NEW)).toBe(false);
		expect(w.h.fs.operations.some((operation) => operation.includes("/requests/"))).toBe(false);
		expect(await readRenewMarker(w.h.runtime, OLD)).toMatchObject({ state: "done", reason: null });
		expect(events(w).map((event) => [event.type, event.level])).toEqual([["session-renewed", "info"]]);
	});
	test("waits for the old session's turn to end: a busy prompt is never stopped, the idle prompt must hold", async () => {
		const w = world();
		await startedRenewal(w);
		w.control.newRegistersAt = w.now();
		const start = w.now();
		// busy, idle (a lone idle-looking frame), busy again, then idle twice in a row.
		w.control.screens = [BUSY_SCREEN, IDLE_SCREEN, BUSY_SCREEN, IDLE_SCREEN, IDLE_SCREEN];
		const result = await finishRenewal(w.h.runtime, OLD, NEW);
		expect(result.ok).toBe(true);
		expect(w.control.polls).toBe(5);
		expect(w.control.kills[0]?.at).toBeGreaterThanOrEqual(start + 4000);
		expect(RENEW_IDLE_SETTLE_MS).toBeLessThan(1000);
	});
	test("an old session that never gets idle within the bound is left running, next to the new one, and the failure is recorded", async () => {
		const w = world();
		await startedRenewal(w);
		w.control.newRegistersAt = w.now();
		w.control.idleAt = null;
		const start = w.now();
		const result = await finishRenewal(w.h.runtime, OLD, NEW);
		expect(failure(result).code).toBe("renew-old-not-idle");
		expect(w.now() - start).toBeGreaterThanOrEqual(RENEW_IDLE_WAIT_MS);
		expect(RENEW_IDLE_WAIT_MS).toBe(COMPACT_TIMEOUT_MS);
		expect(w.control.kills).toEqual([]);
		expect(ownerEnded(w, OLD)).toBe(false);
		expect(await readRenewMarker(w.h.runtime, OLD)).toMatchObject({ state: "failed", reason: "renew-old-not-idle" });
		expect(events(w).map((event) => [event.type, event.level])).toEqual([["session-renew-failed", "warn"]]);
	});
	test("a new session that never registers is stopped, the old one is kept, and the failure is recorded", async () => {
		const w = world();
		await startedRenewal(w);
		const start = w.now();
		w.control.newRegistersAt = null;
		const result = await finishRenewal(w.h.runtime, OLD, NEW);
		expect(failure(result).code).toBe("renew-new-not-up");
		expect(w.now() - start).toBeGreaterThanOrEqual(RENEW_REGISTRATION_WAIT_MS);
		expect(w.now() - start).toBeLessThan(RENEW_REGISTRATION_WAIT_MS + 5000);
		// The old session was neither killed nor marked; the new one was ordered stopped (marked owner-ended, so no reboot brings it back).
		expect(w.control.kills.map((kill) => kill.pid)).not.toContain(11);
		expect(ownerEnded(w, OLD)).toBe(false);
		expect(ownerEnded(w, NEW)).toBe(true);
		expect(w.control.polls).toBe(0);
		expect(await readRenewMarker(w.h.runtime, OLD)).toMatchObject({ state: "failed", reason: "renew-new-not-up" });
		expect(events(w).map((event) => [event.type, event.level])).toEqual([["session-renew-failed", "warn"]]);
		// The failure frees the way for another try.
		expect((await renew(w)).ok).toBe(true);
	});
	test("a new session registered through its relay record alone counts (the hook has not run yet)", async () => {
		const w = world();
		await startedRenewal(w);
		w.h.fs.seed(`${ROOT}/terminals/${NEW}.json`, JSON.stringify({ schemaVersion: 1, session: NEW, generation: "g2", pid: 20, childPid: 21, port: 1111, token: TOKEN, cwd: "/work" }));
		w.h.fs.mtimes.set(`${ROOT}/terminals/${NEW}.json`, T0 + HOUR);
		w.control.created["21"] = iso(T0 + HOUR - 1000);
		const result = await finishRenewal(w.h.runtime, OLD, NEW);
		expect(result.ok).toBe(true);
		expect(w.control.kills.map((kill) => kill.pid)).toEqual([11]);
	});
	test("an old session that already ended is only marked owner-ended", async () => {
		const w = world();
		await startedRenewal(w);
		w.control.newRegistersAt = w.now();
		w.control.created["11"] = null;
		const result = await finishRenewal(w.h.runtime, OLD, NEW);
		expect(result).toEqual({ ok: true, value: { old: OLD, new: NEW, outcome: "old-already-ended" } });
		expect(w.control.kills).toEqual([]);
		expect(ownerEnded(w, OLD)).toBe(true);
	});
	test("it refuses to run without the marker `renew` leaves, for another successor, or twice", async () => {
		const w = world();
		expect(failure(await finishRenewal(w.h.runtime, OLD, NEW)).code).toBe("renew-marker-invalid");
		await startedRenewal(w);
		expect(failure(await finishRenewal(w.h.runtime, OLD, "33333333-3333-4333-8333-333333333333")).code).toBe("renew-marker-invalid");
		w.control.newRegistersAt = w.now();
		expect((await finishRenewal(w.h.runtime, OLD, NEW)).ok).toBe(true);
		expect(failure(await finishRenewal(w.h.runtime, OLD, NEW)).code).toBe("renew-marker-invalid");
	});
	test("the command wrapper takes only two session ids", async () => {
		const w = world();
		for (const args of [["session", "renew-finish"], ["session", "renew-finish", OLD], ["session", "renew-finish", OLD, "not-a-uuid"], ["session", "renew-finish", "../x", NEW]]) {
			const output: string[] = [];
			expect(await runCli(args, (line) => output.push(line), w.h.runtime)).not.toBe(0);
			expect(JSON.parse(output[0] ?? "")).toMatchObject({ error: { code: "usage" } });
		}
	});
	test("its bounds come from the allowances the same waits have elsewhere", () => {
		expect(RENEW_REGISTRATION_WAIT_MS).toBe(90_000);
		expect(RENEW_FINISHER_TOTAL_MS).toBeGreaterThan(RENEW_REGISTRATION_WAIT_MS + RENEW_IDLE_WAIT_MS);
	});
});

describe("after a renewal a reboot restores the new session, not the old one", () => {
	test("the old session is owner-ended and skipped, the new one is selected", async () => {
		const w = world();
		await startedRenewal(w);
		w.control.newRegistersAt = w.now();
		expect((await finishRenewal(w.h.runtime, OLD, NEW)).ok).toBe(true);
		// A reboot: every process is gone, the hook files of both sessions remain (a kill runs no SessionEnd hook).
		for (const pid of Object.keys(w.control.created)) w.control.created[pid] = null;
		const collected = await collectCandidates(w.h.runtime);
		if (!collected.ok) throw new Error(collected.error.message);
		const selection = selectSessions(collected.value, { bootStartMs: T0 + 2 * HOUR, nowMs: T0 + 3 * HOUR, maxAgeMs: 48 * HOUR, max: 6 });
		expect(selection.selected.map((candidate) => candidate.id)).toEqual([NEW]);
		expect(selection.skipped).toEqual([{ id: OLD, reason: "owner-ended" }]);
	});
});

describe("the handoff sections", () => {
	const complete = (overrides: Record<string, string> = {}): string => REQUIRED_SECTIONS.map((name) => `## ${name}\n${overrides[name] ?? "text"}\n`).join("\n");
	test("every required section with a body is complete, whatever the heading level", () => {
		expect(incompleteSections(complete())).toEqual([]);
		expect(incompleteSections(REQUIRED_SECTIONS.map((name) => `# ${name}\ntext`).join("\n"))).toEqual([]);
		expect(incompleteSections(REQUIRED_SECTIONS.map((name) => `### ${name}\r\ntext\r\n`).join("\r\n"))).toEqual([]);
	});
	test("a missing section and an empty one are both named", () => {
		expect(incompleteSections(complete({ "Next step": "  \n\t\n" }))).toEqual(["Next step"]);
		expect(incompleteSections("## Goal and state\ntext\n## Next step\ntext\n")).toEqual(["Open items", "Where things are", "Owner's standing instructions"]);
		expect(incompleteSections("")).toEqual([...REQUIRED_SECTIONS]);
	});
	test("the headings are exact: another wording, case or a longer title does not count", () => {
		expect(incompleteSections(complete().replace("## Next step", "## Next steps"))).toEqual(["Next step"]);
		expect(incompleteSections(complete().replace("## Open items", "## open items"))).toEqual(["Open items"]);
		expect(incompleteSections(complete().replace("## Open items", "## Open items (all)"))).toEqual(["Open items"]);
	});
	test("a typographic apostrophe is the same heading", () => {
		expect(incompleteSections(complete().replace("Owner's", "Owner’s"))).toEqual([]);
	});
	test("a deeper heading belongs to the section's body, a heading of the same level ends it", () => {
		expect(incompleteSections(complete({ "Next step": "### Detail\nmore text" }))).toEqual([]);
		expect(incompleteSections(complete({ "Next step": "### Detail" }))).toEqual(["Next step"]);
		expect(incompleteSections(`# Goal and state\ntext\n## Next step\n# Open items\ntext\n# Where things are\ntext\n# Owner's standing instructions\ntext`)).toEqual(["Next step"]);
	});
	test("a heading inside a code fence is text, not a section", () => {
		expect(incompleteSections(`${complete({ "Next step": "" })}\n\`\`\`\n## Next step\ntext\n\`\`\`\n`)).toEqual(["Next step"]);
	});
});

describe("the terminal screen", () => {
	test("idle, busy, dialog and no prompt", () => {
		expect(promptKind(IDLE_SCREEN)).toBe("idle");
		expect(promptKind(BUSY_SCREEN)).toBe("busy");
		expect(promptKind(["question", RULE_LINE, "❯ 1. Yes", "  2. No", RULE_LINE, "  Enter to select · Esc to cancel"].join("\n"))).toBe("dialog");
		expect(promptKind("starting up...")).toBe("none");
		expect(promptKind("")).toBe("none");
	});
	test("a typed draft in the box is still idle, as for the relay's own queue", () => {
		expect(promptKind(["x", RULE_LINE, "❯ half a sentence", RULE_LINE, "  ? for shortcuts"].join("\n"))).toBe("idle");
	});
});
