import type { ApiResult } from "./output.js";
import type { RuntimePorts } from "./ports.js";
import type { StationHost } from "./station-config.js";

import { messagesFor } from "./messages.js";
import { apiFail, apiOk, STATION_CONFIG, STATION_LOCK, STATION_UNSUPPORTED } from "./output.js";
import { readAutologon } from "./station-registry.js";
import { bootStartMs, readStationConfig, readStationState, sameBoot, writeStationState } from "./station-config.js";

// Locks the workstation right after the boot's own autologon, and only then (docs/superpowers/specs/station-autostart-design.md, "The lock at boot").

export type LockReason = "boot-logon" | "boot-already-handled" | "autologon-off" | "other-user" | "late-logon";
export type LockDecision = { lock: boolean; reason: LockReason };

export type LockInputs = {
	autologon: boolean | "unknown";
	// DefaultUserName of the Winlogon key; null when it is not set or not readable.
	autologonUser: string | null;
	currentUser: string;
	uptimeMs: number;
	windowMs: number;
	// When this boot started (wall clock, ms), and the boot the previous decision was made for (null: none recorded).
	bootStartMs: number;
	previousBootStartMs: number | null;
};

// The one rule. The first logon of a boot is the autologon (with autologon on Windows shows no sign-in screen, so nobody can sign in
// before it), and the marker of the boot makes every later logon of the same boot, a manual sign-in included, a non-event; uptime is
// the second line for a first logon that comes long after the boot (autologon failed and someone signed in later). Unknown autologon
// state locks: a lock the owner did not need costs one PIN, a missing lock leaves an unattended desktop open.
export const decideLock = (input: LockInputs): LockDecision => {
	if (input.previousBootStartMs !== null && sameBoot(input.previousBootStartMs, input.bootStartMs)) return { lock: false, reason: "boot-already-handled" };
	if (input.autologon === false) return { lock: false, reason: "autologon-off" };
	if (input.autologonUser !== null && input.autologonUser.toLowerCase() !== input.currentUser.toLowerCase()) return { lock: false, reason: "other-user" };
	if (!(input.uptimeMs < input.windowMs)) return { lock: false, reason: "late-logon" };
	return { lock: true, reason: "boot-logon" };
};

const LOCK_PROGRAM = "rundll32.exe";
const LOCK_ARGUMENTS = ["user32.dll,LockWorkStation"];
const LOCK_TIMEOUT_MS = 10_000;
export const LOCK_STATE_FILE = "lock-state.json";

export type LockOutcome = { locked: boolean; reason: LockReason; uptimeSeconds: number };

export const lockAtBoot = async (runtime: RuntimePorts, host: StationHost): Promise<ApiResult<LockOutcome>> => {
	const m = messagesFor(runtime.language).station;
	if (runtime.platform !== "windows") return apiFail(STATION_UNSUPPORTED, m.unsupportedPlatform());
	const config = await readStationConfig(runtime);
	if (!config.ok) return apiFail(STATION_CONFIG, config.error);
	const [autologon, previous] = await Promise.all([readAutologon(runtime), readStationState(runtime, LOCK_STATE_FILE)]);
	const uptimeMs = host.uptimeMs();
	const boot = bootStartMs(runtime, host);
	const previousBoot = previous !== null && typeof previous.bootStartMs === "number" && Number.isFinite(previous.bootStartMs) ? previous.bootStartMs : null;
	const decision = decideLock({
		autologon: autologon.enabled,
		autologonUser: autologon.user,
		currentUser: runtime.environment.get("USERNAME") ?? "",
		uptimeMs,
		windowMs: config.value.lockBootWindowMinutes * 60_000,
		bootStartMs: boot,
		previousBootStartMs: previousBoot,
	});
	const outcome: LockOutcome = { locked: false, reason: decision.reason, uptimeSeconds: Math.round(uptimeMs / 1000) };
	// A repeated run of the same boot is left alone entirely: the first decision of the boot stays the record.
	if (decision.reason === "boot-already-handled") return apiOk(outcome);
	if (decision.lock) {
		// The lock first, the record after it: the desktop is visible until the lock call returns, and a failed record changes nothing.
		const run = await runtime.process.run(LOCK_PROGRAM, LOCK_ARGUMENTS, { timeoutMs: LOCK_TIMEOUT_MS });
		if (!run.ok) return apiFail(STATION_LOCK, m.lockFailed(run.error));
		if (run.value.exitCode !== 0) return apiFail(STATION_LOCK, m.lockExited(run.value.exitCode, run.value.stderr.trim()));
		outcome.locked = true;
	}
	await writeStationState(runtime, LOCK_STATE_FILE, { bootStartMs: boot, decidedAt: runtime.clock.nowText(), locked: outcome.locked, reason: decision.reason });
	return apiOk(outcome);
};
