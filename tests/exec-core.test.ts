import { describe, expect, test } from "bun:test";

import { runExecCommand } from "../src/commands/exec.js";
import { EXEC_LOG_CHUNK_BYTES, EXEC_MAX_RUNS, EXEC_STALE_MS, EXEC_STOP_GRACE_MS, listExecs, runExecRunner, startExec, startRigExec, statusExec, stopExec } from "../src/exec-core.js";
import { apiOk } from "../src/output.js";
import { err, ok } from "../src/result.js";
import { createMemoryRuntime, streamed } from "./fakes/memory-runtime.js";

const HOME = "/home/test";
const ROOT = `${HOME}/.raf/exec`;
const NOW = "2026-10-30T00:00:00.000Z";
const PID = 100;
const seed = (platform: Parameters<typeof createMemoryRuntime>[0] = "linux") => {
	const h = createMemoryRuntime(platform);
	h.fs.seed(`${HOME}/.raf/state.json`, JSON.stringify({ mode: "dev", paths: { repo: "/repo", hub: "/hub" }, features: {}, records: {}, badPairs: [], pendingHubRestart: null }));
	h.fs.directories.add("/work");
	h.runtime.lock.process.pid = PID;
	h.runtime.process.createdAt = async () => ok({ [PID]: "born" });
	return h;
};

const hasKey = (value: unknown, key: string): boolean => typeof value === "object" && value !== null && key in value;
// The runner confirms its start by writing identity.json; a test that replaces spawnDetached still has the runner do that.
const confirmed = (h: ReturnType<typeof seed>, id = "event-1"): void => { h.fs.seed(`${ROOT}/${id}/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" })); };
// A runner that died before it ran anything leaves a run with no identity.
const runnerNeverRan = (h: ReturnType<typeof seed>, id = "event-1"): void => { h.fs.files.delete(`${ROOT}/${id}/identity.json`); };
const noBuild = async (): Promise<never> => { throw new Error("a rig run never builds a shell launch"); };

describe("exec core", () => {
	test("rig start validates its arguments and stores args, with no cwd", async () => {
		const h = seed();
		for (const args of [[], ["exec", "list"], ["exec-runner", "x"], ["update-step"]]) {
			expect(await startRigExec(h.runtime, args)).toMatchObject({ ok: false, error: { code: "usage" } });
		}
		expect(await runExecCommand(h.runtime, "start", ["rig"])).toMatchObject({ ok: false, error: { code: "usage" } });
		expect(await runExecCommand(h.runtime, "start", ["rig", "status"])).toMatchObject({ ok: false, error: { code: "usage" } });
		expect(await runExecCommand(h.runtime, "start", ["rig", "--"])).toMatchObject({ ok: false, error: { code: "usage" } });
		expect(h.fs.directories.has(`${ROOT}/event-1`)).toBe(false);
		const started = await runExecCommand(h.runtime, "start", ["raf", "--", "feature", "x", "enable"]);
		expect(started).toMatchObject({ ok: true, value: { id: "event-1", shell: "raf", pid: expect.any(Number), startedAt: NOW } });
		expect(started.ok && hasKey(started.value, "cwd")).toBe(false);
		expect(JSON.parse(h.fs.files.get(`${ROOT}/event-1/record.json`) ?? "")).toEqual({ id: "event-1", shell: "raf", args: ["feature", "x", "enable"], startedAt: NOW });
		const listed = await listExecs(h.runtime);
		expect(listed.ok && listed.value.runs).toEqual([{ id: "event-1", shell: "raf", args: ["feature", "x", "enable"], state: "running", startedAt: NOW }]);
	});

	test("the rig runner's child lacks the secret-bearing variables and keeps the rest", async () => {
		const h = seed();
		h.environment.set("PATH", "/bin");
		h.environment.set("TELEGRAM_HUB_BOT_TOKEN", "secret");
		h.environment.set("ANTHROPIC_API_KEY", "secret");
		h.environment.set("CLAUDE_CONFIG_DIR", "/account");
		await startRigExec(h.runtime, ["language"]);
		let seen: Record<string, string> = {};
		h.runtime.process.runStreaming = async (_argv, _cwd, env) => { seen = env; return streamed(0); };
		expect(await runExecRunner(h.runtime, "event-1", noBuild)).toBe(0);
		expect(seen).toEqual({ PATH: "/bin" });
	});

	test("the rig runner runs the rig CLI in the rig home with the runner environment; stdout goes to result and status returns it", async () => {
		const h = seed();
		await startRigExec(h.runtime, ["language"]);
		const seen: { call?: { argv: readonly string[]; cwd: string; env: Record<string, string> } } = {};
		h.runtime.process.runStreaming = async (argv, cwd, env, append, _verbatim, appendStdout) => {
			seen.call = { argv, cwd, env };
			await append(new TextEncoder().encode("{\"progress\":1}\n"));
			await appendStdout?.(new TextEncoder().encode("{\"language\":\"en\"}\n"));
			return streamed(0);
		};
		expect(await runExecRunner(h.runtime, "event-1", noBuild)).toBe(0);
		expect(seen.call).toEqual({ argv: [h.runtime.executablePath, "/repo/src/cli.ts", "language"], cwd: `${HOME}/.raf`, env: {} });
		const done = await statusExec(h.runtime, "event-1", 0);
		expect(done.ok && done.value).toMatchObject({ shell: "raf", args: ["language"], state: "ended", end: { kind: "exit", code: 0 }, result: { language: "en" }, log: { text: "{\"progress\":1}\n" } });
		expect(done.ok && JSON.stringify(done.value)).not.toContain("reason");
	});

	test("rig stdout that is empty or not one JSON object gives no result and a reason", async () => {
		for (const [out, reason] of [["", "empty-result"], ["not json", "invalid-result"], ["[1]", "invalid-result"], ["7", "invalid-result"]] as const) {
			const h = seed();
			await startRigExec(h.runtime, ["status"]);
			h.runtime.process.runStreaming = async (_argv, _cwd, _env, _append, _verbatim, appendStdout) => { if (out !== "") await appendStdout?.(new TextEncoder().encode(out)); return streamed(1); };
			await runExecRunner(h.runtime, "event-1", noBuild);
			const done = await statusExec(h.runtime, "event-1", 0);
			expect(done.ok && done.value).toMatchObject({ state: "ended", end: { kind: "exit", code: 1, reason } });
			expect(done.ok && hasKey(done.value, "result")).toBe(false);
		}
	});

	test("start writes a record and spawns a runner; status pages bytes and reads exit", async () => {
		const h = seed();
		let argv: readonly string[] = [];
		h.runtime.process.spawnDetached = async (command) => { argv = command; confirmed(h); return ok({ exited: false, exitCode: null, stderr: "", pid: PID }); };
		const started = await startExec(h.runtime, "bash", "/work", "echo hi");
		expect(started.ok).toBe(true);
		expect(argv.slice(-2)).toEqual(["exec-runner", "event-1"]);
		expect(h.fs.files.get(`${ROOT}/event-1/record.json`)).toContain("echo hi");
		h.fs.seed(`${ROOT}/event-1/log`, "x".repeat(EXEC_LOG_CHUNK_BYTES + 2));
		const first = await statusExec(h.runtime, "event-1", 0);
		expect(first.ok && first.value).toMatchObject({ state: "running", log: { from: 0, to: EXEC_LOG_CHUNK_BYTES, size: EXEC_LOG_CHUNK_BYTES + 2 } });
		const second = await statusExec(h.runtime, "event-1", EXEC_LOG_CHUNK_BYTES);
		expect(second.ok && second.value).toMatchObject({ log: { from: EXEC_LOG_CHUNK_BYTES, to: EXEC_LOG_CHUNK_BYTES + 2, text: "xx" } });
		h.fs.seed(`${ROOT}/event-1/exit.json`, JSON.stringify({ kind: "exit", code: 3, at: NOW }));
		const ended = await statusExec(h.runtime, "event-1", 0);
		expect(ended.ok && ended.value).toMatchObject({ state: "ended", end: { kind: "exit", code: 3 } });
	});

	test("stop with a live runner only records the request: nothing is killed from outside and the run is still running", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		h.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
		const killed: number[] = [];
		h.runtime.process.killGroup = async (pid) => { killed.push(pid); return ok(undefined); };
		h.runtime.process.killTree = async (pid) => { killed.push(pid); return ok(undefined); };
		expect(await stopExec(h.runtime, "event-1")).toMatchObject({ ok: true, value: { id: "event-1", stopping: true } });
		expect(killed).toEqual([]);
		expect(h.fs.files.has(`${ROOT}/event-1/stop-request`)).toBe(true);
		const state = await statusExec(h.runtime, "event-1", 0);
		expect(state.ok && state.value).toMatchObject({ state: "running" });
	});

	test("a stop the runner did not act on within the grace kills the runner's process group on POSIX, its process tree on Windows, and ends stopped", async () => {
		for (const platform of ["linux", "darwin", "windows"] as const) {
			const h = seed(platform);
			await startExec(h.runtime, "bash", "/work", "echo hi");
			h.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
			const calls: string[] = [];
			h.runtime.process.killTree = async (pid) => { calls.push(`tree:${pid}`); h.runtime.process.createdAt = async () => ok({}); return ok(undefined); };
			h.runtime.process.killGroup = async (pid) => { calls.push(`group:${pid}`); h.runtime.process.createdAt = async () => ok({}); return ok(undefined); };
			const start = Date.parse(NOW);
			let at = start;
			h.runtime.clock.now = () => new Date(at);
			h.runtime.clock.nowText = () => new Date(at).toISOString();
			expect((await stopExec(h.runtime, "event-1")).ok).toBe(true);
			expect(calls).toEqual([]);
			at = start + EXEC_STOP_GRACE_MS;
			expect((await stopExec(h.runtime, "event-1")).ok).toBe(true);
			expect(calls).toEqual([platform === "windows" ? `tree:${PID}` : `group:${PID}`]);
			const state = await statusExec(h.runtime, "event-1", 0);
			expect(state.ok && state.value).toMatchObject({ state: "ended", end: { kind: "stopped" } });
		}
	});

	// The kill port answers ok; the runner counts as gone once `gone()` says so (checked by identity on each poll after the kill).
	const killedRun = async (platform: "linux" | "windows", gone: (polls: number) => boolean) => {
		const h = seed(platform);
		await startExec(h.runtime, "bash", "/work", "echo hi");
		h.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
		h.fs.seed(`${ROOT}/event-1/stop-request`, new Date(Date.parse(NOW) - EXEC_STOP_GRACE_MS).toISOString());
		const calls: string[] = [];
		let at = Date.parse(NOW);
		h.runtime.clock.now = () => new Date(at);
		h.runtime.clock.nowText = () => new Date(at).toISOString();
		h.runtime.clock.sleep = async (ms) => { at += ms; };
		let killedAlready = false;
		let polls = 0;
		h.runtime.process.killTree = async (pid) => { calls.push(`tree:${pid}`); killedAlready = true; return ok(undefined); };
		h.runtime.process.killGroup = async (pid) => { calls.push(`group:${pid}`); killedAlready = true; return ok(undefined); };
		h.runtime.process.createdAt = async () => {
			if (killedAlready) polls += 1;
			const present: Record<string, string | null> = killedAlready && gone(polls) ? {} : { [PID]: "born" };
			return ok(present);
		};
		return { h, calls };
	};

	test("an outside kill that returns ok but leaves the runner alive answers an error, writes no end and keeps the request", async () => {
		for (const platform of ["linux", "windows"] as const) {
			const { h, calls } = await killedRun(platform, () => false);
			expect(await stopExec(h.runtime, "event-1")).toMatchObject({ ok: false, error: { code: "exec-io" } });
			expect(calls).toEqual([platform === "windows" ? `tree:${PID}` : `group:${PID}`]);
			expect(h.fs.files.has(`${ROOT}/event-1/exit.json`)).toBe(false);
			expect(h.fs.files.has(`${ROOT}/event-1/stop-request`)).toBe(true);
		}
	});

	test("an outside kill that returns ok and whose runner is gone on a later poll records stopped", async () => {
		for (const platform of ["linux", "windows"] as const) {
			const { h } = await killedRun(platform, (polls) => polls >= 2);
			expect(await stopExec(h.runtime, "event-1")).toMatchObject({ ok: true, value: { stopping: true } });
			expect(JSON.parse(h.fs.files.get(`${ROOT}/event-1/exit.json`) ?? "{}")).toMatchObject({ kind: "stopped", code: null });
		}
	});

	test("paging never splits a UTF-8 character between responses", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		h.fs.seed(`${ROOT}/event-1/log`, `${"x".repeat(EXEC_LOG_CHUNK_BYTES - 1)}\u20ac`);
		const first = await statusExec(h.runtime, "event-1", 0);
		expect(first.ok && first.value).toMatchObject({ log: { to: EXEC_LOG_CHUNK_BYTES - 1, text: "x".repeat(EXEC_LOG_CHUNK_BYTES - 1) } });
		const second = await statusExec(h.runtime, "event-1", EXEC_LOG_CHUNK_BYTES - 1);
		expect(second.ok && second.value).toMatchObject({ log: { text: "\u20ac", to: EXEC_LOG_CHUNK_BYTES + 2 } });
	});

	test("a reused PID is never killed", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		h.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
		h.runtime.process.createdAt = async () => ok({ [PID]: "different" });
		let killed = false;
		h.runtime.process.killGroup = async () => { killed = true; return ok(undefined); };
		await stopExec(h.runtime, "event-1");
		expect(killed).toBe(false);
		const state = await statusExec(h.runtime, "event-1", 0);
		expect(state.ok && state.value).toMatchObject({ state: "ended", end: { kind: "lost" } });
	});

	test("stale heartbeat is lost and unsafe ids are refused", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		runnerNeverRan(h);
		h.runtime.clock.now = () => new Date(Date.parse(NOW) + EXEC_STALE_MS);
		const state = await statusExec(h.runtime, "event-1", 0);
		expect(state.ok && state.value).toMatchObject({ state: "ended", end: { kind: "lost" } });
		expect((await statusExec(h.runtime, "../bad", 0)).ok).toBe(false);
		expect((await stopExec(h.runtime, "../bad")).ok).toBe(false);
	});

	test("a stale heartbeat with a live runner stays running and records nothing", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		h.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
		h.runtime.clock.now = () => new Date(Date.parse(NOW) + EXEC_STALE_MS * 10);
		expect(await statusExec(h.runtime, "event-1", 0)).toMatchObject({ ok: true, value: { state: "running" } });
		expect(await listExecs(h.runtime)).toMatchObject({ ok: true, value: { runs: [{ state: "running" }] } });
		expect(h.fs.files.has(`${ROOT}/event-1/exit.json`)).toBe(false);
	});

	test("a stale heartbeat with the runner gone records lost once, and a later heartbeat does not undo it", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		h.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
		h.runtime.process.createdAt = async () => ok({});
		h.runtime.clock.now = () => new Date(Date.parse(NOW) + EXEC_STALE_MS);
		expect(await statusExec(h.runtime, "event-1", 0)).toMatchObject({ ok: true, value: { state: "ended", end: { kind: "lost", reason: "process-gone" } } });
		const recorded = h.fs.files.get(`${ROOT}/event-1/exit.json`);
		expect(JSON.parse(recorded ?? "{}")).toMatchObject({ kind: "lost" });
		h.fs.seed(`${ROOT}/event-1/heartbeat`, new Date(Date.parse(NOW) + EXEC_STALE_MS).toISOString());
		h.runtime.process.createdAt = async () => ok({ [PID]: "born" });
		expect(await statusExec(h.runtime, "event-1", 0)).toMatchObject({ ok: true, value: { state: "ended", end: { kind: "lost" } } });
		expect(await listExecs(h.runtime)).toMatchObject({ ok: true, value: { runs: [{ state: "ended", end: { kind: "lost" } }] } });
		expect(h.fs.files.get(`${ROOT}/event-1/exit.json`)).toBe(recorded);
	});

	test("an end the runner writes while the process table is read wins over an unreadable table", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		h.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
		h.runtime.clock.now = () => new Date(Date.parse(NOW) + EXEC_STALE_MS);
		h.runtime.process.createdAt = async () => {
			h.fs.seed(`${ROOT}/event-1/exit.json`, JSON.stringify({ kind: "exit", code: 0, at: NOW }));
			return err("the start time of an exiting process cannot be read");
		};
		expect(await statusExec(h.runtime, "event-1", 0)).toMatchObject({ ok: true, value: { state: "ended", end: { kind: "exit", code: 0 } } });
	});

	test("stop of a lost run kills the runner's leftover process group on POSIX only, and never a reused pid's", async () => {
		for (const [platform, held, expected] of [["linux", undefined, [PID]], ["darwin", undefined, [PID]], ["windows", undefined, []], ["linux", "other", []]] as const) {
			const h = seed(platform);
			await startExec(h.runtime, "bash", "/work", "echo hi");
			h.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
			const table: Record<string, string | null> = held === undefined ? {} : { [PID]: held };
			h.runtime.process.createdAt = async () => ok(table);
			h.runtime.clock.now = () => new Date(Date.parse(NOW) + EXEC_STALE_MS);
			const killed: number[] = [];
			h.runtime.process.killGroup = async (pid) => { killed.push(pid); return ok(undefined); };
			h.runtime.process.killTree = async (pid) => { killed.push(-pid); return ok(undefined); };
			expect(await stopExec(h.runtime, "event-1")).toMatchObject({ ok: true, value: { state: "ended" } });
			expect(killed).toEqual([...expected]);
			expect(await statusExec(h.runtime, "event-1", 0)).toMatchObject({ ok: true, value: { state: "ended", end: { kind: "lost" } } });
		}
	});

	test("stop of a run already recorded lost kills the leftover group", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		h.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
		h.fs.seed(`${ROOT}/event-1/exit.json`, JSON.stringify({ kind: "lost", code: null, at: NOW, reason: "process-gone" }));
		h.runtime.process.createdAt = async () => ok({});
		const killed: number[] = [];
		h.runtime.process.killGroup = async (pid) => { killed.push(pid); return ok(undefined); };
		expect(await stopExec(h.runtime, "event-1")).toMatchObject({ ok: true, value: { state: "ended" } });
		expect(killed).toEqual([PID]);
	});

	test("a stop before the runner's identity is held: no kill, and the runner ends the run stopped without launching a shell", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		let killed = false;
		h.runtime.process.killGroup = async () => { killed = true; return ok(undefined); };
		h.runtime.process.killTree = async () => { killed = true; return ok(undefined); };
		expect(await stopExec(h.runtime, "event-1")).toMatchObject({ ok: true, value: { id: "event-1", stopping: true } });
		expect(killed).toBe(false);
		expect(h.fs.files.has(`${ROOT}/event-1/stop-request`)).toBe(true);
		let built = false;
		let launched = false;
		h.runtime.process.runStreaming = async () => { launched = true; return streamed(0); };
		expect(await runExecRunner(h.runtime, "event-1", async () => { built = true; return apiOk({ argv: ["fake"], env: {}, files: [] }); })).toBe(0);
		expect(built).toBe(false);
		expect(launched).toBe(false);
		expect(await statusExec(h.runtime, "event-1", 0)).toMatchObject({ ok: true, value: { state: "ended", end: { kind: "stopped" } } });
	});

	test("a stop request for a runner that never starts ends lost by the stale heartbeat", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		runnerNeverRan(h);
		expect(await stopExec(h.runtime, "event-1")).toMatchObject({ ok: true, value: { stopping: true } });
		h.runtime.clock.now = () => new Date(Date.parse(NOW) + EXEC_STALE_MS);
		expect(await statusExec(h.runtime, "event-1", 0)).toMatchObject({ ok: true, value: { state: "ended", end: { kind: "lost" } } });
	});

	test("retention removes oldest ended runs, and disabled Windows shells are refused", async () => {
		const h = seed();
		for (let index = 0; index < EXEC_MAX_RUNS + 1; index += 1) {
			const id = `old-${index}`;
			h.fs.seed(`${ROOT}/${id}/record.json`, JSON.stringify({ id, shell: "bash", cwd: "/work", text: "", startedAt: new Date(Date.parse(NOW) - (index + 1) * 1000).toISOString() }));
			h.fs.seed(`${ROOT}/${id}/exit.json`, JSON.stringify({ kind: "exit", code: 0, at: NOW }));
		}
		await startExec(h.runtime, "bash", "/work", "echo hi");
		const list = await listExecs(h.runtime);
		expect(list.ok && list.value.runs.length).toBe(EXEC_MAX_RUNS);
		expect(h.fs.directories.has(`${ROOT}/old-${EXEC_MAX_RUNS}`)).toBe(false);
		const windows = seed();
		windows.runtime.platform = "windows";
		expect((await startExec(windows.runtime, "pwsh", "/work", "echo hi")).ok).toBe(false);
		expect((await startExec(windows.runtime, "cmd", "/work", "echo hi")).ok).toBe(false);
	});

	test("runner uses the injected builder and records output and exit", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		h.runtime.process.runStreaming = async (_argv, _cwd, _env, append) => { await append(new TextEncoder().encode("one\ntwo\n")); return streamed(3); };
		expect(await runExecRunner(h.runtime, "event-1", async () => apiOk({ argv: ["fake"], env: {}, files: [] }))).toBe(0);
		const state = await statusExec(h.runtime, "event-1", 0);
		expect(state.ok && state.value).toMatchObject({ end: { kind: "exit", code: 3 }, log: { text: "one\ntwo\n" } });
	});

	test("a failed end write is recorded as a last-resort end with reason end-write-failed; the runner does not throw", async () => {
		for (const failure of ["throws", "fails"] as const) {
			const h = seed();
			await startExec(h.runtime, "bash", "/work", "echo hi");
			const writeExclusive = h.fs.writeExclusive.bind(h.fs);
			let endWrites = 0;
			h.fs.writeExclusive = async (path, value) => {
				if (path.endsWith("/exit.json")) {
					endWrites += 1;
					if (endWrites === 1) {
						if (failure === "throws") throw new Error("disk gone");
						return err("disk gone");
					}
				}
				return writeExclusive(path, value);
			};
			expect(await runExecRunner(h.runtime, "event-1", async () => apiOk({ argv: ["fake"], env: {}, files: [] }))).toBe(1);
			expect(await statusExec(h.runtime, "event-1", 0)).toMatchObject({ ok: true, value: { state: "ended", end: { kind: "exit", code: 1, reason: "end-write-failed" } } });
		}
	});

	test("an end that cannot be written at all does not make the runner throw", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		const writeExclusive = h.fs.writeExclusive.bind(h.fs);
		h.fs.writeExclusive = async (path, value) => {
			if (path.endsWith("/exit.json")) throw new Error("disk gone");
			return writeExclusive(path, value);
		};
		expect(await runExecRunner(h.runtime, "event-1", async () => apiOk({ argv: ["fake"], env: {}, files: [] }))).toBe(1);
	});

	test("a script file left by an earlier attempt is replaced, not appended to", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		const script = `${ROOT}/event-1/command.sh`;
		h.fs.seed(script, "old script\n");
		await runExecRunner(h.runtime, "event-1", async () => apiOk({ argv: ["fake"], env: {}, files: [{ path: script, bytes: new TextEncoder().encode("new script\n") }] }));
		expect(h.fs.files.get(script)).toBe("new script\n");
	});

	test("a result left by an earlier attempt is replaced, not appended to", async () => {
		const h = seed();
		await startRigExec(h.runtime, ["language"]);
		h.fs.seed(`${ROOT}/event-1/result`, "{\"stale\":true}\n");
		h.runtime.process.runStreaming = async (_argv, _cwd, _env, _append, _verbatim, appendStdout) => {
			await appendStdout?.(new TextEncoder().encode("{\"language\":\"en\"}\n"));
			return streamed(0);
		};
		expect(await runExecRunner(h.runtime, "event-1", noBuild)).toBe(0);
		const done = await statusExec(h.runtime, "event-1", 0);
		expect(done.ok && done.value).toMatchObject({ result: { language: "en" } });
	});

	test("exec never uses the rig lock and requests a hidden runner", async () => {
		const h = seed();
		let lockCalls = 0;
		const writeExclusive = h.fs.writeExclusive.bind(h.fs);
		h.fs.writeExclusive = async (path, value) => { if (path.endsWith("/rig.lock")) lockCalls += 1; return writeExclusive(path, value); };
		let hidden = false;
		h.runtime.process.spawnDetached = async (_command, _grace, _limit, _path, options) => { hidden = options?.windowsHide === true; confirmed(h); return ok({ exited: false, exitCode: null, stderr: "", pid: PID }); };
		await startExec(h.runtime, "bash", "/work", "echo hi");
		await listExecs(h.runtime);
		await statusExec(h.runtime, "event-1", 0);
		await runExecRunner(h.runtime, "event-1", async () => apiOk({ argv: ["fake"], env: {}, files: [] }));
		await stopExec(h.runtime, "event-1");
		expect(lockCalls).toBe(0);
		expect(hidden).toBe(true);
	});

	test("record is published after the initial log and heartbeat", async () => {
		const h = seed();
		const writeExclusive = h.fs.writeExclusive.bind(h.fs);
		let complete = false;
		h.fs.writeExclusive = async (path, value) => {
			if (path.endsWith("/record.json")) complete = h.fs.files.has(`${ROOT}/event-1/log`) && h.fs.files.has(`${ROOT}/event-1/heartbeat`);
			return writeExclusive(path, value);
		};
		await startExec(h.runtime, "bash", "/work", "echo hi");
		expect(complete).toBe(true);
	});

	test("runner records identity before launch and a stop request makes the runner kill its members itself and end stopped", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		runnerNeverRan(h);
		expect(h.fs.files.has(`${ROOT}/event-1/identity.json`)).toBe(false);
		let closeChild: () => void = () => {};
		let launched: () => void = () => {};
		const ready = new Promise<void>((resolve) => { launched = resolve; });
		h.runtime.process.runStreaming = async () => {
			expect(h.fs.files.get(`${ROOT}/event-1/identity.json`)).toBe(JSON.stringify({ pid: PID, pidCreated: "born" }));
			launched();
			await new Promise<void>((resolve) => { closeChild = resolve; });
			return streamed(0);
		};
		// The members' count is what the command's exit leaves behind: the runner's own kill ends the command and empties the run.
		let members = 1;
		h.runtime.process.runMembers = async () => ok(members);
		h.runtime.process.killRunMembers = async () => { members = 0; closeChild(); return ok(undefined); };
		let outside = false;
		h.runtime.process.killGroup = async () => { outside = true; return ok(undefined); };
		const runner = runExecRunner(h.runtime, "event-1", async () => apiOk({ argv: ["fake"], env: {}, files: [] }));
		await ready;
		expect((await stopExec(h.runtime, "event-1"))).toMatchObject({ ok: true, value: { stopping: true } });
		expect(await runner).toBe(0);
		expect(outside).toBe(false);
		expect((await statusExec(h.runtime, "event-1", 0))).toMatchObject({ ok: true, value: { end: { kind: "stopped" } } });
		const other = seed();
		await startExec(other.runtime, "bash", "/work", "echo hi");
		other.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
		await stopExec(other.runtime, "event-1");
		await runExecRunner(other.runtime, "event-1", async () => apiOk({ argv: ["fake"], env: {}, files: [] }));
		expect((await statusExec(other.runtime, "event-1", 0))).toMatchObject({ ok: true, value: { end: { kind: "stopped" } } });
	});

	test("a failed outside kill leaves the run running with its request in place, so a later stop retries", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		h.fs.seed(`${ROOT}/event-1/identity.json`, JSON.stringify({ pid: PID, pidCreated: "born" }));
		h.fs.seed(`${ROOT}/event-1/stop-request`, new Date(Date.parse(NOW) - EXEC_STOP_GRACE_MS).toISOString());
		h.runtime.process.killGroup = async () => err("kill failed");
		expect(await stopExec(h.runtime, "event-1")).toMatchObject({ ok: false });
		expect(h.fs.files.has(`${ROOT}/event-1/stop-request`)).toBe(true);
		expect(await statusExec(h.runtime, "event-1", 0)).toMatchObject({ ok: true, value: { state: "running" } });
	});

	test("broken entries do not prevent listing or starting and invalid records are pruned", async () => {
		const h = seed();
		await startExec(h.runtime, "bash", "/work", "echo hi");
		await h.fs.ensureDirectory(`${ROOT}/missing`);
		h.fs.seed(`${ROOT}/invalid/record.json`, "{");
		for (const id of ["no-heartbeat", "bad-end"]) {
			h.fs.seed(`${ROOT}/${id}/record.json`, JSON.stringify({ id, shell: "bash", cwd: "/work", text: "", startedAt: NOW }));
		}
		h.fs.seed(`${ROOT}/bad-end/heartbeat`, NOW);
		h.fs.seed(`${ROOT}/bad-end/exit.json`, "{");
		const listed = await listExecs(h.runtime);
		expect(listed.ok && listed.value.runs).toHaveLength(3);
		if (listed.ok) for (const id of ["no-heartbeat", "bad-end"]) expect(listed.value.runs.find((run) => run.id === id)).toMatchObject({ state: "ended", end: { kind: "lost", reason: expect.any(String) } });
		expect((await statusExec(h.runtime, "invalid", 0)).ok).toBe(false);
		expect((await stopExec(h.runtime, "missing")).ok).toBe(false);
		expect((await startExec(h.runtime, "bash", "/work", "echo hi")).ok).toBe(true);
		expect(h.fs.directories.has(`${ROOT}/missing`)).toBe(false);
		expect(h.fs.directories.has(`${ROOT}/invalid`)).toBe(false);
	});

	test("a record-less directory survives a concurrent start until it is a stale window old", async () => {
		const h = seed();
		const now = Date.parse(NOW);
		const fresh = `${ROOT}/fresh`;
		const young = `${ROOT}/young`;
		const old = `${ROOT}/old`;
		// A start creates its directory and then its record within moments: a younger record-less directory may be in progress.
		await h.fs.ensureDirectory(fresh);
		h.fs.mtimes.set(fresh, now);
		await h.fs.ensureDirectory(young);
		h.fs.mtimes.set(young, now - EXEC_STALE_MS + 1);
		await h.fs.ensureDirectory(old);
		h.fs.mtimes.set(old, now - EXEC_STALE_MS);
		expect((await startExec(h.runtime, "bash", "/work", "echo hi")).ok).toBe(true);
		expect(h.fs.directories.has(fresh)).toBe(true);
		expect(h.fs.directories.has(young)).toBe(true);
		expect(h.fs.directories.has(old)).toBe(false);
	});

	test("invalid heartbeat and unreadable end are reported as lost", async () => {
		const h = seed();
		for (const id of ["invalid-beat", "unreadable-end"]) {
			h.fs.seed(`${ROOT}/${id}/record.json`, JSON.stringify({ id, shell: "bash", cwd: "/work", text: "", startedAt: NOW }));
			h.fs.seed(`${ROOT}/${id}/heartbeat`, id === "invalid-beat" ? "invalid" : NOW);
		}
		h.fs.seed(`${ROOT}/unreadable-end/exit.json`, "{}");
		const readText = h.fs.readText.bind(h.fs);
		h.fs.readText = async (path) => { if (path.endsWith("/unreadable-end/exit.json")) throw new Error("unreadable"); return readText(path); };
		const listed = await listExecs(h.runtime);
		if (!listed.ok) throw new Error("list failed");
		for (const id of ["invalid-beat", "unreadable-end"]) expect(listed.value.runs.find((run) => run.id === id)).toMatchObject({ state: "ended", end: { kind: "lost", reason: expect.any(String) } });
	});
});
