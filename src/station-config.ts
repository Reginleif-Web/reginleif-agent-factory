import type { RuntimePorts } from "./ports.js";
import type { Result } from "./result.js";

import { atomicWrite, joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { err, errorText, ok } from "./result.js";

// The unattended station (docs/superpowers/specs/station-autostart-design.md): settings, the boot identity and the small state files
// that the logon tasks keep under `<data root>/station/`.

// The owner's settings, `<data root>/station/config.json`. Every key is optional; a missing key takes its default below. None of the
// defaults is a measurement: each is a judgment for one home PC with a handful of Claude sessions, so each is a setting.
export type StationConfig = {
	// Most sessions one boot restores (0 turns the restore off). A cap on the storm, not on the work: the most recent come first.
	restoreMax: number;
	// A session counts as open at shutdown only if its last activity (transcript write or process start) is this recent.
	restoreMaxAgeHours: number;
	// Pause between two launches. runSession already waits for each session to register (up to 90 s); this only spreads the load.
	restoreGapSeconds: number;
	// The lock at boot is for the first logon of a boot that comes within this time of the boot. Windows can spend many minutes on boot-time
	// servicing after an update before the autologon happens, so the bound is generous: it only keeps a sign-in long after the boot unlocked.
	lockBootWindowMinutes: number;
	// How long a restore waits for the Telegram hub to be running before it launches sessions anyway.
	hubWaitMinutes: number;
};

export const STATION_DEFAULTS: StationConfig = { restoreMax: 6, restoreMaxAgeHours: 48, restoreGapSeconds: 5, lockBootWindowMinutes: 60, hubWaitMinutes: 5 };
const BOUNDS: Record<keyof StationConfig, { min: number; max: number }> = {
	restoreMax: { min: 0, max: 50 },
	restoreMaxAgeHours: { min: 1, max: 720 },
	restoreGapSeconds: { min: 0, max: 300 },
	lockBootWindowMinutes: { min: 1, max: 1440 },
	hubWaitMinutes: { min: 0, max: 60 },
};

// Two runs of one boot compute the boot's start from the clock and the uptime and differ by the clock's drift and its NTP steps;
// a different boot starts at least a whole boot (shutdown and start, well over 15 s) later. 15 s is a judgment, not a measurement: the
// two errors are not equal, so it is small. Too wide merges two boots in a row (a second logon would escape the lock); a clock step
// beyond it only means a later logon inside the lock window is judged once more (it can lock a manual sign-in once).
export const BOOT_TOLERANCE_MS = 15_000;
export const sameBoot = (first: number, second: number): boolean => Math.abs(first - second) < BOOT_TOLERANCE_MS;

// What the code needs from the machine besides the runtime ports: how long the system has been up.
export type StationHost = { uptimeMs(): number };
export const bootStartMs = (runtime: RuntimePorts, host: StationHost): number => runtime.clock.now().getTime() - host.uptimeMs();

export const stationRoot = (runtime: RuntimePorts): string => joinPath(runtime.dataRoot, "station");
export const stationFile = (runtime: RuntimePorts, name: string): string => joinPath(stationRoot(runtime), name);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const missing = (error: unknown): boolean => isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");

export const readStationConfig = async (runtime: RuntimePorts): Promise<Result<StationConfig>> => {
	const m = messagesFor(runtime.language).station;
	let value: unknown;
	try { value = JSON.parse(await runtime.fs.readText(stationFile(runtime, "config.json"))); }
	catch (error) {
		if (missing(error)) return ok({ ...STATION_DEFAULTS });
		return err(m.configInvalid(errorText(error)));
	}
	if (!isRecord(value)) return err(m.configNotObject());
	const config: StationConfig = { ...STATION_DEFAULTS };
	for (const [key, raw] of Object.entries(value)) {
		if (!Object.hasOwn(BOUNDS, key)) return err(m.configUnknownKey(key));
		const name = key as keyof StationConfig;
		const bounds = BOUNDS[name];
		if (typeof raw !== "number" || !Number.isInteger(raw) || raw < bounds.min || raw > bounds.max) return err(m.configBadValue(key, bounds.min, bounds.max));
		config[name] = raw;
	}
	return ok(config);
};

// A small state file of the station (JSON, one object). A missing or damaged file reads as null: every user of these files is
// advisory (the lock and the restore decide again when it is absent), so a damaged file must not stop a boot.
export const readStationState = async (runtime: RuntimePorts, name: string): Promise<Record<string, unknown> | null> => {
	try {
		const value: unknown = JSON.parse(await runtime.fs.readText(stationFile(runtime, name)));
		return isRecord(value) ? value : null;
	} catch { return null; }
};

export const writeStationState = async (runtime: RuntimePorts, name: string, value: Record<string, unknown>): Promise<Result<void>> =>
	atomicWrite(runtime.fs, stationFile(runtime, name), `${JSON.stringify(value, null, 2)}\n`, messagesFor(runtime.language));
