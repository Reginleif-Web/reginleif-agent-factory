import type { ApiResult } from "./output.js";
import type { RuntimePorts } from "./ports.js";
import type { SessionProcess } from "./session-core.js";

import { joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, SESSION_IO } from "./output.js";

// The terminal relay of raf-hub runs a session's claude under a pseudo-terminal and writes `terminals/<session id>.json` once the child exists:
// `{ session, generation, pid (the relay), childPid (claude), port, token }`. For a session Rig launched itself this record is as good a witness of
// "the session runs, and this is its process" as the hook-written process file, and the only one while Claude Code sits on a startup dialog and
// its SessionStart hook has not run. Every place that decides a session is running, or looks for its process, reads it through here.

const TERMINALS_DIRECTORY = "terminals";
// The record is written after the child was created, so the child of this record was created no later than the record was written. A process of the
// same number created later is another process that reused the number. The slack is the same as the lock check's (boot-bridge.ts): file times and
// process creation times come from different clocks.
export const RELAY_CREATED_TOLERANCE_MS = 2000;
const RELAY_TOKEN = /^[a-f0-9]{64}$/;
const MAX_PORT = 65535;
const HTTP_CONFLICT = 409;
// The relay answers on the loopback address within milliseconds; a hung relay must not hang the stop (same as `raf session compact`).
const RELAY_TIMEOUT_MS = 5000;
// /dispose is refused until the relay has seen its child exit; the exit is seen a moment after the kill.
const DISPOSE_ATTEMPTS = 5;
const DISPOSE_POLL_MS = 1000;

type RelayRecord = { relayPid: number; childPid: number; recordedAtMs: number; port: number | null; token: string | null };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const positivePid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

// The relay's record of the session, or null when there is none or it is not a record of this session.
const readRelayRecord = async (runtime: RuntimePorts, id: string): Promise<RelayRecord | null> => {
	const path = joinPath(runtime.dataRoot, TERMINALS_DIRECTORY, `${id}.json`);
	try {
		const value: unknown = JSON.parse(await runtime.fs.readText(path));
		const stamp = await runtime.fs.stat(path);
		if (!isObject(value) || value.session !== id || !positivePid(value.pid) || !positivePid(value.childPid) || stamp === null) return null;
		const port = typeof value.port === "number" && Number.isInteger(value.port) && value.port >= 1 && value.port <= MAX_PORT ? value.port : null;
		const token = typeof value.token === "string" && RELAY_TOKEN.test(value.token) ? value.token : null;
		return { relayPid: value.pid, childPid: value.childPid, recordedAtMs: stamp.mtimeMs, port, token };
	} catch { return null; }
};

// The loopback port and bearer token of the session's relay, or null when it has no valid record (what `raf session compact` and the renewal use to talk to it).
export const readRelayConnection = async (runtime: RuntimePorts, id: string): Promise<{ port: number; token: string } | null> => {
	const record = await readRelayRecord(runtime, id);
	return record === null || record.port === null || record.token === null ? null : { port: record.port, token: record.token };
};

const bornBeforeRecord =(created: string | null | undefined, record: RelayRecord): created is string => {
	if (created === null || created === undefined) return false;
	const bornMs = Date.parse(created);
	return Number.isFinite(bornMs) && bornMs <= record.recordedAtMs + RELAY_CREATED_TOLERANCE_MS;
};

// The claude process the relay of the session runs, as a session process with its creation time (so every kill and liveness check that works on
// recorded processes works on it, reused numbers excluded), or null when the session has no relay record or its child is gone.
export const relayProcess = async (runtime: RuntimePorts, id: string): Promise<ApiResult<SessionProcess | null>> => {
	const record = await readRelayRecord(runtime, id);
	if (record === null) return apiOk(null);
	const created = await runtime.process.createdAt([record.childPid]);
	if (!created.ok) return apiFail(SESSION_IO, messagesFor(runtime.language).session.io(created.error));
	const born = created.value[String(record.childPid)];
	if (born === undefined) return apiFail(SESSION_IO, messagesFor(runtime.language).session.io(messagesFor(runtime.language).failure.processTableIncomplete()));
	return apiOk(bornBeforeRecord(born, record) ? { pid: record.childPid, pidCreated: born, startedAt: born } : null);
};

// The relay's own end after its child was killed: `/dispose` retires an exited relay (removes its record and lock, closes it). It is refused
// while the relay still sees the child running, so it is retried a few times. Best effort: a relay that cannot be reached stays as it was, and
// the next launch of the session retires an exited one itself (raf-hub terminal/main.mjs).
export const disposeRelay = async (runtime: RuntimePorts, id: string): Promise<void> => {
	const record = await readRelayRecord(runtime, id);
	if (record === null || record.port === null || record.token === null) return;
	// Only a relay that is still the one that wrote the record gets the token.
	const created = await runtime.process.createdAt([record.relayPid]);
	if (!created.ok || !bornBeforeRecord(created.value[String(record.relayPid)], record)) return;
	for (let attempt = 0; attempt < DISPOSE_ATTEMPTS; attempt++) {
		const timer = new AbortController();
		try {
			const request = runtime.http.request(`http://127.0.0.1:${record.port}/dispose`, { method: "POST", headers: { Authorization: `Bearer ${record.token}` } });
			request.catch(() => undefined);
			const response = await Promise.race([request, runtime.clock.sleep(RELAY_TIMEOUT_MS, timer.signal).then(() => null)]);
			if (response === null || response.status !== HTTP_CONFLICT) return;
		} catch { return; }
		finally { timer.abort(); }
		await runtime.clock.sleep(DISPOSE_POLL_MS);
	}
};
