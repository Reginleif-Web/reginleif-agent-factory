import type { ApiResult, ProgressEvent } from "../output.js";
import type { RuntimePorts } from "../ports.js";
import type { SessionRecord } from "../session-core.js";
import type { SessionEnding } from "../session-ending.js";

import { localPluginOrigin, readMarketplaceManifest } from "../apply.js";
import { readApprovedChannels } from "../channel-approval.js";
import { findOnPath } from "../executable-path.js";
import { readFeature } from "../feature.js";
import { atomicWrite, joinPath } from "../file-system.js";
import { buildLaunchCommand } from "../launch-command.js";
import { launchPath, LAUNCH_TOKEN } from "../launch-safety.js";
import { messagesFor } from "../messages.js";
import { apiFail, apiOk, ERROR_CODE_USAGE, LAUNCH_FAILED, LAUNCH_ACCOUNT_LOOKUP, LAUNCH_INVALID, LAUNCH_UNAVAILABLE, LAUNCH_TIMEOUT, SESSION_BAD_ID, SESSION_ENDING, SESSION_EXISTS, SESSION_IO, SESSION_RUNNING, SESSION_UNKNOWN } from "../output.js";
import { errorText } from "../result.js";
import { liveRecordedProcesses, lookupSession, lookupSessionForCommand, processKey, readSession, sessionLive, SESSION_POLL_MS } from "../session-core.js";
import { withSessionEnding } from "../session-ending.js";
import { findTranscriptAnywhere } from "../transcript-path.js";
import { transcriptLinesBackwards } from "../transcript-tail.js";
import { accountOf, INFO_ERROR_STATE_UNREADABLE } from "./info.js";
import { readRigState } from "./shared.js";
import { endSession, stopEndingSession } from "./session-stop.js";

// How long a launch waits to see whether its process exits at once (ms); the launch file is removed only once older than this.
const LAUNCH_EXIT_GRACE_MS = 2000;
// Most stderr bytes a failed launch returns.
const STDERR_LIMIT = 1000;
// Seconds a session run waits when the command gives no timeout of its own.
const DEFAULT_TIMEOUT_SEC = 90;
const MS_PER_SECOND = 1000;
// The registration allowance used by launch polling and by stop after a launching owner dies.
export const LAUNCH_REGISTRATION_WAIT_MS = DEFAULT_TIMEOUT_SEC * MS_PER_SECOND;
export const launchRegistrationDeadline = (startedAt: number): number => startedAt + LAUNCH_EXIT_GRACE_MS + LAUNCH_REGISTRATION_WAIT_MS;
const POSIX_PATH_SEPARATOR = ":";
const WINDOWS_PATH_SEPARATOR = ";";
// File types cmd.exe /c tries for a bare name, in its lookup order; PATH order comes first.
const WINDOWS_EXECUTABLE_SUFFIXES = [".exe", ".com", ".cmd", ".bat"] as const;
const MODES = ["manual", "auto", "acceptEdits", "plan", "dontAsk"] as const;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LaunchResult = { session: string; pid: number; mode: string | null; account: number | null; terminal?: true };
type SpawnLaunch = (command: string[]) => Promise<ApiResult<number>>;
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const validMode = (value: string): boolean => MODES.some((mode) => mode === value);
const invalid = (message: string): ApiResult<never> => apiFail(LAUNCH_INVALID, message);

// The full path of a launcher found on PATH, or null. The launch starts that path, not the bare name PATH would resolve again.
const launcherPath = async (runtime: RuntimePorts, name: string, suffixes: readonly string[] = [""]): Promise<string | null> => findOnPath(
	runtime.pathEnvironment,
	runtime.platform === "windows" ? WINDOWS_PATH_SEPARATOR : POSIX_PATH_SEPARATOR,
	(directory) => runtime.resolvePath(directory, name),
	async (path) => await runtime.fs.stat(path) !== null,
	suffixes,
);

// The one cswap lookup of a launch: the full path of the file that will run, or null. resolveLaunch does it once and
// hands the result to both the account decision and prepareLaunch, so the file checked is the file started. On Windows
// a .cmd or .bat shim counts, as cmd.exe /c runs it.
export const findCswap = async (runtime: RuntimePorts): Promise<string | null> => launcherPath(runtime, "cswap", runtime.platform === "windows" ? WINDOWS_EXECUTABLE_SUFFIXES : [""]);

// What a launch adds to a plain resume: `start: "new"` opens a fresh session under the record's id (`--session-id`), `environment` is handed to claude through the relay.
export type LaunchExtras = { start?: "resume" | "new"; environment?: Readonly<Record<string, string>> };

export const prepareLaunch = async (runtime: RuntimePorts, session: SessionRecord, account: string, mode: string | null, cswapFound: string | null, prompt: string | null = null, extras: LaunchExtras = {}): Promise<ApiResult<string[]>> => {
	const m = messagesFor(runtime.language).session;
	if (!SESSION_ID.test(session.id)) return invalid(m.launchSessionId());
	if (account !== "" && !LAUNCH_TOKEN.test(account)) return invalid(m.launchAccount());
	if (mode !== null && !validMode(mode)) return invalid(m.launchMode());
	if (session.cwd === null) return invalid(m.launchDirectory());
	const cwd = launchPath(runtime.platform, session.cwd);
	if (!cwd.ok) return invalid(m.launchDirectory());
	try { await runtime.fs.listDirectory(session.cwd); } catch { return invalid(m.launchDirectoryMissing()); }
	const state = await readRigState(runtime);
	if (!state.ok) return apiFail(INFO_ERROR_STATE_UNREADABLE, state.error);
	const plugins: string[] = [];
	if (state.value.features.telegram === true) {
		const feature = await readFeature(runtime.fs, joinPath(state.value.paths.repo, "features", "telegram"), messagesFor(runtime.language));
		if (!feature.ok) return invalid(feature.error);
		for (const plugin of feature.value.plugins) {
			const origin = localPluginOrigin(plugin, state.value.paths.hub, state.value.paths.repo);
			let id = plugin;
			if (origin !== null) {
				const marketplace = await readMarketplaceManifest(runtime.fs, origin.path, origin.label, messagesFor(runtime.language));
				if (!marketplace.ok) return invalid(marketplace.error);
				if (origin.mustBeListed && !marketplace.value.plugins.includes(origin.name)) return invalid(m.pluginMissingFromMarketplace(origin.name, marketplace.value.name));
				id = `${origin.name}@${marketplace.value.name}`;
			}
			if (!LAUNCH_TOKEN.test(id)) return invalid(m.launchPlugin());
			plugins.push(id);
		}
	}
	if (cswapFound === null && account !== "") return invalid(m.launchNoCswap());
	// The path goes onto the launch line like the directory does, so the same platform rules apply to it.
	const cswapOnLine = cswapFound === null ? null : launchPath(runtime.platform, cswapFound);
	if (cswapOnLine !== null && !cswapOnLine.ok) return apiFail(LAUNCH_UNAVAILABLE, m.launchCswapPath());
	const cswap = cswapOnLine === null ? null : cswapOnLine.value;
	const display = Boolean(runtime.environment.get("DISPLAY") || runtime.environment.get("WAYLAND_DISPLAY"));
	const terminal = runtime.platform === "linux" && display ? await launcherPath(runtime, "x-terminal-emulator") : null;
	const tmux = runtime.platform === "linux" && terminal === null ? await launcherPath(runtime, "tmux") : null;
	const relayScript = runtime.resolvePath(state.value.paths.hub, "terminal", "main.mjs");
	const relayInstalled = state.value.features.telegram === true && await runtime.fs.stat(relayScript) !== null
		&& await runtime.fs.stat(runtime.resolvePath(state.value.paths.hub, "terminal", "node_modules", "node-pty", "package.json")) !== null;
	const node = relayInstalled ? await launcherPath(runtime, "node", runtime.platform === "windows" ? [".exe"] : [""]) : null;
	if (relayInstalled && node === null) return apiFail(LAUNCH_UNAVAILABLE, m.terminalNodeMissing());
	const relay = node === null ? undefined : { node, script: relayScript, home: runtime.home, transcript: session.transcriptPath,
		claude: await launcherPath(runtime, "claude", runtime.platform === "windows" ? WINDOWS_EXECUTABLE_SUFFIXES : [""]) ?? "claude" };
	const approvedChannels = plugins.length === 0 ? [] : await readApprovedChannels(runtime);
	const command = buildLaunchCommand({ platform: runtime.platform, cwd: relay ? session.cwd : cwd.value, session: session.id, account, mode, plugins, approvedChannels, cswap: relay ? cswapFound : cswap, terminal, tmux, relay, prompt, start: extras.start, environment: extras.environment });
	return command === null ? apiFail(LAUNCH_UNAVAILABLE, m.launchUnavailable()) : apiOk(command);
};

export const transcriptMode = async (runtime: RuntimePorts, path: string | null): Promise<string | null> => {
	if (path === null) return null;
	for await (const line of transcriptLinesBackwards(runtime, path)) {
		let value: unknown;
		try { value = JSON.parse(line); } catch { continue; }
		if (object(value) && value.type === "permission-mode" && typeof value.permissionMode === "string") return value.permissionMode === "default" ? "manual" : value.permissionMode;
	}
	return null;
};

export const spawnLaunch = async (runtime: RuntimePorts, command: string[], ending?: SessionEnding): Promise<ApiResult<number>> => {
	const directory = joinPath(runtime.dataRoot, "launch-stderr");
	const now = runtime.clock.now().getTime();
	const path = joinPath(directory, `${now}-${runtime.ids.next()}.log`);
	try {
		await runtime.fs.ensureDirectory(directory);
		for (const entry of await runtime.fs.listDirectory(directory)) {
			const match = /^(\d+)-[\w-]+\.log$/.exec(entry.name);
			// A concurrent launch needs its stderr until its grace period has elapsed.
			if (!entry.directory && match && now - Number(match[1]) >= LAUNCH_EXIT_GRACE_MS) await runtime.fs.remove(joinPath(directory, entry.name)).catch(() => undefined);
		}
	} catch (error) { return apiFail(LAUNCH_FAILED, messagesFor(runtime.language).session.io(errorText(error))); }
	const deadline = () => launchRegistrationDeadline(runtime.clock.now().getTime());
	// The launched session is the one window the user asked for (a terminal with the session in it): the only detached start left visible.
	const start = (registrationDeadline: number) => ({ registrationDeadline, process: runtime.process.spawnDetached(command, LAUNCH_EXIT_GRACE_MS, STDERR_LIMIT, path, { windowsHide: false }) });
	const started = ending === undefined ? apiOk(start(deadline())) : await ending.startLaunch(start, deadline);
	if (!started.ok) {
		await runtime.fs.remove(path).catch(() => undefined);
		return started;
	}
	const result = await started.value.process;
	// On Windows the child may still hold the file; the next launch retries it.
	await runtime.fs.remove(path).catch(() => undefined);
	if (!result.ok) return apiFail(LAUNCH_FAILED, result.error);
	return !result.value.exited || result.value.exitCode === 0 ? apiOk(started.value.registrationDeadline) : apiFail(LAUNCH_FAILED, messagesFor(runtime.language).session.launchExited(result.value.exitCode, result.value.stderr));
};

type ResolvedLaunch = { command: string[]; account: string };

// The whole launch, account included, resolved into a Result before any destructive step. A failed account lookup
// matters only where cswap could use the account; without cswap the session starts as before 0.7.0, without one.
export const resolveLaunch = async (runtime: RuntimePorts, session: SessionRecord, mode: string | null, accountOverride: string | null, prompt: string | null = null, extras: LaunchExtras = {}): Promise<ApiResult<ResolvedLaunch>> => {
	const m = messagesFor(runtime.language);
	const cswap = await findCswap(runtime);
	let accountText = accountOverride ?? "";
	if (accountOverride === null) {
		const state = await readRigState(runtime);
		if (!state.ok) return apiFail(INFO_ERROR_STATE_UNREADABLE, state.error);
		let record: unknown;
		try { record = JSON.parse(await runtime.fs.readText(joinPath(runtime.dataRoot, "sessions", `${session.id}.json`))); } catch { record = null; }
		const account = await accountOf(runtime, state.value, object(record) && typeof record.config_dir === "string" ? record.config_dir : "");
		if (account.ok) accountText = account.value === null ? "" : String(account.value);
		else if (cswap !== null) return apiFail(LAUNCH_ACCOUNT_LOOKUP, m.session.launchAccountLookup(account.error));
	}
	if (accountText !== "" && !/^\d+$/.test(accountText)) return invalid(m.session.accountNumber());
	const command = await prepareLaunch(runtime, session, accountText, mode, cswap, prompt, extras);
	return command.ok ? apiOk({ command: command.value, account: accountText }) : command;
};

// `prompt` is the first message the resumed session is given (the restore's wake-up of an interrupted session); null opens it and waits.
export const runSession = async (runtime: RuntimePorts, session: SessionRecord, mode: string | null, accountOverride: string | null, spawnCommand: SpawnLaunch = (command) => spawnLaunch(runtime, command), prompt: string | null = null, extras: LaunchExtras = {}): Promise<ApiResult<LaunchResult>> => {
	const live = await sessionLive(runtime, session);
	if (!live.ok) return live;
	if (live.value) return apiFail(SESSION_RUNNING, messagesFor(runtime.language).session.alreadyRunning());
	const launch = await resolveLaunch(runtime, session, mode, accountOverride, prompt, extras);
	if (!launch.ok) return launch;
	const accountText = launch.value.account;
	const remoteTerminal = launch.value.command[1]?.replaceAll("\\", "/").endsWith("/terminal/main.mjs") === true;
	const relayRecord = joinPath(runtime.dataRoot, "terminals", `${session.id}.json`);
	const relayGeneration = async (): Promise<{ generation: string; childPid: number } | null> => {
		try {
			const value: unknown = JSON.parse(await runtime.fs.readText(relayRecord));
			return object(value) && value.session === session.id && typeof value.generation === "string" && typeof value.childPid === "number" && Number.isSafeInteger(value.childPid) && value.childPid > 0
				? { generation: value.generation, childPid: value.childPid } : null;
		} catch { return null; }
	};
	const previousGeneration = remoteTerminal ? (await relayGeneration())?.generation : undefined;
	const spawned = await spawnCommand(launch.value.command);
	if (!spawned.ok) return spawned;
	const deadline = spawned.value;
	for (;;) {
		if (remoteTerminal) {
			const current = await relayGeneration();
			if (current && current.generation !== previousGeneration) return apiOk({ session: session.id, pid: current.childPid, mode, account: accountText === "" ? null : Number(accountText), terminal: true });
		}
		const current = await lookupSession(runtime, session.id);
		if (!current.ok) return current;
		// The launched process is one the record did not name before the launch.
		const earlier = new Set(session.processes.map(processKey));
		const started = current.value.processes.filter((process) => !earlier.has(processKey(process)));
		if (started.length > 0) {
			const currentLive = await liveRecordedProcesses(runtime, { ...current.value, processes: started });
			if (!currentLive.ok) return currentLive;
			const [first] = currentLive.value;
			if (first !== undefined) return apiOk({ session: session.id, pid: first.pid, mode, account: accountText === "" ? null : Number(accountText) });
		}
		const remaining = deadline - runtime.clock.now().getTime();
		if (remaining <= 0) return apiFail(LAUNCH_TIMEOUT, messagesFor(runtime.language).session.launchTimeout());
		await runtime.clock.sleep(Math.min(SESSION_POLL_MS, remaining));
	}
};

export const runCommand = async (runtime: RuntimePorts, args: readonly string[]): Promise<ApiResult<LaunchResult>> => {
	const [id, ...flags] = args;
	if (!id) return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).session.usageRun());
	let mode: string | null = null;
	let account: string | null = null;
	for (let index = 0; index < flags.length; index += 2) {
		const flag = flags[index];
		const value = flags[index + 1];
		if (!value || (flag === "--mode" && mode !== null) || (flag === "--account" && account !== null) || (flag !== "--mode" && flag !== "--account")) return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).session.invalidRunArguments());
		if (flag === "--mode") mode = value; else account = value;
	}
	const session = await lookupSessionForCommand(runtime, id, false);
	if (!session.ok) return session;
	return runSession(runtime, session.value, mode ?? await transcriptMode(runtime, session.value.transcriptPath), account);
};

const ABSOLUTE_WINDOWS = /^(?:[A-Za-z]:[\\/]|\\\\)/u;

// `raf session start <id> --cwd <absolute directory> [--account <n>] [--mode <mode>]` (docs/superpowers/specs/rig-sessions-design.md): opens a NEW session
// under the given id, for an id that has no transcript yet (the hub's topic made under another engine). The launch is `run`'s, with `--session-id` in place of `--resume`.
export const startCommand = async (runtime: RuntimePorts, args: readonly string[], _progress: (event: ProgressEvent) => void = () => undefined): Promise<ApiResult<LaunchResult>> => {
	const m = messagesFor(runtime.language).session;
	const [id, ...flags] = args;
	if (!id) return apiFail(ERROR_CODE_USAGE, m.usageStart());
	const given: Record<"--cwd" | "--account" | "--mode", string | undefined> = { "--cwd": undefined, "--account": undefined, "--mode": undefined };
	for (let index = 0; index < flags.length; index += 2) {
		const flag = flags[index];
		const value = flags[index + 1];
		if (!value || !(flag === "--cwd" || flag === "--account" || flag === "--mode") || given[flag] !== undefined) return apiFail(ERROR_CODE_USAGE, m.usageStart());
		given[flag] = value;
	}
	const cwd = given["--cwd"];
	if (cwd === undefined) return apiFail(ERROR_CODE_USAGE, m.usageStart());
	if (!SESSION_ID.test(id)) return apiFail(SESSION_BAD_ID, m.badId(id));
	// Nothing is written before the directory is one the launch can use.
	if (!(runtime.platform === "windows" ? ABSOLUTE_WINDOWS : /^\//u).test(cwd) || !launchPath(runtime.platform, cwd).ok) return invalid(m.launchDirectory());
	try { await runtime.fs.listDirectory(cwd); } catch { return invalid(m.launchDirectoryMissing()); }
	const recordPath = joinPath(runtime.dataRoot, "sessions", `${id}.json`);
	// The ending marker keeps a concurrent start, stop or record cleanup off this id until the launch has registered or failed.
	return withSessionEnding<LaunchResult>(runtime, id, async (ending) => {
		const existing = await readSession(runtime, id);
		if (!existing.ok && existing.error.code !== SESSION_UNKNOWN) return existing;
		const now = runtime.clock.nowText();
		const record: SessionRecord = { id, cwd, transcriptPath: null, startedAt: now, processes: [] };
		const live = await sessionLive(runtime, existing.ok ? existing.value : record);
		if (!live.ok) return live;
		if (live.value) return apiFail(SESSION_RUNNING, m.alreadyRunning());
		// A record with a transcript, or a transcript of that id under any config dir, is a conversation a new session would collide with.
		// A record without either is what a launch that never registered leaves behind: it is started again.
		const recordedTranscript = existing.ok && existing.value.transcriptPath !== null && await runtime.fs.stat(existing.value.transcriptPath) !== null;
		const found = recordedTranscript ? apiOk(existing.ok ? existing.value.transcriptPath : null) : await findTranscriptAnywhere(runtime, id);
		if (!found.ok) return found;
		if (found.value !== null) return apiFail(SESSION_EXISTS, m.exists(id));
		// Config dir "": the session's SessionStart hook records the real one (Rig has no account-to-directory rule; `run` reads the account from the recorded directory).
		const written = await atomicWrite(runtime.fs, recordPath, `${JSON.stringify({ session_id: id, cwd, transcript_path: null, config_dir: "", pid_error: null, started_at: now })}\n`, messagesFor(runtime.language));
		if (!written.ok) return apiFail(SESSION_IO, m.io(written.error));
		const result = await runSession(runtime, record, given["--mode"] ?? null, given["--account"] ?? null, (command) => spawnLaunch(runtime, command, ending), null, { start: "new" });
		const interrupted = await ending.takenOver();
		if (!interrupted.ok) return interrupted;
		if (interrupted.value) {
			// A stop took over while the launch ran: what registered is ended, as `mode` does.
			const current = await lookupSession(runtime, id);
			if (!current.ok) return current;
			const ended = await endSession(runtime, current.value);
			if (!ended.ok) return ended;
			return apiFail(SESSION_ENDING, m.ending());
		}
		if (!result.ok) await runtime.fs.remove(recordPath).catch(() => undefined);
		return result;
	}, undefined, (result, takenOver) => takenOver ? apiFail(SESSION_ENDING, m.ending()) : result);
};

export const modeCommand = async (runtime: RuntimePorts, args: readonly string[], progress: (event: ProgressEvent) => void): Promise<ApiResult<{ session: string; mode: string; changed: false } | { session: string; mode: string; pid: number; terminal?: true }>> => {
	if (args.length !== 2) return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).session.usageMode());
	const [id, mode] = args;
	if (!validMode(mode)) return invalid(messagesFor(runtime.language).session.launchMode());
	const session = await lookupSessionForCommand(runtime, id, false);
	if (!session.ok) return session;
	return withSessionEnding<{ session: string; mode: string; changed: false } | { session: string; mode: string; pid: number; terminal?: true }>(runtime, id, async (ending) => {
		if (await transcriptMode(runtime, session.value.transcriptPath) === mode) return apiOk({ session: id, mode, changed: false });
		const launch = await resolveLaunch(runtime, session.value, mode, null);
		if (!launch.ok) return launch;
		const stopped = await stopEndingSession(runtime, session.value, progress, ending);
		if (!stopped.ok) return stopped;
		const result = await runSession(runtime, session.value, mode, launch.value.account, (command) => spawnLaunch(runtime, command, ending));
		const interrupted = await ending.takenOver();
		if (!interrupted.ok) return interrupted;
		if (interrupted.value) {
			const current = await lookupSession(runtime, id);
			if (!current.ok) return current;
			const ended = await endSession(runtime, current.value);
			if (!ended.ok) return ended;
			return apiFail(SESSION_ENDING, messagesFor(runtime.language).session.ending());
		}
		return result.ok ? apiOk({ session: id, mode, pid: result.value.pid, ...(result.value.terminal ? { terminal: true as const } : {}) }) : result;
	}, undefined, (result, takenOver) => takenOver ? apiFail(SESSION_ENDING, messagesFor(runtime.language).session.ending()) : result);
};
