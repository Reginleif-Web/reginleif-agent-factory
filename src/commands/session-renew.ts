import type { ApiResult, JsonValue } from "../output.js";
import type { RuntimePorts } from "../ports.js";
import type { SessionRecord } from "../session-core.js";

import { randomUUID } from "node:crypto";

import { atomicWrite, joinPath, toSlashPath } from "../file-system.js";
import { runGit } from "../map/git.js";
import { messagesFor } from "../messages.js";
import { apiFail, apiOk, ERROR_CODE_USAGE, LAUNCH_INVALID, SESSION_IO } from "../output.js";
import { rigCommand } from "../self-command.js";
import { lookupSession } from "../session-core.js";
import { finishRenewal, incompleteSections, readRenewMarker, removeRenewMarker, renewalInProgress, RENEW_DIRTY_TREE, RENEW_DISABLED, RENEW_FEATURE, RENEW_FINISHER_FAILED, RENEW_GIT_FAILED, RENEW_HANDOFF_INCOMPLETE, RENEW_HANDOFF_MISSING, RENEW_HANDOFF_STALE, RENEW_IN_PROGRESS, RENEW_NO_RELAY, RENEW_NO_RELAY_LAUNCH, RENEW_NO_UPSTREAM, RENEW_NOT_IN_SESSION, RENEW_PROMPT_PATH, RENEW_UNPUSHED, SUCCESSOR_VARIABLE, writeRenewMarker } from "../session-renew.js";
import { relayProcess } from "../session-relay.js";
import { errorText } from "../result.js";
import { readRigState } from "./shared.js";
import { resolveLaunch, spawnLaunch, transcriptMode } from "./session-run.js";

// `raf session renew --handoff <path>` (docs/superpowers/specs/session-renew-design.md): the session the command runs in is replaced by a fresh one
// in the same project, started from the checked handoff. The command returns at once; a detached finisher stops the old session later.

// The id Claude Code gives its tools (the same variable `raf session compact` reads).
const SESSION_ID_VARIABLE = "CLAUDE_CODE_SESSION_ID";
const RELAY_SESSION_ID = /^[\w-]{1,128}$/u;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const FINISHER_STDERR_LIMIT = 1000;
// The first prompt goes onto the command line of the launch (cmd.exe may parse it): the characters cmd.exe reads as syntax, and control characters, are refused (see tests/station-restore.test.ts for the wake prompt).
const UNSAFE_PROMPT = /["%^&|<>!\u0000-\u001f]/u;
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|[\\/])/u;

export type RenewDependencies = { newId: () => string };
const DEFAULT_DEPENDENCIES: RenewDependencies = { newId: randomUUID };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// The config directory the old session was started under (its account follows from it), "" when the record has none.
const configDirectoryOf = async (runtime: RuntimePorts, id: string): Promise<string> => {
	try {
		const record: unknown = JSON.parse(await runtime.fs.readText(joinPath(runtime.dataRoot, "sessions", `${id}.json`)));
		return isObject(record) && typeof record.config_dir === "string" ? record.config_dir : "";
	} catch { return ""; }
};

type GitChecked = ApiResult<null>;
// Clean working tree, and a branch with an upstream that holds every commit of it.
const checkRepository = async (runtime: RuntimePorts, cwd: string): Promise<GitChecked> => {
	const m = messagesFor(runtime.language).session;
	const status = await runGit(runtime, cwd, ["status", "--porcelain"]);
	if (!status.ok) return apiFail(RENEW_GIT_FAILED, m.renewGitFailed(status.error.message));
	if (status.value.trim() !== "") return apiFail(RENEW_DIRTY_TREE, m.renewDirtyTree());
	const upstream = await runGit(runtime, cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
	if (!upstream.ok || upstream.value.trim() === "") return apiFail(RENEW_NO_UPSTREAM, m.renewNoUpstream());
	const ahead = await runGit(runtime, cwd, ["rev-list", "--count", "@{upstream}..HEAD"]);
	if (!ahead.ok) return apiFail(RENEW_GIT_FAILED, m.renewGitFailed(ahead.error.message));
	const count = Number(ahead.value.trim());
	if (!Number.isInteger(count) || count < 0) return apiFail(RENEW_GIT_FAILED, m.renewGitFailed(ahead.value.trim()));
	return count > 0 ? apiFail(RENEW_UNPUSHED, m.renewUnpushed(count)) : apiOk(null);
};

// The handoff text, once it exists, was written after the session's current process started and has every required section.
const checkHandoff = async (runtime: RuntimePorts, path: string, processStartedAt: string): Promise<ApiResult<string>> => {
	const m = messagesFor(runtime.language).session;
	const stamp = await runtime.fs.stat(path);
	if (stamp === null) return apiFail(RENEW_HANDOFF_MISSING, m.renewHandoffMissing(path));
	const started = Date.parse(processStartedAt);
	if (!Number.isFinite(started) || stamp.mtimeMs <= started) return apiFail(RENEW_HANDOFF_STALE, m.renewHandoffStale(path));
	let text: string;
	try { text = await runtime.fs.readText(path); } catch (error) { return apiFail(SESSION_IO, m.io(errorText(error))); }
	const incomplete = incompleteSections(text);
	return incomplete.length === 0 ? apiOk(text) : apiFail(RENEW_HANDOFF_INCOMPLETE, m.renewHandoffIncomplete(incomplete.join(", ")));
};

export const renewSession = async (runtime: RuntimePorts, args: readonly string[], dependencies: RenewDependencies = DEFAULT_DEPENDENCIES): Promise<ApiResult<JsonValue>> => {
	const m = messagesFor(runtime.language).session;
	if (args.length !== 2 || args[0] !== "--handoff" || args[1] === undefined || args[1] === "") return apiFail(ERROR_CODE_USAGE, m.usageRenew());
	const enabled = await readRigState(runtime);
	if (!enabled.ok) return apiFail(SESSION_IO, enabled.error);
	if (enabled.value.features[RENEW_FEATURE] !== true) return apiFail(RENEW_DISABLED, m.renewDisabled());
	const old = runtime.environment.get(SESSION_ID_VARIABLE);
	if (old === undefined || !RELAY_SESSION_ID.test(old)) return apiFail(RENEW_NOT_IN_SESSION, m.renewNotInSession());
	// The session runs under a terminal relay: its live claude process (and when it started) is the relay's record.
	const relay = await relayProcess(runtime, old);
	if (!relay.ok) return relay;
	if (relay.value === null) return apiFail(RENEW_NO_RELAY, m.renewNoRelay(old));
	const oldRecord = await lookupSession(runtime, old);
	if (!oldRecord.ok) return oldRecord;
	const cwd = oldRecord.value.cwd;
	if (cwd === null) return apiFail(LAUNCH_INVALID, m.launchDirectory());
	const marker = await readRenewMarker(runtime, old);
	if (renewalInProgress(runtime, marker)) return apiFail(RENEW_IN_PROGRESS, m.renewInProgress(marker?.new ?? ""));
	const handoffPath = ABSOLUTE_PATH.test(args[1]) ? args[1] : runtime.resolvePath(runtime.currentDirectory, args[1]);
	const handoff = await checkHandoff(runtime, handoffPath, relay.value.startedAt);
	if (!handoff.ok) return handoff;
	const repository = await checkRepository(runtime, cwd);
	if (!repository.ok) return repository;
	const state = enabled;

	const successor = dependencies.newId();
	if (!SESSION_ID.test(successor)) return apiFail(LAUNCH_INVALID, m.launchSessionId());
	const handoffCopy = joinPath(runtime.dataRoot, "sessions", successor, "handoff.md");
	const prompt = m.renewPrompt(toSlashPath(handoffCopy));
	if (UNSAFE_PROMPT.test(prompt)) return apiFail(RENEW_PROMPT_PATH, m.renewPromptPath());
	const now = runtime.clock.nowText();
	const record: SessionRecord = { id: successor, cwd, transcriptPath: null, startedAt: now, processes: [] };
	// The launch is resolved before anything is written or started: a launch that cannot be built leaves no trace.
	const configDirectory = await configDirectoryOf(runtime, old);
	const recordPath = joinPath(runtime.dataRoot, "sessions", `${successor}.json`);
	const recordText = `${JSON.stringify({ session_id: successor, cwd, transcript_path: null, config_dir: configDirectory, pid_error: null, started_at: now })}\n`;
	const mode = await transcriptMode(runtime, oldRecord.value.transcriptPath);
	const clean = async (): Promise<void> => {
		for (const path of [recordPath, handoffCopy]) { try { await runtime.fs.remove(path); } catch { /* not written yet */ } }
		await removeRenewMarker(runtime, old);
	};
	// The new session's Rig record exists before its first process does, so list, stop and run know the id from the start (the SessionStart hook keeps it).
	const written = await atomicWrite(runtime.fs, recordPath, recordText, messagesFor(runtime.language));
	if (!written.ok) return apiFail(SESSION_IO, m.io(written.error));
	const copied = await atomicWrite(runtime.fs, handoffCopy, handoff.value, messagesFor(runtime.language));
	if (!copied.ok) { await clean(); return apiFail(SESSION_IO, m.io(copied.error)); }
	const launch = await resolveLaunch(runtime, record, mode, null, prompt, { start: "new", environment: { [SUCCESSOR_VARIABLE]: old } });
	if (!launch.ok) { await clean(); return launch; }
	// Only a relay launch carries the successor variable to claude; any other launch form would start a session the hub cannot link to this one.
	if (launch.value.command[1]?.replaceAll("\\", "/").endsWith("/terminal/main.mjs") !== true) { await clean(); return apiFail(RENEW_NO_RELAY_LAUNCH, m.renewNoRelayLaunch()); }
	const started = await writeRenewMarker(runtime, { old, new: successor, handoff: handoffCopy, state: "starting", startedAt: now, updatedAt: now, reason: null });
	if (!started.ok) { await clean(); return started; }

	// The finisher starts first: it waits for the new session on its own bounds, so a launch that then fails only has to stop the finisher.
	const finisher = await runtime.process.spawnDetached(rigCommand(runtime, runtime.resolvePath(state.value.paths.repo, "src", "cli.ts"), ["session", "renew-finish", old, successor]), 0, FINISHER_STDERR_LIMIT, joinPath(runtime.dataRoot, "sessions", old, "renew-finisher-stderr.log"), { windowsHide: true });
	const finisherPid = finisher.ok ? finisher.value.pid : undefined;
	if (!finisher.ok || finisherPid === undefined) {
		await clean();
		return apiFail(RENEW_FINISHER_FAILED, m.renewFinisherFailed(finisher.ok ? messagesFor(runtime.language).failure.missingProcessId() : finisher.error));
	}
	const spawned = await spawnLaunch(runtime, launch.value.command);
	if (!spawned.ok) {
		await runtime.process.killTree(finisherPid);
		await clean();
		return spawned;
	}
	return apiOk({ old, new: successor, handoff: handoffCopy, finisherPid });
};

// `raf session renew-finish <old> <new>`: the finisher `renew` starts detached. Not for people; it answers the one JSON object like every command.
export const finishRenewalCommand = async (runtime: RuntimePorts, args: readonly string[]): Promise<ApiResult<JsonValue>> => {
	const [old, successor] = args;
	if (args.length !== 2 || old === undefined || successor === undefined || !RELAY_SESSION_ID.test(old) || !SESSION_ID.test(successor)) return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).session.usageRenewFinish());
	return finishRenewal(runtime, old, successor);
};
