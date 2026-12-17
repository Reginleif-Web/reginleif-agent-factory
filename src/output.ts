// The output contract of the rig CLI: rig is an API. A command prints one JSON object on stdout and nothing else.
// Success: the command's typed result, exit code 0. Failure: `{"error": {"code", "message"}}`, exit code nonzero.
// The `code` is stable and machine-readable; the `message` is a text in rig's language (the only rig-language text a
// client may see besides the agent rules rig generates). Display (ages, durations, wording) belongs to the client.

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type ApiError = { code: string; message: string };
export type ApiResult<T> = { ok: true; value: T } | { ok: false; error: ApiError };

export const apiOk = <T>(value: T): ApiResult<T> => ({ ok: true, value });
export const apiFail = (code: string, message: string): ApiResult<never> => ({ ok: false, error: { code, message } });

// Codes the CLI layer itself produces; a command adds its own codes next to its handler.
export const ERROR_CODE_USAGE = "usage";
export const ERROR_CODE_RUNTIME = "runtime-unavailable";
export const ERROR_CODE_INTERNAL = "internal-error";
// A command that has not moved to typed results yet reports a plain failure under this code.
export const ERROR_CODE_FAILED = "command-failed";
export const SESSION_BAD_ID = "session-bad-id";
export const SESSION_UNKNOWN = "session-unknown";
export const SESSION_INVALID = "session-invalid";
export const SESSION_IO = "session-io";
export const SESSION_ENDED = "session-ended";
export const SESSION_NO_MODULE = "session-no-module";
export const SESSION_TIMEOUT = "session-timeout";
export const SESSION_CLAIM_LOST = "session-claim-lost";
export const SESSION_MODULE_ERROR = "session-module-error";
export const SESSION_BAD_RESPONSE = "session-bad-response";
export const SESSION_STOP_TIMEOUT = "session-stop-timeout";
export const SESSION_ENDING = "session-ending";
export const SESSION_CLEANUP_NOT_COMPACTED = "session-cleanup-not-compacted";
export const LAUNCH_INVALID = "launch-invalid";
export const LAUNCH_ACCOUNT_LOOKUP = "launch-account-lookup";
export const LAUNCH_FAILED = "launch-failed";
export const LAUNCH_TIMEOUT = "launch-timeout";
export const SESSION_RUNNING = "session-running";
// `raf session start` found a transcript or a transcript-bearing record for the id: a new session under it would collide with that conversation.
export const SESSION_EXISTS = "session-exists";
export const EXEC_BAD_ID = "exec-bad-id";
export const EXEC_UNKNOWN = "exec-unknown";
export const EXEC_INVALID = "exec-invalid";
export const EXEC_IO = "exec-io";
export const EXEC_UNAVAILABLE = "exec-unavailable";
export const EXEC_LAUNCH = "exec-launch";
export const FACTORY_NOT_INSTALLED = "factory-not-installed";
export const FACTORY_NO_PREVIOUS = "factory-no-previous";
export const FACTORY_UNPINNED = "factory-unpinned";
export const FACTORY_CORRUPT = "factory-corrupt";
export const FACTORY_INSTALL = "factory-install";
export const FACTORY_GIT = "factory-git";
export const FACTORY_NODE = "factory-node";
export const FACTORY_LAUNCH = "factory-launch";
export const FACTORY_STOP = "factory-stop";
export const FACTORY_AUTOSTART = "factory-autostart";
export const FACTORY_IO = "factory-io";
// `raf factory install --server` was given a secrets folder or a setting the server file refuses.
export const FACTORY_SERVER = "factory-server";
// The first owner and this machine's worker could not be set up (`install --server`), a join code was refused or the machine is not ready to
// join (`install --join`), or `machine add` was refused.
export const FACTORY_PROVISION = "factory-provision";
export const FACTORY_JOIN = "factory-join";
export const FACTORY_MACHINE = "factory-machine";
// `owner token` was refused or failed (not the server, no owner, the database not reachable).
export const FACTORY_OWNER = "factory-owner";
// The unattended station (`raf station ...`, `raf session restore`): not on Windows, a settings file that is refused, the logon tasks,
// the lock, and the one-time sign-in setup.
export const STATION_UNSUPPORTED = "station-unsupported";
export const STATION_CONFIG = "station-config";
export const STATION_BOOT = "station-boot";
export const STATION_TASKS = "station-tasks";
export const STATION_LOCK = "station-lock";
export const STATION_SETUP = "station-setup";
// `rig factory stop --kill-agents` is about to kill these agent processes; data: {agents: [{pid}]}.
export const PROGRESS_CODE_FACTORY_KILLING = "factory-killing";
export const PROGRESS_CODE_SESSION_WAITING = "session-waiting";
// An ending operation is starting its compaction step; no data.
export const PROGRESS_CODE_SESSION_COMPACTING = "session-compacting";
// An ending operation is starting to terminate the session's processes; no data.
export const PROGRESS_CODE_SESSION_TERMINATING = "session-terminating";
export const PROGRESS_CODE_SESSION_RUNNING = "session-running";
export const LAUNCH_UNAVAILABLE = "launch-unavailable";

export const SUCCESS_EXIT_CODE = 0;
export const FAILURE_EXIT_CODE = 1;

export const renderSuccess = (value: JsonValue): string => JSON.stringify(value);
export const renderFailure = (error: ApiError): string => JSON.stringify({ error });

// A progress event of a long-running command. It goes to stderr as one JSON object per line, `{"progress": {...}}`,
// never to stdout, so stdout stays the one final JSON object. A client may read stderr or ignore it.
export type ProgressEvent = { code: string; data?: JsonValue };
export const renderProgress = (event: ProgressEvent): string => JSON.stringify({ progress: event });

// The command waits for the rig lock; probe failures carry the owner PID, error, and localized message.
export const PROGRESS_CODE_LOCK_WAITING = "lock-waiting";

// A secret was given as a command-line argument, so it is in the shell history and the process list; data: {flag, message}. The value is never in it.
export const PROGRESS_CODE_SECRET_IN_ARGUMENTS = "secret-in-arguments";

// `rig update` relays one text line of its child step (`update-step apply|check`, internal protocol); data: {step, line}.
export const PROGRESS_CODE_UPDATE_STEP_OUTPUT = "update-step-output";

// A system package the enabled feature needs is missing and the user has to install it; data: {name, command}.
export const PROGRESS_CODE_PROGRAM_INSTALL = "program-install";

// `raf install` moved the data folder from ~/.agent-rig to ~/.raf; data: {files, message}.
export const PROGRESS_CODE_DATA_MOVED = "data-moved";

// After the move `~/.agent-rig` became a link to `~/.raf` (data: {backup, carried, message}), or could not be renamed yet
// because a running program holds a file in it (data: {reason, message}); a rerun of `raf install` finishes that step.
export const PROGRESS_CODE_DATA_BRIDGED = "data-bridged";
export const PROGRESS_CODE_DATA_BRIDGE_PENDING = "data-bridge-pending";

// `rig feature telegram disable` is stopping the hub service before it exits; it carries no data.
export const PROGRESS_CODE_SERVICE_STOPPING = "service-stopping";

// A long-running plugin or marketplace mutation through the Claude CLI; data: {program, args}.
export const PROGRESS_CODE_PLUGIN_COMMAND = "plugin-command";

// The Telegram hub service is starting; it carries no data.
export const PROGRESS_CODE_SERVICE_STARTING = "service-starting";

// The Telegram hub service is restarting; it carries no data.
export const PROGRESS_CODE_SERVICE_RESTARTING = "service-restarting";

// A git fetch for one repository during rig update; data: {program, args}.
export const PROGRESS_CODE_GIT_FETCH = "git-fetch";

// The isolated update step is starting; data: {program, step}.
export const PROGRESS_CODE_UPDATE_STEP_STARTING = "update-step-starting";

// Rig is installing a managed program dependency; data: {name, command}.
export const PROGRESS_CODE_MANAGED_PROGRAM_INSTALL = "managed-program-install";

// A git merge or reset during rig update; data: {program, args}.
export const PROGRESS_CODE_GIT_COMMAND = "git-command";

// `raf map` is building or updating the code map of the repository: the files read so far, and the commits read so far.
// data: {done, total} and {done, total}.
export const PROGRESS_CODE_MAP_FILES = "map-files";
export const PROGRESS_CODE_MAP_HISTORY = "map-history";
