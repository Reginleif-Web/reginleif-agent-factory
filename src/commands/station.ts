import type { ApiResult, JsonValue } from "../output.js";
import type { RuntimePorts } from "../ports.js";

import { isLanguage, messagesFor } from "../messages.js";
import { apiFail, apiOk, ERROR_CODE_USAGE, STATION_CONFIG, STATION_UNSUPPORTED } from "../output.js";
import { CHANNEL_ID, channelFlag, managedSettingsPath, readApprovedChannels } from "../channel-approval.js";
import { readBootIdentity } from "../station-boot.js";
import { allowChannel } from "../station-channel.js";
import { setupAutologon } from "../station-autologon.js";
import { readStationConfig, readStationState } from "../station-config.js";
import { LOCK_STATE_FILE, lockAtBoot } from "../station-lock.js";
import { dockerStartsAtLogon, factoryEnabled } from "../station-docker.js";
import { readSignInSettings } from "../station-registry.js";
import { RESTORE_STATE_FILE, restoreSessions } from "../station-restore.js";
import { installStationTasks, removeStationTasks, stationTasksStatus } from "../station-tasks.js";

// `raf station ...` and `raf session restore`: the commands of the unattended station (docs/superpowers/specs/station-autostart-design.md).

export const STATION_SUBCOMMANDS = ["lock-at-boot", "install", "uninstall", "status", "setup-autologon", "allow-channel", "checklist"] as const;
export type StationSubcommand = (typeof STATION_SUBCOMMANDS)[number];

export const isStationSubcommand = (value: string | undefined): value is StationSubcommand => STATION_SUBCOMMANDS.some((name) => name === value);

// The arguments each subcommand takes after its name; the parser rejects anything else.
export const stationArgumentsValid = (subcommand: StationSubcommand, args: readonly string[]): boolean => {
	if (subcommand === "setup-autologon" || subcommand === "allow-channel") return args.length === 0 || (args.length === 1 && args[0] === "--undo");
	if (subcommand === "checklist") return args.length === 0 || (args.length === 1 && isLanguage(args[0]));
	return args.length === 0;
};

const requireWindows = (runtime: RuntimePorts): ApiResult<never> | null =>
	runtime.platform === "windows" ? null : apiFail(STATION_UNSUPPORTED, messagesFor(runtime.language).station.unsupportedPlatform());

const statusOf = async (runtime: RuntimePorts): Promise<ApiResult<JsonValue>> => {
	const unsupported = requireWindows(runtime);
	if (unsupported !== null) return unsupported;
	const config = await readStationConfig(runtime);
	if (!config.ok) return apiFail(STATION_CONFIG, config.error);
	const [settings, boot, tasks, lock, restore] = await Promise.all([
		readSignInSettings(runtime),
		readBootIdentity(runtime),
		stationTasksStatus(runtime),
		readStationState(runtime, LOCK_STATE_FILE),
		readStationState(runtime, RESTORE_STATE_FILE),
	]);
	// Docker Desktop must start at logon for the factory (station-docker.ts); a warning only when the factory feature is on.
	const dockerStartup = await dockerStartsAtLogon(runtime);
	const warnings = dockerStartup.state !== "on" && await factoryEnabled(runtime) ? [messagesFor(runtime.language).station.dockerAutostartOff(dockerStartup.reason)] : [];
	const approved = await readApprovedChannels(runtime);
	return apiOk({
		channel: { approved: approved.includes(CHANNEL_ID), plugin: CHANNEL_ID, managedSettings: managedSettingsPath(runtime), flag: channelFlag(approved, CHANNEL_ID) },
		docker: { autoStart: dockerStartup.state, reason: dockerStartup.reason },
		warnings,
		autologon: { enabled: settings.autologon.enabled, user: settings.autologon.user },
		helloOnlySignIn: settings.passwordless,
		tasks,
		boot: boot === null ? null : { id: boot.id, at: new Date(boot.atMs).toISOString() },
		lastLock: lock === null ? null : { decidedAt: lock.decidedAt ?? null, locked: lock.locked ?? null, reason: lock.reason ?? null } as JsonValue,
		lastRestore: restore === null ? null : { startedAt: restore.startedAt ?? null, finishedAt: restore.finishedAt ?? null, restored: restore.restored ?? null, woken: restore.woken ?? null } as JsonValue,
		settings: { ...config.value },
	});
};

export const runStationCommand = async (runtime: RuntimePorts, subcommand: StationSubcommand, args: readonly string[]): Promise<ApiResult<JsonValue>> => {
	if (subcommand === "checklist") {
		const language = args[0] !== undefined && isLanguage(args[0]) ? args[0] : runtime.language;
		return apiOk({ language, steps: messagesFor(language).station.ownerChecklist() });
	}
	const unsupported = requireWindows(runtime);
	if (unsupported !== null) return unsupported;
	if (subcommand === "lock-at-boot") return lockAtBoot(runtime);
	if (subcommand === "install") return installStationTasks(runtime);
	if (subcommand === "uninstall") return removeStationTasks(runtime);
	if (subcommand === "status") return statusOf(runtime);
	if (subcommand === "allow-channel") return allowChannel(runtime, args[0] === "--undo");
	return setupAutologon(runtime, args[0] === "--undo");
};

// `raf session restore [--dry-run] [--force]`.
export const restoreCommand = async (runtime: RuntimePorts, args: readonly string[], _progress: unknown): Promise<ApiResult<JsonValue>> => {
	const flags = new Set(args);
	if (flags.size !== args.length || args.some((flag) => flag !== "--dry-run" && flag !== "--force")) return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).station.usageRestore());
	return restoreSessions(runtime, { dryRun: flags.has("--dry-run"), force: flags.has("--force") });
};
