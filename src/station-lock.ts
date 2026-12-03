import type { ApiResult } from "./output.js";
import type { RuntimePorts } from "./ports.js";
import type { BootIdentity } from "./station-boot.js";

import { messagesFor } from "./messages.js";
import { apiFail, apiOk, STATION_LOCK, STATION_UNSUPPORTED } from "./output.js";
import { readBootIdentity } from "./station-boot.js";
import { readAutologon } from "./station-registry.js";
import { readStationConfig, readStationState, writeStationState } from "./station-config.js";

// Locks the workstation right after the boot's own autologon, and only then (docs/superpowers/specs/station-autostart-design.md, "The lock at boot").

// `lock-disabled` is not a decision of the rule: the owner's setting `lockAtBoot` is off, so the command exits before the rule runs.
export type LockReason = "boot-logon" | "boot-unknown" | "boot-already-handled" | "autologon-off" | "other-user" | "lock-disabled";
export type LockDecision = { lock: boolean; reason: LockReason };

export type LockInputs = {
	autologon: boolean | "unknown";
	// DefaultUserName of the Winlogon key; null when it is not set or not readable.
	autologonUser: string | null;
	currentUser: string;
	// The identity of this boot (src/station-boot.ts), null when it cannot be read; and the boot the previous decision was made for.
	bootId: string | null;
	previousBootId: string | null;
};

// The one rule. The first logon of a boot is the autologon (with autologon on Windows shows no sign-in screen, so nobody can sign in
// before it), and the marker of the boot makes every later logon of the same boot, a manual sign-in included, a non-event. A "boot" is
// every start of the kernel: a cold start, a restart, a start from the Fast Startup image. Unknown autologon state and unknown boot
// lock: a lock the owner did not need costs one PIN, a missing lock leaves an unattended desktop open.
export const decideLock = (input: LockInputs): LockDecision => {
	if (input.bootId !== null && input.previousBootId === input.bootId) return { lock: false, reason: "boot-already-handled" };
	if (input.autologon === false) return { lock: false, reason: "autologon-off" };
	if (input.autologonUser !== null && input.autologonUser.toLowerCase() !== input.currentUser.toLowerCase()) return { lock: false, reason: "other-user" };
	if (input.bootId === null) return { lock: true, reason: "boot-unknown" };
	return { lock: true, reason: "boot-logon" };
};

const LOCK_PROGRAM = "rundll32.exe";
const LOCK_ARGUMENTS = ["user32.dll,LockWorkStation"];
const LOCK_TIMEOUT_MS = 10_000;
export const LOCK_STATE_FILE = "lock-state.json";

// `configError`: the station settings file was refused (src/station-config.ts); the lock was decided without it, which is all it ever needed.
export type LockOutcome = { locked: boolean; reason: LockReason; bootId: string | null; configError: string | null };

// `readBoot` is the seam of the mutation check in tests/station-lock.test.ts (a boot identity taken from the uptime must fail it).
export const lockAtBoot = async (runtime: RuntimePorts, readBoot: (runtime: RuntimePorts) => Promise<BootIdentity | null> = readBootIdentity): Promise<ApiResult<LockOutcome>> => {
	const m = messagesFor(runtime.language).station;
	if (runtime.platform !== "windows") return apiFail(STATION_UNSUPPORTED, m.unsupportedPlatform());
	// Fail closed: a settings file that is refused (bad JSON, an unknown key, a value out of bounds) must not leave the desktop open. The
	// lock rule itself reads no setting (`lockAtBoot` only decides whether it runs, and a refused file does not say "off"), so it is decided as
	// usual and the refusal is reported with the outcome.
	const config = await readStationConfig(runtime);
	const configError = config.ok ? null : config.error;
	// The owner's decision: no lock at boot (the default). Nothing is read, locked or recorded. Only a setting that was read and is off
	// counts; a refused file is not "off" and keeps the fail-closed path below.
	if (config.ok && !config.value.lockAtBoot) return apiOk({ locked: false, reason: "lock-disabled", bootId: null, configError: null });
	const [autologon, previous, boot] = await Promise.all([readAutologon(runtime), readStationState(runtime, LOCK_STATE_FILE), readBoot(runtime)]);
	const previousBootId = previous !== null && typeof previous.bootId === "string" ? previous.bootId : null;
	const decision = decideLock({
		autologon: autologon.enabled,
		autologonUser: autologon.user,
		currentUser: runtime.environment.get("USERNAME") ?? "",
		bootId: boot?.id ?? null,
		previousBootId,
	});
	const outcome: LockOutcome = { locked: false, reason: decision.reason, bootId: boot?.id ?? null, configError };
	// A repeated run of the same boot is left alone entirely: the first decision of the boot stays the record.
	if (decision.reason === "boot-already-handled") return apiOk(outcome);
	if (decision.lock) {
		// The lock first, the record after it: the desktop is visible until the lock call returns, and a failed record changes nothing.
		const run = await runtime.process.run(LOCK_PROGRAM, LOCK_ARGUMENTS, { timeoutMs: LOCK_TIMEOUT_MS });
		if (!run.ok) return apiFail(STATION_LOCK, m.lockFailed(run.error));
		if (run.value.exitCode !== 0) return apiFail(STATION_LOCK, m.lockExited(run.value.exitCode, run.value.stderr.trim()));
		outcome.locked = true;
	}
	await writeStationState(runtime, LOCK_STATE_FILE, { bootId: boot?.id ?? null, bootAt: boot === null ? null : new Date(boot.atMs).toISOString(), decidedAt: runtime.clock.nowText(), locked: outcome.locked, reason: decision.reason });
	return apiOk(outcome);
};
