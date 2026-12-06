import type { ApiResult } from "./output.js";
import type { RuntimePorts } from "./ports.js";

import { LAUNCH_REGISTRATION_WAIT_MS } from "./commands/session-run.js";
import { stopSession } from "./commands/session-stop.js";
import { emitRigEvent } from "./commands/shared.js";
import { atomicWrite, joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk } from "./output.js";
import { COMPACT_TIMEOUT_MS, readSession, sessionLive, SESSION_POLL_MS } from "./session-core.js";
import { readRelayConnection, relayProcess } from "./session-relay.js";
import { promptKind } from "./terminal-screen.js";

// Session renewal (docs/superpowers/specs/session-renew-design.md): `raf session renew` starts a successor session and hands the rest to a
// detached finisher (`raf session renew-finish`), which stops the old session once the new one is up and the old one is idle.

// Session renewal is a Rig feature that is off by default (`raf feature session-renewal enable`): `raf session renew` refuses until it is on, and its rule
// reaches the generated CLAUDE.md only while it is on.
export const RENEW_FEATURE = "session-renewal";
export const RENEW_DISABLED = "renew-disabled";
export const RENEW_NOT_IN_SESSION = "renew-not-in-session";
export const RENEW_NO_RELAY = "renew-no-relay";
export const RENEW_IN_PROGRESS = "renew-in-progress";
export const RENEW_GIT_FAILED = "renew-git-failed";
export const RENEW_DIRTY_TREE = "renew-dirty-tree";
export const RENEW_NO_UPSTREAM = "renew-no-upstream";
export const RENEW_UNPUSHED = "renew-unpushed";
export const RENEW_HANDOFF_MISSING = "renew-handoff-missing";
export const RENEW_HANDOFF_STALE = "renew-handoff-stale";
export const RENEW_HANDOFF_INCOMPLETE = "renew-handoff-incomplete";
export const RENEW_NO_RELAY_LAUNCH = "renew-no-relay-launch";
export const RENEW_PROMPT_PATH = "renew-prompt-path";
export const RENEW_FINISHER_FAILED = "renew-finisher-failed";
export const RENEW_MARKER_INVALID = "renew-marker-invalid";
export const RENEW_NEW_NOT_UP = "renew-new-not-up";
export const RENEW_OLD_NOT_IDLE = "renew-old-not-idle";
export const RENEW_STOP_FAILED = "renew-stop-failed";

// The variable the new session's environment carries: the id of the session it replaces (read by the hub's plugin, which then moves the topic).
export const SUCCESSOR_VARIABLE = "RAF_SUCCESSOR_OF";

// The sections a handoff must have, each with a non-empty body (the spec's list; the rule chunk base/rules/claude-session-renewal.md names the same).
export const REQUIRED_SECTIONS = ["Goal and state", "Next step", "Open items", "Where things are", "Owner's standing instructions"] as const;

// How long the finisher waits for the new session to register: the allowance `raf session run` gives the same launch path.
export const RENEW_REGISTRATION_WAIT_MS = LAUNCH_REGISTRATION_WAIT_MS;
// How long it waits for the old session to reach its idle prompt: the allowance of a queued `/compact`, which waits for the turn to end the same way
// (COMPACT_TIMEOUT_MS here, COMMAND_WAIT_MS in raf-hub terminal/queued-command.mjs): a turn that runs longer is not "free soon".
export const RENEW_IDLE_WAIT_MS = COMPACT_TIMEOUT_MS;
// How long the idle prompt must hold before the old session is stopped: the relay's own settle time before it types into an idle prompt
// (COMMAND_SETTLE_MS in raf-hub terminal/queued-command.mjs; twice the longest redraw gap of a working session, 280 ms, measured there).
export const RENEW_IDLE_SETTLE_MS = 600;
// The stop of one session waits at most 15 s (STOP_TIMEOUT_MS in commands/session-stop.ts); a finisher runs at most one stop, and one more such wait covers the relay's retirement.
export const RENEW_STOP_ALLOWANCE_MS = 2 * 15_000;
// A marker still "in progress" after this long belongs to a finisher that cannot be running any more (its own bounds add up to this), so it blocks nothing.
export const RENEW_FINISHER_TOTAL_MS = RENEW_REGISTRATION_WAIT_MS + RENEW_IDLE_WAIT_MS + RENEW_STOP_ALLOWANCE_MS;
// The relay answers on the loopback address within milliseconds; a hung relay must not hang the finisher (same as `raf session compact`).
const RELAY_TIMEOUT_MS = 5000;

export type RenewState = "starting" | "waiting-registration" | "waiting-idle" | "done" | "failed";
export type RenewMarker = { old: string; new: string; handoff: string; state: RenewState; startedAt: string; updatedAt: string; reason: string | null };
const STATES: readonly string[] = ["starting", "waiting-registration", "waiting-idle", "done", "failed"];
const IN_PROGRESS: readonly RenewState[] = ["starting", "waiting-registration", "waiting-idle"];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const markerPath = (runtime: RuntimePorts, old: string): string => joinPath(runtime.dataRoot, "sessions", old, "renew.json");

export const readRenewMarker = async (runtime: RuntimePorts, old: string): Promise<RenewMarker | null> => {
	try {
		const value: unknown = JSON.parse(await runtime.fs.readText(markerPath(runtime, old)));
		if (!isObject(value) || value.old !== old || typeof value.new !== "string" || typeof value.handoff !== "string" || typeof value.state !== "string" || !STATES.includes(value.state)
			|| typeof value.startedAt !== "string" || typeof value.updatedAt !== "string" || !(value.reason === null || typeof value.reason === "string")) return null;
		return { old, new: value.new, handoff: value.handoff, state: value.state as RenewState, startedAt: value.startedAt, updatedAt: value.updatedAt, reason: value.reason };
	} catch { return null; }
};

export const writeRenewMarker = async (runtime: RuntimePorts, marker: RenewMarker): Promise<ApiResult<void>> => {
	const written = await atomicWrite(runtime.fs, markerPath(runtime, marker.old), `${JSON.stringify({ ...marker, updatedAt: runtime.clock.nowText() })}\n`, messagesFor(runtime.language));
	return written.ok ? apiOk(undefined) : apiFail("session-io", messagesFor(runtime.language).session.io(written.error));
};

export const removeRenewMarker = async (runtime: RuntimePorts, old: string): Promise<void> => {
	try { await runtime.fs.remove(markerPath(runtime, old)); } catch { /* nothing to remove */ }
};

// A renewal of the session is running when its marker says so and the finisher's own bounds have not yet run out.
export const renewalInProgress = (runtime: RuntimePorts, marker: RenewMarker | null): boolean => {
	if (marker === null || !IN_PROGRESS.includes(marker.state)) return false;
	const started = Date.parse(marker.startedAt);
	return !Number.isFinite(started) || runtime.clock.now().getTime() - started < RENEW_FINISHER_TOTAL_MS;
};

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/u;
const FENCE = /^\s*(?:```|~~~)/u;
const normalizeTitle = (title: string): string => title.replaceAll("’", "'").trim();

// The required sections that are missing or empty. A section runs from its heading to the next heading of the same or a higher level (deeper
// headings belong to its body); its body counts when it holds any text besides headings. Headings inside a code fence are text.
export const incompleteSections = (text: string): string[] => {
	const filled = new Map<string, boolean>();
	let open: { name: string; level: number } | null = null;
	let fenced = false;
	for (const line of text.split(/\r?\n/u)) {
		if (FENCE.test(line)) fenced = !fenced;
		const heading = fenced || FENCE.test(line) ? null : HEADING.exec(line);
		if (heading !== null) {
			const level = heading[1]?.length ?? 0;
			if (open !== null && level <= open.level) open = null;
			const title = normalizeTitle(heading[2] ?? "");
			if (open === null && (REQUIRED_SECTIONS as readonly string[]).includes(title)) {
				open = { name: title, level };
				if (!filled.has(title)) filled.set(title, false);
			}
			continue;
		}
		if (open !== null && line.trim() !== "") filled.set(open.name, true);
	}
	return REQUIRED_SECTIONS.filter((name) => filled.get(name) !== true);
};

// What the relay's /screen says of the session: whether its child runs and whether the prompt is idle. Null: the relay did not answer.
const readScreen = async (runtime: RuntimePorts, connection: { port: number; token: string }): Promise<{ running: boolean; idle: boolean } | null> => {
	const timer = new AbortController();
	try {
		const request = runtime.http.request(`http://127.0.0.1:${connection.port}/screen`, { method: "GET", headers: { Authorization: `Bearer ${connection.token}` } });
		request.catch(() => undefined);
		const response = await Promise.race([request, runtime.clock.sleep(RELAY_TIMEOUT_MS, timer.signal).then(() => null)]);
		if (response === null || response.status !== 200) return null;
		const body = await response.json();
		if (!isObject(body) || typeof body.screen !== "string") return null;
		return { running: body.status === "running", idle: promptKind(body.screen) === "idle" };
	} catch { return null; } finally { timer.abort(); }
};

const waitUntil = async (runtime: RuntimePorts, limitMs: number, ready: () => Promise<boolean>): Promise<boolean> => {
	const deadline = runtime.clock.now().getTime() + limitMs;
	for (;;) {
		if (await ready()) return true;
		const remaining = deadline - runtime.clock.now().getTime();
		if (remaining <= 0) return false;
		await runtime.clock.sleep(Math.min(SESSION_POLL_MS, remaining));
	}
};

export type RenewalOutcome = { old: string; new: string; outcome: "renewed" | "old-already-ended" };

// The finisher: waits for the new session, then for the old one to be idle, then stops the old one the way `raf session stop` does (owner-ended, so a
// reboot never brings it back). A new session that does not come up is stopped instead and the old one stays. Every step is bounded.
export const finishRenewal = async (runtime: RuntimePorts, old: string, successor: string): Promise<ApiResult<RenewalOutcome>> => {
	const m = messagesFor(runtime.language).session;
	const marker = await readRenewMarker(runtime, old);
	if (marker === null || marker.new !== successor || !IN_PROGRESS.includes(marker.state)) return apiFail(RENEW_MARKER_INVALID, m.renewMarkerInvalid(old));
	const progress = async (state: RenewState, reason: string | null = null): Promise<void> => { await writeRenewMarker(runtime, { ...marker, state, reason }); };
	const fail = async (code: string, message: string, event: string): Promise<ApiResult<never>> => {
		await progress("failed", code);
		await emitRigEvent(runtime, "session-renew-failed", "warn", event);
		return apiFail(code, message);
	};

	await progress("waiting-registration");
	const registered = await waitUntil(runtime, RENEW_REGISTRATION_WAIT_MS, async () => {
		const record = await readSession(runtime, successor);
		if (!record.ok) return false;
		const live = await sessionLive(runtime, record.value);
		return live.ok && live.value;
	});
	if (!registered) {
		// The old session stays; the new one that never came up is stopped so it cannot start later on its own.
		const record = await readSession(runtime, successor);
		if (record.ok) await stopSession(runtime, record.value, () => undefined, { compact: false });
		return fail(RENEW_NEW_NOT_UP, m.renewNewNotUp(successor), m.renewEventNewNotUp(old, successor));
	}

	await progress("waiting-idle");
	const watch: { ended: boolean; idleSince: number | null } = { ended: false, idleSince: null };
	const idle = await waitUntil(runtime, RENEW_IDLE_WAIT_MS, async () => {
		const child = await relayProcess(runtime, old);
		if (child.ok && child.value === null) { watch.ended = true; return true; }
		const connection = await readRelayConnection(runtime, old);
		const screen = connection === null ? null : await readScreen(runtime, connection);
		if (screen !== null && !screen.running) { watch.ended = true; return true; }
		const now = runtime.clock.now().getTime();
		if (screen === null || !screen.idle) { watch.idleSince = null; return false; }
		watch.idleSince ??= now;
		return now - watch.idleSince >= RENEW_IDLE_SETTLE_MS;
	});
	if (!idle) return fail(RENEW_OLD_NOT_IDLE, m.renewOldNotIdle(old), m.renewEventOldBusy(old, successor));

	const record = await readSession(runtime, old);
	if (!record.ok) return fail(RENEW_STOP_FAILED, record.error.message, m.renewEventStopFailed(old, successor, record.error.message));
	const stopped = await stopSession(runtime, record.value, () => undefined, { compact: false });
	if (!stopped.ok) return fail(RENEW_STOP_FAILED, stopped.error.message, m.renewEventStopFailed(old, successor, stopped.error.message));
	await progress("done");
	await emitRigEvent(runtime, "session-renewed", "info", m.renewEventDone(old, successor));
	return apiOk({ old, new: successor, outcome: watch.ended ? "old-already-ended" : "renewed" });
};
