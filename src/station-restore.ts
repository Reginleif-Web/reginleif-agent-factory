import type { ApiResult } from "./output.js";
import type { RuntimePorts } from "./ports.js";
import type { SessionProcess, SessionRecord } from "./session-core.js";
import type { StationConfig } from "./station-config.js";

import { bridgeAtBoot, liveRelayHolders } from "./boot-bridge.js";
import { runSession, transcriptMode } from "./commands/session-run.js";
import { emitRigEvent, readRigState } from "./commands/shared.js";
import { joinPath } from "./file-system.js";
import { hubAlive } from "./hub-process.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, SESSION_IO, STATION_BOOT, STATION_CONFIG } from "./output.js";
import { errorText } from "./result.js";
import { readOwnerEndedAt } from "./session-owner-end.js";
import { relayProcess } from "./session-relay.js";
import { liveAmong, readSession, sessionLive } from "./session-core.js";
import { dockerStartsAtLogon, factoryEnabled, waitForDockerEngine } from "./station-docker.js";
import { readBootIdentity } from "./station-boot.js";
import { transcriptInterrupted } from "./transcript-tail.js";
import { readStationConfig, readStationState, writeStationState } from "./station-config.js";
import { ID_PATTERN, REQUEST_SUFFIX } from "../plugins/agent-rig-window/mod/queue-protocol.js";

// Brings back the Claude sessions that a reboot cut short (docs/superpowers/specs/station-autostart-design.md, "Which sessions are restored").

export type SkipReason = "running" | "clean-end" | "not-before-boot" | "owner-ended" | "too-old" | "no-directory" | "over-cap";

// What the selection needs to know about one session record.
export type RestoreCandidate = {
	id: string;
	cwd: string | null;
	cwdExists: boolean;
	// The process files the hooks left (a clean end deletes its own), and which of them name a live process now.
	processes: readonly SessionProcess[];
	live: boolean;
	// The newest of the transcript's last write and the newest process start (ms); null when neither is known.
	lastActivityMs: number | null;
	// When the owner last ended it through rig (ms), or null.
	ownerEndedAtMs: number | null;
};

export type Selection = { selected: RestoreCandidate[]; skipped: Array<{ id: string; reason: SkipReason }> };

const startedBefore = (process: SessionProcess, boot: number): boolean => {
	// A process with no creation time cannot be placed on either side of the boot, so it proves nothing.
	if (process.pidCreated === null) return false;
	const created = Date.parse(process.pidCreated);
	return Number.isFinite(created) && created <= boot;
};

const newestStart = (processes: readonly SessionProcess[]): number | null => {
	let newest: number | null = null;
	for (const process of processes) {
		const started = Date.parse(process.startedAt);
		if (Number.isFinite(started) && (newest === null || started > newest)) newest = started;
	}
	return newest;
};

// The rule, in the order a session is judged. A session is open at shutdown when
//  1. no process of it is running now, and
//  2. it has at least one process file: a clean end (the SessionEnd hook) deletes its own file, so no file means the session was closed, and
//  3. a process of it started before this boot (it died with the reboot; a file from a process that started after the boot is not a victim of it;
//     "this boot" is the start of the kernel, event 27 of the System log, so a Fast Startup start counts as one), and
//  4. the owner did not end it through rig after its newest process started (`raf session stop|cleanup|mode` kill without a clean end), and
//  5. it was active within `maxAgeMs` of now, and
//  6. its directory still exists.
// The sessions left are ordered by last activity, newest first, and the first `max` are restored.
export const selectSessions = (candidates: readonly RestoreCandidate[], options: { bootStartMs: number; nowMs: number; maxAgeMs: number; max: number }): Selection => {
	const skipped: Selection["skipped"] = [];
	const eligible: RestoreCandidate[] = [];
	for (const candidate of candidates) {
		let reason: SkipReason | null = null;
		if (candidate.live) reason = "running";
		else if (candidate.processes.length === 0) reason = "clean-end";
		else if (!candidate.processes.some((process) => startedBefore(process, options.bootStartMs))) reason = "not-before-boot";
		else if (candidate.ownerEndedAtMs !== null && candidate.ownerEndedAtMs >= (newestStart(candidate.processes) ?? Number.NEGATIVE_INFINITY)) reason = "owner-ended";
		else if (candidate.lastActivityMs === null || candidate.lastActivityMs < options.nowMs - options.maxAgeMs) reason = "too-old";
		else if (!candidate.cwdExists) reason = "no-directory";
		if (reason === null) eligible.push(candidate); else skipped.push({ id: candidate.id, reason });
	}
	eligible.sort((a, b) => (b.lastActivityMs ?? 0) - (a.lastActivityMs ?? 0) || a.id.localeCompare(b.id));
	for (const over of eligible.slice(options.max)) skipped.push({ id: over.id, reason: "over-cap" });
	return { selected: eligible.slice(0, options.max), skipped };
};

const missing = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

// Every session record, with what the selection reads. Reads only: `lookupSession` would delete a record whose transcript is gone.
export const collectCandidates = async (runtime: RuntimePorts): Promise<ApiResult<RestoreCandidate[]>> => {
	const io = (detail: string) => apiFail(SESSION_IO, messagesFor(runtime.language).session.io(detail));
	let entries;
	try { entries = await runtime.fs.listDirectory(joinPath(runtime.dataRoot, "sessions")); }
	catch (error) { return missing(error) ? apiOk([]) : io(errorText(error)); }
	const records: SessionRecord[] = [];
	for (const entry of entries) {
		if (entry.directory || !entry.name.endsWith(REQUEST_SUFFIX)) continue;
		const id = entry.name.slice(0, -REQUEST_SUFFIX.length);
		if (!ID_PATTERN.test(id)) continue;
		const record = await readSession(runtime, id);
		// A damaged record is not a session to restore; `raf session list` is where it is reported.
		if (record.ok) records.push(record.value);
	}
	// One creation-time query for every process of every record.
	const pids = [...new Set(records.flatMap((record) => record.processes.filter((process) => process.pidCreated !== null).map((process) => process.pid)))];
	let created: Record<string, string | null> = {};
	if (pids.length > 0) {
		const queried = await runtime.process.createdAt(pids);
		if (!queried.ok) return io(queried.error);
		created = queried.value;
	}
	const candidates: RestoreCandidate[] = [];
	for (const record of records) {
		let cwdExists = false;
		if (record.cwd !== null) { try { await runtime.fs.listDirectory(record.cwd); cwdExists = true; } catch { cwdExists = false; } }
		const transcript = record.transcriptPath === null ? null : await runtime.fs.stat(record.transcriptPath);
		const times = [transcript?.mtimeMs ?? null, newestStart(record.processes)].filter((time): time is number => time !== null);
		// A session whose claude runs in a terminal relay is running even when its hook has not registered a process (src/session-relay.ts).
		const relay = await relayProcess(runtime, record.id);
		if (!relay.ok) return relay;
		candidates.push({
			id: record.id,
			cwd: record.cwd,
			cwdExists,
			processes: record.processes,
			live: liveAmong(record.processes, created).length > 0 || relay.value !== null,
			lastActivityMs: times.length === 0 ? null : Math.max(...times),
			ownerEndedAtMs: await readOwnerEndedAt(runtime, record.id),
		});
	}
	return apiOk(candidates);
};

export const RESTORE_STATE_FILE = "restore-state.json";
const HUB_POLL_MS = 5_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_SECOND = 1000;

export type RestoreOptions = { dryRun: boolean; force: boolean };
export type RestoreResult = {
	status: "done" | "already-restored" | "dry-run" | "disabled";
	// The sessions the rule chose (newest activity first), the ones launched, and the ones whose launch failed.
	selected: string[];
	restored: string[];
	// The restored sessions the reboot interrupted mid-work, launched with the first message (a dry run lists the ones that would be).
	woken: string[];
	failed: Array<{ id: string; code: string }>;
	skipped: Array<{ id: string; reason: SkipReason }>;
	hub: "running" | "not-running" | "not-checked";
	// Docker's engine at the end of the restore (checked only when the factory feature is on).
	docker: "running" | "not-running" | "not-checked";
	// The migration bridge step that ran first (boot-bridge.ts): none (nothing pending), bridged, pending or failed (reported as an event).
	bridge: "none" | "bridged" | "pending" | "failed";
};

// `prompt` is the first message of the launch (null: the session opens and waits).
type Launch = (runtime: RuntimePorts, session: SessionRecord, mode: string | null, prompt: string | null) => Promise<ApiResult<unknown>>;
const defaultLaunch: Launch = (runtime, session, mode, prompt) => runSession(runtime, session, mode, null, undefined, prompt);

// A restored session is woken when its transcript ends in work the model never finished (src/transcript-tail.ts); the owner's end and a
// clean end are already out of the selection. An idle session, or one with no readable transcript, opens and waits.
const interrupted = (runtime: RuntimePorts, session: SessionRecord): Promise<boolean> => transcriptInterrupted(runtime, session.transcriptPath);

const folderName = (cwd: string | null): string => (cwd ?? "").replaceAll("\\", "/").split("/").filter((part) => part.length > 0).at(-1) ?? "";

// The hub's Scheduled Task starts at the same logon, so sessions launched at once would start before the Telegram plugin has a hub to
// register with. Waits for a hub process (hub-process.ts: the task's state is no signal, the task goes back to Ready while the hub keeps
// running), at most `minutes`, and never fails a restore: a hub that does not come is reported.
const waitForHub = async (runtime: RuntimePorts, minutes: number): Promise<RestoreResult["hub"]> => {
	const state = await readRigState(runtime);
	if (!state.ok || state.value.features.telegram !== true) return "not-checked";
	const deadline = runtime.clock.now().getTime() + minutes * MS_PER_MINUTE;
	for (;;) {
		const running = await hubAlive(runtime);
		if (running.ok && running.value) return "running";
		if (!running.ok) return "not-checked";
		const remaining = deadline - runtime.clock.now().getTime();
		if (remaining <= 0) return "not-running";
		await runtime.clock.sleep(Math.min(HUB_POLL_MS, remaining));
	}
};

// A process of the session is alive (a recorded one, or the claude of its terminal relay: `sessionLive`), or a terminal relay holds its lock
// (`terminals/<id>.lock`): the relay is up before it has written its own record, and a second launch would start a second relay on the same session.
const runningNow = async (runtime: RuntimePorts, session: SessionRecord): Promise<boolean> => {
	const live = await sessionLive(runtime, session);
	if (live.ok && live.value) return true;
	return (await liveRelayHolders(runtime, runtime.dataRoot)).some((holder) => holder.session === session.id);
};

export type RestoreAnswer = RestoreResult & { config: StationConfig };

export const restoreSessions = async (initial: RuntimePorts, options: RestoreOptions, launch: Launch = defaultLaunch): Promise<ApiResult<RestoreAnswer>> => {
	// The first step: a migration bridge that `raf install` could not finish is finished before anything opens a file in the old folder (a dry run changes nothing).
	const bridge = options.dryRun ? { status: "none" as const, runtime: initial } : await bridgeAtBoot(initial);
	const runtime = bridge.runtime;
	const m = messagesFor(runtime.language);
	const config = await readStationConfig(runtime);
	if (!config.ok) return apiFail(STATION_CONFIG, config.error);
	const withConfig = (result: RestoreResult): ApiResult<RestoreAnswer> => apiOk({ ...result, bridge: bridge.status, config: { ...config.value } });
	const empty: RestoreResult = { status: "done", selected: [], restored: [], woken: [], failed: [], skipped: [], hub: "not-checked", docker: "not-checked", bridge: bridge.status };
	if (config.value.restoreMax === 0) return withConfig({ ...empty, status: "disabled" });
	// Without the boot there is no telling which sessions it cut short, nor a restore from its repeat: refuse, loudly.
	const boot = await readBootIdentity(runtime);
	if (boot === null) return apiFail(STATION_BOOT, m.station.bootUnknown());
	const previous = await readStationState(runtime, RESTORE_STATE_FILE);
	if (!options.force && !options.dryRun && previous !== null && previous.bootId === boot.id) return withConfig({ ...empty, status: "already-restored" });
	const collected = await collectCandidates(runtime);
	if (!collected.ok) return collected;
	const selection = selectSessions(collected.value, { bootStartMs: boot.atMs, nowMs: runtime.clock.now().getTime(), maxAgeMs: config.value.restoreMaxAgeHours * MS_PER_HOUR, max: config.value.restoreMax });
	const selected = selection.selected.map((candidate) => candidate.id);
	if (options.dryRun) {
		const woken: string[] = [];
		for (const id of selected) {
			const record = await readSession(runtime, id);
			if (record.ok && await interrupted(runtime, record.value)) woken.push(id);
		}
		return withConfig({ ...empty, status: "dry-run", selected, woken, skipped: selection.skipped });
	}
	// The boot is marked before the first launch: a restore interrupted halfway (a second reboot is a new boot) must not start twice in one boot.
	const marked = await writeStationState(runtime, RESTORE_STATE_FILE, { bootId: boot.id, startedAt: runtime.clock.nowText(), selected });
	if (!marked.ok) return apiFail(SESSION_IO, m.session.io(marked.error));
	const startedMs = runtime.clock.now().getTime();
	const result: RestoreResult = { ...empty, selected, skipped: selection.skipped };
	if (selection.selected.length > 0) result.hub = await waitForHub(runtime, config.value.hubWaitMinutes);
	for (const [index, candidate] of selection.selected.entries()) {
		// One after another: the next launch starts only after this session registered (runSession waits for it) and the gap has passed.
		if (index > 0 && config.value.restoreGapSeconds > 0) await runtime.clock.sleep(config.value.restoreGapSeconds * MS_PER_SECOND);
		const record = await readSession(runtime, candidate.id);
		const label = folderName(candidate.cwd) || candidate.id.slice(0, 8);
		if (!record.ok) { result.failed.push({ id: candidate.id, code: record.error.code }); continue; }
		// The selection was made before the hub wait, which can take minutes, and the hub starts a session itself when a topic message arrives:
		// a session that is running now (a process of it, or a live terminal relay that holds its lock) is never launched a second time.
		if (await runningNow(runtime, record.value)) { result.skipped.push({ id: candidate.id, reason: "running" }); continue; }
		const wake = await interrupted(runtime, record.value);
		const launched = await launch(runtime, record.value, await transcriptMode(runtime, record.value.transcriptPath), wake ? m.station.wakePrompt() : null);
		if (launched.ok) {
			result.restored.push(candidate.id);
			if (wake) result.woken.push(candidate.id);
			await emitRigEvent(runtime, "session-restored", "info", wake ? m.station.sessionWoken(label, candidate.id) : m.station.sessionRestored(label, candidate.id));
		} else {
			result.failed.push({ id: candidate.id, code: launched.error.code });
			await emitRigEvent(runtime, "session-restore-failed", "warn", m.station.sessionRestoreFailed(label, candidate.id, launched.error.message));
		}
	}
	// The factory needs Docker's engine; sessions do not, so this look comes after them. One event when the engine is still down at the end of the hub wait window.
	if (await factoryEnabled(runtime)) {
		result.docker = await waitForDockerEngine(runtime, startedMs, config.value.hubWaitMinutes) ? "running" : "not-running";
		if (result.docker === "not-running") {
			// The same three-switch check as `raf station status`: an engine that is down because Docker was never set to start says which switch.
			const startup = await dockerStartsAtLogon(runtime);
			await emitRigEvent(runtime, "docker-engine-down", "warn", m.station.dockerEngineDown(config.value.hubWaitMinutes, startup.state === "on" ? null : startup.reason));
		}
	}
	await writeStationState(runtime, RESTORE_STATE_FILE, { bootId: boot.id, finishedAt: runtime.clock.nowText(), restored: result.restored, woken: result.woken, failed: result.failed.map((failure) => failure.id) });
	return withConfig(result);
};
