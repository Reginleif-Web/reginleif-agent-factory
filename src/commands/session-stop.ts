import type { ApiResult, ProgressEvent } from "../output.js";
import type { RuntimePorts } from "../ports.js";
import type { SessionProcess, SessionRecord } from "../session-core.js";
import type { SessionEnding } from "../session-ending.js";

import { apiFail, apiOk, PROGRESS_CODE_SESSION_COMPACTING, PROGRESS_CODE_SESSION_TERMINATING, SESSION_IO, SESSION_STOP_TIMEOUT, SESSION_UNKNOWN } from "../output.js";
import { messagesFor } from "../messages.js";
import { compactSessionCore, liveAmong, liveProcesses, lookupSession, processKey, readSession, requestSession, sessionLive, SESSION_POLL_MS, SESSION_TIMEOUTS } from "../session-core.js";
import { withSessionEnding } from "../session-ending.js";
import { markOwnerEnded } from "../session-owner-end.js";
import { disposeRelay, relayProcess } from "../session-relay.js";

// A stop compacts the session first only when it holds more tokens than this. The threshold is rig's own; its origin is not recorded in this repo.
const STOP_COMPACT_TOKENS = 120_000;
// The stop waits at most this long (ms) for the session to end.
const STOP_TIMEOUT_MS = 15_000;

type Compact = { tokensBefore: number; tokensAfter: number } | { skip: string } | { error: string };
type StopResult = { session: string; stopped: false; reason: "not-running"; compacted?: Compact } | { session: string; stopped: true; compacted: Compact | null };
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const endSession = async (runtime: RuntimePorts, session: SessionRecord): Promise<ApiResult<boolean>> => {
	// Every live process of the session is stopped, each only while its creation time still matches the record.
	const live = await liveProcesses(runtime, session);
	if (!live.ok) return live;
	if (live.value.length === 0) return apiOk(false);
	for (const process of live.value) {
		const killed = await runtime.process.killTree(process.pid);
		if (!killed.ok) return apiFail(SESSION_IO, messagesFor(runtime.language).session.io(killed.error));
	}
	// Marked as soon as the kill is ordered: the process files stay behind a kill, and the restore after a reboot must read them as the owner's end.
	await markOwnerEnded(runtime, session.id);
	const deadline = runtime.clock.now().getTime() + STOP_TIMEOUT_MS;
	for (;;) {
		const current = await liveProcesses(runtime, session);
		if (!current.ok) return current;
		if (current.value.length === 0) {
			// The child is dead; its relay is retired through its own end so it does not linger holding the session's lock.
			await disposeRelay(runtime, session.id);
			return apiOk(true);
		}
		const remaining = deadline - runtime.clock.now().getTime();
		if (remaining <= 0) return apiFail(SESSION_STOP_TIMEOUT, messagesFor(runtime.language).session.stopTimeout());
		await runtime.clock.sleep(Math.min(SESSION_POLL_MS, remaining));
	}
};

// Used by mode while it holds ownership through both this stop and its following launch.
// `compact: false` skips the compaction a stop of a large session starts first: a session that is replaced (`raf session renew`) is not worth compacting.
export type StopOptions = { compact?: boolean };

export const stopEndingSession = async (runtime: RuntimePorts, session: SessionRecord, progress: (event: ProgressEvent) => void, ending: SessionEnding, options: StopOptions = {}): Promise<ApiResult<StopResult>> => {
	const live = await sessionLive(runtime, session);
	if (!live.ok) return live;
	if (!live.value) return apiOk({ session: session.id, stopped: false, reason: "not-running" });
	let compacted: Compact | null = null;
	const usage = options.compact === false ? null : await requestSession(runtime, session, "usage", {}, SESSION_TIMEOUTS.usage, progress);
	if (usage !== null && usage.ok && object(usage.value) && object(usage.value.context)) {
		const context = usage.value.context;
		const tokens = typeof context.tokens === "number" ? context.tokens : object(context.breakdown) && typeof context.breakdown.totalTokens === "number" ? context.breakdown.totalTokens : null;
		if (tokens !== null && tokens > STOP_COMPACT_TOKENS) {
			const takenOver = await ending.takenOver();
			if (!takenOver.ok) return takenOver;
			if (takenOver.value) compacted = { error: messagesFor(runtime.language).session.ended() };
			else {
				progress({ code: PROGRESS_CODE_SESSION_COMPACTING });
				const compact = await compactSessionCore(runtime, session, undefined, progress);
				compacted = compact.ok ? compact.value : { error: compact.error.message };
			}
		}
	}
	progress({ code: PROGRESS_CODE_SESSION_TERMINATING });
	const current = await lookupSession(runtime, session.id);
	if (!current.ok && current.error.code !== SESSION_UNKNOWN) return current;
	const stopped = current.ok ? await endSession(runtime, current.value) : apiOk(false);
	if (!stopped.ok) return stopped;
	if (stopped.value) return apiOk({ session: session.id, stopped: true, compacted });
	return compacted === null ? apiOk({ session: session.id, stopped: false, reason: "not-running" }) : apiOk({ session: session.id, stopped: false, reason: "not-running", compacted });
};

// The owner's stop is their word that the session is ended, whether or not anything was running to kill: the marker is written for every stop
// that did not fail, so the restore after a reboot never revives it (a session stuck before Claude Code registered it has nothing running by
// the hook's record, and the owner still ended it).
export const stopSession = async (runtime: RuntimePorts, session: SessionRecord, progress: (event: ProgressEvent) => void, options: StopOptions = {}): Promise<ApiResult<StopResult>> => {
	const result = await stopWithEnding(runtime, session, progress, options);
	if (result.ok) await markOwnerEnded(runtime, session.id);
	return result;
};

const stopWithEnding = (runtime: RuntimePorts, session: SessionRecord, progress: (event: ProgressEvent) => void, options: StopOptions): Promise<ApiResult<StopResult>> => withSessionEnding<StopResult>(runtime, session.id,
	(ending) => stopEndingSession(runtime, session, progress, ending, options),
	async (observe) => {
		let stopped = false;
		let announced = false;
		let finalizing = false;
		const terminating = new Map<string, { process: SessionProcess; deadline: number }>();
		// One identity snapshot covers both fresh registrations and interrupted owners in each poll.
		// A dead owner's in-flight launch keeps the wait alive through its registration deadline.
		for (;;) {
			const current = await readSession(runtime, session.id);
			if (!current.ok && current.error.code !== SESSION_UNKNOWN) return current;
			const relay = await relayProcess(runtime, session.id);
			if (!relay.ok) return relay;
			const candidates = new Map([...(current.ok ? current.value.processes : []), ...(relay.value === null ? [] : [relay.value])].map((process) => [processKey(process), process]));
			for (const [key, pending] of terminating) candidates.set(key, pending.process);
			const processes = [...candidates.values()];
			const observed = await observe(processes.filter((process) => process.pidCreated !== null).map((process) => process.pid));
			if (!observed.ok) return observed;
			const live = liveAmong(processes, observed.value.created);
			const liveKeys = new Set(live.map(processKey));
			for (const key of terminating.keys()) if (!liveKeys.has(key)) terminating.delete(key);
			if (live.length > 0 && !announced) { announced = true; progress({ code: PROGRESS_CODE_SESSION_TERMINATING }); }
			for (const process of live) {
				const key = processKey(process);
				const pending = terminating.get(key);
				if (pending !== undefined && runtime.clock.now().getTime() >= pending.deadline) return apiFail(SESSION_STOP_TIMEOUT, messagesFor(runtime.language).session.stopTimeout());
				await markOwnerEnded(runtime, session.id);
				const killed = await runtime.process.killTree(process.pid);
				if (!killed.ok) return apiFail(SESSION_IO, messagesFor(runtime.language).session.io(killed.error));
				if (pending === undefined) terminating.set(key, { process, deadline: runtime.clock.now().getTime() + STOP_TIMEOUT_MS });
				stopped = true;
			}
			if (!observed.value.waiting) {
				if (finalizing && live.length === 0) {
					if (stopped) await disposeRelay(runtime, session.id);
					return stopped ? apiOk({ session: session.id, stopped: true, compacted: null }) : apiOk({ session: session.id, stopped: false, reason: "not-running" });
				}
				finalizing = true;
			}
			if (observed.value.waiting || live.length > 0) await runtime.clock.sleep(Math.min(SESSION_POLL_MS, observed.value.registrationRemainingMs ?? SESSION_POLL_MS));
		}
	},
);
