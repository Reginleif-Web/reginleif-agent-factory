import { describe, expect, test } from "bun:test";

import { stopSession } from "../src/commands/session-stop.js";
import { liveProcesses, listSessions, readSession, sessionLive } from "../src/session-core.js";
import { readOwnerEndedAt } from "../src/session-owner-end.js";
import { collectCandidates, selectSessions } from "../src/station-restore.js";
import { createMemoryRuntime, FAKE_OWNER_CREATED } from "./fakes/memory-runtime.js";

// A session Rig launched itself runs in a terminal relay of raf-hub, which writes `terminals/<id>.json` once its claude child exists. When
// Claude Code stops on a startup dialog its SessionStart hook never runs, so the hook-written process file of this launch does not exist and
// the relay record is the only witness of the running process. Every decision "is the session running / which process" must see it.
// All processes, the relay and its HTTP port are fakes: nothing real is ever contacted or killed.

const ID = "stuck-session";
const ROOT = "/home/test/.raf";
const SESSIONS = `${ROOT}/sessions`;
const TOKEN = "cd".repeat(32);
const PORT = 40123;
const T0 = Date.parse("2026-12-03T09:00:00.000Z");
const HOUR = 3_600_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const microseconds = (ms: number): string => iso(ms).replace("Z", "123Z");

// The old process file is from before the last boot (it died with the machine); the relay of the relaunch started a minute after the boot.
const OLD_PID = 101;
const RELAY_PID = 800;
const CHILD_PID = 900;
const BOOT = T0;
const CHILD_STARTED = T0 + 20_000;
const RECORD_WRITTEN = T0 + 30_000;

const setup = (options: { relay?: boolean; childCreated?: number } = {}) => {
	const h = createMemoryRuntime();
	h.fs.directories.add("/work/p");
	h.fs.seed(`${SESSIONS}/${ID}.json`, JSON.stringify({ session_id: ID, cwd: "/work/p", transcript_path: `/transcripts/${ID}.jsonl`, config_dir: "", started_at: iso(T0 - 5 * HOUR) }));
	h.fs.seed(`${SESSIONS}/${ID}/processes/${OLD_PID}.json`, JSON.stringify({ pid: OLD_PID, pid_created: microseconds(T0 - 3 * HOUR - 1000), started_at: iso(T0 - 3 * HOUR) }));
	h.fs.seed(`/transcripts/${ID}.jsonl`, "{}\n");
	h.fs.mtimes.set(`/transcripts/${ID}.jsonl`, T0 - HOUR);
	const record = `${ROOT}/terminals/${ID}.json`;
	if (options.relay !== false) {
		h.fs.seed(record, JSON.stringify({ schemaVersion: 1, session: ID, generation: "g1", pid: RELAY_PID, childPid: CHILD_PID, port: PORT, token: TOKEN, cwd: "/work/p" }));
		h.fs.mtimes.set(record, RECORD_WRITTEN);
	}
	const now = { ms: T0 + 120_000 };
	h.runtime.clock.now = () => new Date(now.ms);
	h.runtime.clock.nowText = () => iso(now.ms);
	h.runtime.clock.sleep = async (ms) => { now.ms += ms; };
	// The process table. The old process is dead; the relay and its child live unless a test says otherwise.
	const table: Record<string, string | null> = {
		[String(h.runtime.lock.process.pid)]: FAKE_OWNER_CREATED,
		[String(RELAY_PID)]: microseconds(CHILD_STARTED - 1000),
		[String(CHILD_PID)]: microseconds(options.childCreated ?? CHILD_STARTED),
	};
	h.runtime.process.createdAt = async (pids) => ({ ok: true, value: Object.fromEntries(pids.map((pid) => [String(pid), table[String(pid)] ?? null])) });
	const kills: number[] = [];
	h.runtime.process.killTree = async (pid) => { kills.push(pid); table[String(pid)] = null; return { ok: true, value: undefined }; };
	const requests: Array<{ url: string; method: string; authorization: string | undefined }> = [];
	h.runtime.http = { request: async (url, init) => { requests.push({ url, method: init.method, authorization: init.headers.Authorization }); return { status: 200, json: async () => ({ ok: true }) }; } };
	return { h, table, kills, requests, now };
};

const read = async (h: ReturnType<typeof setup>["h"]) => {
	const record = await readSession(h.runtime, ID);
	if (!record.ok) throw new Error(record.error.message);
	return record.value;
};

describe("a session that only its terminal relay shows is running", () => {
	test("the shared lookup, status and the restore's candidate list all see the relay's claude", async () => {
		const { h } = setup();
		const session = await read(h);
		expect(await sessionLive(h.runtime, session)).toEqual({ ok: true, value: true });
		const live = await liveProcesses(h.runtime, session);
		expect(live.ok && live.value.map((process) => process.pid)).toEqual([CHILD_PID]);
		const listed = await listSessions(h.runtime);
		expect(listed.ok && listed.value.sessions.find((entry) => entry.id === ID)).toMatchObject({ live: true, pid: CHILD_PID });
		const collected = await collectCandidates(h.runtime);
		if (!collected.ok) throw new Error(collected.error.message);
		expect(collected.value.find((entry) => entry.id === ID)?.live).toBe(true);
		expect(selectSessions(collected.value, { bootStartMs: BOOT, nowMs: T0 + 120_000, maxAgeMs: 48 * HOUR, max: 6 }).skipped).toEqual([{ id: ID, reason: "running" }]);
	});

	test("a process that reused the child's number after the record was written is not the session", async () => {
		const { h, kills } = setup({ childCreated: RECORD_WRITTEN + 60_000 });
		const session = await read(h);
		expect(await sessionLive(h.runtime, session)).toEqual({ ok: true, value: false });
		const result = await stopSession(h.runtime, session, () => {});
		expect(result.ok && result.value).toEqual({ session: ID, stopped: false, reason: "not-running" });
		expect(kills).toEqual([]);
	});

	test("a record of another session, or a dead child, shows nothing", async () => {
		const other = setup();
		other.h.fs.seed(`${ROOT}/terminals/${ID}.json`, JSON.stringify({ session: "someone-else", pid: RELAY_PID, childPid: CHILD_PID, port: PORT, token: TOKEN }));
		other.h.fs.mtimes.set(`${ROOT}/terminals/${ID}.json`, RECORD_WRITTEN);
		expect(await sessionLive(other.h.runtime, await read(other.h))).toEqual({ ok: true, value: false });
		const dead = setup();
		dead.table[String(CHILD_PID)] = null;
		expect(await sessionLive(dead.h.runtime, await read(dead.h))).toEqual({ ok: true, value: false });
	});
});

describe("the owner's stop of a session stuck before Claude Code registered it", () => {
	test("stops the relay's claude by pid, retires the relay through its own dispose, and marks the owner's end so the restore skips it", async () => {
		const { h, kills, requests } = setup();
		const result = await stopSession(h.runtime, await read(h), () => {});
		expect(result.ok && result.value).toEqual({ session: ID, stopped: true, compacted: null });
		expect(kills).toEqual([CHILD_PID]);
		expect(requests).toEqual([{ url: `http://127.0.0.1:${PORT}/dispose`, method: "POST", authorization: `Bearer ${TOKEN}` }]);
		// Written when the kill was ordered (the clock then moves on while the stop waits for the process to go).
		expect(await readOwnerEndedAt(h.runtime, ID)).toBeGreaterThanOrEqual(T0 + 120_000);
		// The next boot: the old process file is from before it, the child is gone, and only the marker says the owner ended the session.
		const collected = await collectCandidates(h.runtime);
		if (!collected.ok) throw new Error(collected.error.message);
		expect(selectSessions(collected.value, { bootStartMs: T0 + 60_000, nowMs: T0 + 180_000, maxAgeMs: 48 * HOUR, max: 6 }).skipped).toEqual([{ id: ID, reason: "owner-ended" }]);
	});

	test("an unreachable relay does not fail the stop", async () => {
		const { h, kills } = setup();
		h.runtime.http = { request: async () => { throw new Error("connect ECONNREFUSED"); } };
		const result = await stopSession(h.runtime, await read(h), () => {});
		expect(result.ok && result.value.stopped).toBe(true);
		expect(kills).toEqual([CHILD_PID]);
	});

	test("a stop with nothing alive reports not running and still marks the owner's end", async () => {
		const { h, kills } = setup({ relay: false });
		expect(await readOwnerEndedAt(h.runtime, ID)).toBeNull();
		const result = await stopSession(h.runtime, await read(h), () => {});
		expect(result.ok && result.value).toEqual({ session: ID, stopped: false, reason: "not-running" });
		expect(kills).toEqual([]);
		expect(await readOwnerEndedAt(h.runtime, ID)).toBe(T0 + 120_000);
		const collected = await collectCandidates(h.runtime);
		if (!collected.ok) throw new Error(collected.error.message);
		expect(selectSessions(collected.value, { bootStartMs: T0 + 60_000, nowMs: T0 + 180_000, maxAgeMs: 48 * HOUR, max: 6 }).skipped).toEqual([{ id: ID, reason: "owner-ended" }]);
	});

	test("a stop that finds another stop at work on the session also marks the owner's end", async () => {
		const { h } = setup({ relay: false });
		h.fs.seed(`${SESSIONS}/${ID}/ending.json`, JSON.stringify({ pid: 99, pidCreated: "owner", token: "owner-token", takenOver: false, otherOwners: [] }));
		h.runtime.process.createdAt = async (pids) => ({ ok: true, value: Object.fromEntries(pids.map((pid) => [String(pid), pid === 99 ? null : FAKE_OWNER_CREATED])) });
		const result = await stopSession(h.runtime, await read(h), () => {});
		expect(result.ok && result.value.stopped).toBe(false);
		expect(await readOwnerEndedAt(h.runtime, ID)).toBe(T0 + 120_000);
	});
});
