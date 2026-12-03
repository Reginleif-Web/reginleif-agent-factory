import type { ApiResult, JsonValue } from "../output.js";
import type { RuntimePorts } from "../ports.js";
import type { StationHost } from "../station-config.js";

import { realStationHost } from "./real-runtime.js";
import { isLanguage, messagesFor } from "../messages.js";
import { apiFail, apiOk, ERROR_CODE_USAGE, STATION_CONFIG, STATION_UNSUPPORTED } from "../output.js";
import { setupAutologon } from "../station-autologon.js";
import { readStationConfig, readStationState } from "../station-config.js";
import { LOCK_STATE_FILE, lockAtBoot } from "../station-lock.js";
import { readSignInSettings } from "../station-registry.js";
import { RESTORE_STATE_FILE, restoreSessions } from "../station-restore.js";
import { installStationTasks, removeStationTasks, stationTasksStatus } from "../station-tasks.js";

// `raf station ...` and `raf session restore`: the commands of the unattended station (docs/superpowers/specs/station-autostart-design.md).

export const STATION_SUBCOMMANDS = ["lock-at-boot", "install", "uninstall", "status", "setup-autologon", "checklist"] as const;
export type StationSubcommand = (typeof STATION_SUBCOMMANDS)[number];

const MS_PER_SECOND = 1000;

export const isStationSubcommand = (value: string | undefined): value is StationSubcommand => STATION_SUBCOMMANDS.some((name) => name === value);

// The arguments each subcommand takes after its name; the parser rejects anything else.
export const stationArgumentsValid = (subcommand: StationSubcommand, args: readonly string[]): boolean => {
	if (subcommand === "setup-autologon") return args.length === 0 || (args.length === 1 && args[0] === "--undo");
	if (subcommand === "checklist") return args.length === 0 || (args.length === 1 && isLanguage(args[0]));
	return args.length === 0;
};

const requireWindows = (runtime: RuntimePorts): ApiResult<never> | null =>
	runtime.platform === "windows" ? null : apiFail(STATION_UNSUPPORTED, messagesFor(runtime.language).station.unsupportedPlatform());

const statusOf = async (runtime: RuntimePorts, host: StationHost): Promise<ApiResult<JsonValue>> => {
	const unsupported = requireWindows(runtime);
	if (unsupported !== null) return unsupported;
	const config = await readStationConfig(runtime);
	if (!config.ok) return apiFail(STATION_CONFIG, config.error);
	const [settings, tasks, lock, restore] = await Promise.all([
		readSignInSettings(runtime),
		stationTasksStatus(runtime),
		readStationState(runtime, LOCK_STATE_FILE),
		readStationState(runtime, RESTORE_STATE_FILE),
	]);
	return apiOk({
		autologon: { enabled: settings.autologon.enabled, user: settings.autologon.user },
		helloOnlySignIn: settings.passwordless,
		fastStartup: settings.fastStartup,
		tasks,
		uptimeSeconds: Math.round(host.uptimeMs() / MS_PER_SECOND),
		lastLock: lock === null ? null : { decidedAt: lock.decidedAt ?? null, locked: lock.locked ?? null, reason: lock.reason ?? null } as JsonValue,
		lastRestore: restore === null ? null : { startedAt: restore.startedAt ?? null, finishedAt: restore.finishedAt ?? null, restored: restore.restored ?? null } as JsonValue,
		settings: { ...config.value },
	});
};

export const runStationCommand = async (runtime: RuntimePorts, subcommand: StationSubcommand, args: readonly string[], host: StationHost = realStationHost): Promise<ApiResult<JsonValue>> => {
	if (subcommand === "checklist") {
		const language = args[0] !== undefined && isLanguage(args[0]) ? args[0] : runtime.language;
		return apiOk({ language, steps: messagesFor(language).station.ownerChecklist() });
	}
	const unsupported = requireWindows(runtime);
	if (unsupported !== null) return unsupported;
	if (subcommand === "lock-at-boot") return lockAtBoot(runtime, host);
	if (subcommand === "install") return installStationTasks(runtime);
	if (subcommand === "uninstall") return removeStationTasks(runtime);
	if (subcommand === "status") return statusOf(runtime, host);
	return setupAutologon(runtime, args[0] === "--undo");
};

// `raf session restore [--dry-run] [--force]`.
export const restoreCommand = async (runtime: RuntimePorts, args: readonly string[], _progress: unknown, host: StationHost = realStationHost): Promise<ApiResult<JsonValue>> => {
	const flags = new Set(args);
	if (flags.size !== args.length || args.some((flag) => flag !== "--dry-run" && flag !== "--force")) return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).station.usageRestore());
	return restoreSessions(runtime, host, { dryRun: flags.has("--dry-run"), force: flags.has("--force") });
};
