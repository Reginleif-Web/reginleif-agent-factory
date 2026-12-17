import { describe, expect, test } from "bun:test";

import { runCli } from "../src/cli.js";
import { startCommand } from "../src/commands/session-run.js";
import { messagesFor } from "../src/messages.js";
import { ok } from "../src/result.js";
import { createMemoryRuntime, FAKE_OWNER_CREATED } from "./fakes/memory-runtime.js";

const ID = "22222222-2222-2222-2222-222222222222";
const HOME = "/home/test";
const ROOT = `${HOME}/.raf`;
const RECORD = `${ROOT}/sessions/${ID}.json`;
const CREATED = "2026-01-01";
const NEW_PID = 43;
const LIVE_PID = 42;
// What the SessionStart hook writes once the new claude is up: the record with its transcript and one live process (the legacy single-pid form).
const registered = { session_id: ID, cwd: "/work", transcript_path: `${HOME}/.claude/projects/-work/${ID}.jsonl`, pid: NEW_PID, pid_created: CREATED, started_at: CREATED, ended_at: null, config_dir: "" };
const code = (result: { ok: true } | { ok: false; error: { code: string } }): string => result.ok ? "ok" : result.error.code;

const setup = () => {
	const h = createMemoryRuntime();
	h.fs.directories.add("/work");
	h.fs.seed("/usr/bin/tmux", "");
	h.fs.seed(`${ROOT}/state.json`, JSON.stringify({ mode: "dev", paths: { repo: "/repo", hub: "/hub" }, features: {}, records: {}, badPairs: [], pendingHubRestart: null }));
	let now = 0;
	h.runtime.clock.now = () => new Date(now);
	h.runtime.clock.sleep = async (ms) => { now += ms; };
	const owner = String(h.runtime.lock.process.pid);
	h.runtime.process.createdAt = async (pids) => ok(Object.fromEntries(pids.map((pid) => [String(pid), String(pid) === owner ? FAKE_OWNER_CREATED : CREATED])));
	const launches: string[][] = [];
	// The launch the fake terminal starts: the hook of the new session registers it. `outcome` decides what the spawn does.
	let outcome: "registers" | "fails" | "silent" = "registers";
	let recordAtSpawn: unknown = null;
	h.runtime.process.spawnDetached = async (command) => {
		launches.push([...command]);
		recordAtSpawn = h.fs.files.has(RECORD) ? JSON.parse(await h.fs.readText(RECORD)) : null;
		if (outcome === "fails") return { ok: false, error: "launch error" };
		if (outcome === "registers") h.fs.seed(RECORD, JSON.stringify(registered));
		return ok({ exited: false, exitCode: null, stderr: "" });
	};
	return { h, launches, recordAtSpawn: () => recordAtSpawn, outcome: (value: typeof outcome) => { outcome = value; } };
};
const start = (s: ReturnType<typeof setup>, args: readonly string[]) => startCommand(s.h.runtime, args, () => {});

describe("raf session start", () => {
	test("an unknown id starts a new session with --session-id in the given directory", async () => {
		const s = setup();
		const result = await start(s, [ID, "--cwd", "/work"]);
		expect(result).toEqual({ ok: true, value: { session: ID, pid: NEW_PID, mode: null, account: null } });
		expect(s.launches).toEqual([["/usr/bin/tmux", "new-session", "-d", "-c", "/work", "claude", "--session-id", ID]]);
		// The Rig record exists, without a transcript, before the process does.
		expect(s.recordAtSpawn()).toMatchObject({ session_id: ID, cwd: "/work", transcript_path: null, config_dir: "" });
	});
	test("passes the mode and the account to the launch", async () => {
		const s = setup();
		s.h.fs.seed("/usr/bin/cswap", "");
		const result = await start(s, [ID, "--cwd", "/work", "--account", "3", "--mode", "plan"]);
		expect(result).toEqual({ ok: true, value: { session: ID, pid: NEW_PID, mode: "plan", account: 3 } });
		expect(s.launches[0]).toEqual(["/usr/bin/tmux", "new-session", "-d", "-c", "/work", "/usr/bin/cswap", "run", "3", "--share-history", "--", "--session-id", ID, "--permission-mode", "plan"]);
	});
	test("a live session is refused", async () => {
		const s = setup();
		s.h.fs.seed(RECORD, JSON.stringify({ ...registered, pid: LIVE_PID }));
		expect(code(await start(s, [ID, "--cwd", "/work"]))).toBe("session-running");
		expect(s.launches).toEqual([]);
	});
	test("an existing transcript is refused under the record, the main login and any account's config dir", async () => {
		for (const transcript of [`${HOME}/.claude/projects/-other/${ID}.jsonl`, `${HOME}/.claude-swap-backup/sessions/2-main/projects/-other/${ID}.jsonl`]) {
			const s = setup();
			s.h.fs.seed(transcript, "{}\n");
			const result = await start(s, [ID, "--cwd", "/work"]);
			expect(code(result)).toBe("session-exists");
			expect(result.ok ? "" : result.error.message).toBe(messagesFor("en").session.exists(ID));
			expect(s.launches).toEqual([]);
			expect(s.h.fs.files.has(RECORD)).toBe(false);
		}
		const s = setup();
		s.h.fs.seed("/elsewhere/transcript.jsonl", "{}\n");
		s.h.fs.seed(RECORD, JSON.stringify({ ...registered, pid: undefined, pid_created: null, ended_at: CREATED, transcript_path: "/elsewhere/transcript.jsonl" }));
		expect(code(await start(s, [ID, "--cwd", "/work"]))).toBe("session-exists");
		expect(s.launches).toEqual([]);
	});
	test("a leftover record with no transcript and no live process is started again", async () => {
		const s = setup();
		s.h.fs.seed(RECORD, JSON.stringify({ session_id: ID, cwd: "/gone", transcript_path: null, config_dir: "", pid_error: null, started_at: "2025-12-31" }));
		const result = await start(s, [ID, "--cwd", "/work"]);
		expect(result).toEqual({ ok: true, value: { session: ID, pid: NEW_PID, mode: null, account: null } });
		expect(s.launches.length).toBe(1);
		expect(s.recordAtSpawn()).toMatchObject({ cwd: "/work", transcript_path: null });
	});
	test("a failed launch removes the record it wrote, a timeout too", async () => {
		const failed = setup();
		failed.outcome("fails");
		expect(code(await start(failed, [ID, "--cwd", "/work"]))).toBe("launch-failed");
		expect(failed.recordAtSpawn()).not.toBeNull();
		expect(failed.h.fs.files.has(RECORD)).toBe(false);
		const silent = setup();
		silent.outcome("silent");
		expect(code(await start(silent, [ID, "--cwd", "/work"]))).toBe("launch-timeout");
		expect(silent.h.fs.files.has(RECORD)).toBe(false);
	});
	test("a launch that cannot be built leaves no record", async () => {
		const noCswap = setup();
		expect(code(await start(noCswap, [ID, "--cwd", "/work", "--account", "3"]))).toBe("launch-invalid");
		expect(noCswap.launches).toEqual([]);
		expect(noCswap.h.fs.files.has(RECORD)).toBe(false);
		const badMode = setup();
		expect(code(await start(badMode, [ID, "--cwd", "/work", "--mode", "nope"]))).toBe("launch-invalid");
		expect(badMode.h.fs.files.has(RECORD)).toBe(false);
	});
	test("a relative or missing directory is refused before anything is written", async () => {
		for (const cwd of ["work", "./work", "/missing"]) {
			const s = setup();
			expect(code(await start(s, [ID, "--cwd", cwd]))).toBe("launch-invalid");
			expect(s.launches).toEqual([]);
			expect(s.h.fs.files.has(RECORD)).toBe(false);
		}
		const windows = createMemoryRuntime("windows");
		windows.fs.directories.add("C:/work");
		expect(code(await startCommand(windows.runtime, [ID, "--cwd", "work"], () => {}))).toBe("launch-invalid");
	});
	test("bad arguments are usage errors, a bad id is refused", async () => {
		const s = setup();
		for (const args of [[], [ID], [ID, "--cwd"], [ID, "--cwd", "/work", "--cwd", "/work"], [ID, "--cwd", "/work", "--account"], [ID, "--cwd", "/work", "--bogus", "x"]]) expect(code(await start(s, args))).toBe("usage");
		expect(code(await start(s, ["not-a-uuid", "--cwd", "/work"]))).toBe("session-bad-id");
		expect(s.launches).toEqual([]);
	});
	test("the CLI answers with one JSON object", async () => {
		const s = setup();
		const output: string[] = [];
		await runCli(["session", "start", ID, "--cwd", "/work"], (line) => output.push(line), s.h.runtime);
		expect(output).toHaveLength(1);
		expect(JSON.parse(output[0])).toEqual({ session: ID, pid: NEW_PID, mode: null, account: null });
	});
});
