import type { RuntimePorts } from "./ports.js";
import type { Result } from "./result.js";

import { atomicWrite, joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { err, errorText, ok } from "./result.js";

// The unattended station (docs/superpowers/specs/station-autostart-design.md): settings and the small state files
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
	// How long a restore waits for the Telegram hub to be running before it launches sessions anyway.
	hubWaitMinutes: number;
	// Whether the screen is locked after the boot's own autologon. Off by the owner's decision: the station is then open to whoever is
	// physically at it after a reboot. With it off `raf station install` registers no RigStationLock task and removes an existing one,
	// and `raf station lock-at-boot` exits without locking.
	lockAtBoot: boolean;
};

export const STATION_DEFAULTS: StationConfig = { restoreMax: 6, restoreMaxAgeHours: 48, restoreGapSeconds: 5, hubWaitMinutes: 5, lockAtBoot: false };
type NumericKey = Exclude<keyof StationConfig, "lockAtBoot">;
const BOUNDS: Record<NumericKey, { min: number; max: number }> = {
	restoreMax: { min: 0, max: 50 },
	restoreMaxAgeHours: { min: 1, max: 720 },
	restoreGapSeconds: { min: 0, max: 300 },
	hubWaitMinutes: { min: 0, max: 60 },
};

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
		if (key === "lockAtBoot") {
			if (typeof raw !== "boolean") return err(m.configBadBoolean(key));
			config.lockAtBoot = raw;
			continue;
		}
		if (!Object.hasOwn(BOUNDS, key)) return err(m.configUnknownKey(key));
		const name = key as NumericKey;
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
