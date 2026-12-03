import type { BridgeOutcome, Layout, MigrationPorts } from "./migration.js";
import type { ProgressEvent } from "./output.js";
import type { RuntimePorts } from "./ports.js";
import type { Result } from "./result.js";

import { emitRigEvent, readRigState, withRigLock } from "./commands/shared.js";
import { dataRootOf, legacyDataRootOf } from "./data-home.js";
import { joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { bridgeLegacyHome, detectLayout, recordExternalWrites, recordSnapshot } from "./migration.js";
import { PROGRESS_CODE_DATA_BRIDGED } from "./output.js";
import { errorText, err, ok } from "./result.js";
import { readState } from "./state.js";

// Finishes a pending bridge (docs/superpowers/specs/raf-migration-design.md, "A pending bridge"). `bridgeLegacyHome` renames `~/.agent-rig`;
// on Windows the rename fails while a process holds a file inside it. Two kinds of process do: the hub, which Rig can stop and start,
// and the terminal relays of running sessions (`terminals/<id>.lock`), which only end with their session or the machine. This file
// stops the hub around the bridge step when no relay holds a file, and names the relays when one does.

export const migrationPorts = (runtime: RuntimePorts): MigrationPorts => ({
	fs: runtime.fs,
	home: runtime.home,
	platform: runtime.platform,
	sleep: (milliseconds) => runtime.clock.sleep(milliseconds),
	now: () => runtime.clock.nowText(),
	messages: messagesFor(runtime.language),
});

// The same run, working in `~/.raf` (the folder the move made) and under its lock.
export const inFolder = (runtime: RuntimePorts): RuntimePorts => {
	const root = dataRootOf(runtime.home);
	return { ...runtime, dataRoot: root, lock: { ...runtime.lock, dataRoot: root, lockPath: undefined } };
};

// The bridge step alone, under the lock of `~/.raf` (the lock of the old folder lives in the folder that is renamed). What the install wrote
// outside the data folder is recorded before anything else can change it; the snapshot is taken after the bridge. A pending result prints
// nothing here: whoever called decides what to report once its retries are over.
export const completeBridge = async (
	runtime: RuntimePorts,
	ports: MigrationPorts,
	movedNow: boolean,
	writeProgress: (event: ProgressEvent) => void,
): Promise<Result<BridgeOutcome>> => withRigLock(inFolder(runtime), writeProgress, async () => {
	const recordedWrites = await recordExternalWrites(ports);
	if (!recordedWrites.ok) return recordedWrites;
	const outcome = await bridgeLegacyHome(ports);
	if (!outcome.ok) return outcome;
	if (movedNow || outcome.value.status === "bridged") {
		const recorded = await recordSnapshot(ports);
		if (!recorded.ok) return recorded;
	}
	if (outcome.value.status === "bridged") {
		writeProgress({ code: PROGRESS_CODE_DATA_BRIDGED, data: { backup: outcome.value.backup, carried: outcome.value.carried, message: ports.messages.migration.bridged(outcome.value.backup, outcome.value.carried, outcome.value.conflicts) } });
	}
	return outcome;
});

// ---- who holds files in the old folder -------------------------------------------------------------------------------

export type RelayHolder = { session: string; pid: number };

const TERMINALS_DIRECTORY = "terminals";
const LOCK_SUFFIX = ".lock";
// The relay writes its lock after its process exists; a process of the same number created later is not the relay (the number was reused).
const CREATED_TOLERANCE_MS = 2000;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// The lock files of terminal relays whose owner is alive: `terminals/<id>.lock` holds `{ pid, ... }` and is held open by the relay
// for as long as its session runs. A stale lock (its process is gone, or its number now belongs to a newer process) holds nothing.
export const liveRelayHolders = async (runtime: RuntimePorts): Promise<RelayHolder[]> => {
	const directory = joinPath(legacyDataRootOf(runtime.home), TERMINALS_DIRECTORY);
	let names: string[];
	try {
		names = (await runtime.fs.listDirectory(directory)).filter((entry) => !entry.directory && entry.name.endsWith(LOCK_SUFFIX)).map((entry) => entry.name);
	} catch {
		return [];
	}
	const locks: Array<RelayHolder & { lockedAtMs: number }> = [];
	for (const name of names) {
		const path = joinPath(directory, name);
		try {
			const value: unknown = JSON.parse(await runtime.fs.readText(path));
			const stamp = await runtime.fs.stat(path);
			if (isObject(value) && typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 0 && stamp !== null) {
				locks.push({ session: name.slice(0, -LOCK_SUFFIX.length), pid: value.pid, lockedAtMs: stamp.mtimeMs });
			}
		} catch {
			// A lock that cannot be read has no owner we can name; the rename itself will say if something holds the folder.
		}
	}
	if (locks.length === 0) return [];
	const created = await runtime.process.createdAt([...new Set(locks.map((lock) => lock.pid))]);
	// Without the process table every lock is taken as held: the safe side is to leave the hub alone and name them.
	return locks
		.filter((lock) => {
			if (!created.ok) return true;
			const born = created.value[String(lock.pid)];
			if (born === null || born === undefined) return false;
			const bornMs = Date.parse(born);
			return !Number.isFinite(bornMs) || bornMs <= lock.lockedAtMs + CREATED_TOLERANCE_MS;
		})
		.map((lock) => ({ session: lock.session, pid: lock.pid }));
};

// ---- the hub ---------------------------------------------------------------------------------------------------------

const HUB_TASK_NAME = "telegram-hub";
// Processes whose command line holds the arguments the hub's Scheduled Task starts with. Stop-ScheduledTask ends the task's job, so this is
// the hub and what it started; the telegram plugins of sessions run another script and do not match.
const HUB_PIDS_SCRIPT = `$a = (Get-ScheduledTask -TaskName '${HUB_TASK_NAME}' -ErrorAction Stop).Actions | Select-Object -First 1; $n = $a.Arguments; if (-not $n) { exit 0 }; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.IndexOf($n, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { $_.ProcessId }`;
const EXIT_POLL_MS = 500;
const EXIT_POLLS = 60;
const KILLED_EXIT_POLLS = 10;

type HubProcesses = Record<string, string | null>;

// The pids of the hub's processes with the time each was created, so that a pid reused later is not taken for the hub. Windows only: elsewhere
// `systemctl stop` returns when the unit is down.
const hubProcesses = async (runtime: RuntimePorts): Promise<HubProcesses> => {
	if (runtime.platform !== "windows") return {};
	const listed = await runtime.process.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", HUB_PIDS_SCRIPT]);
	if (!listed.ok || listed.value.exitCode !== 0) return {};
	const pids = listed.value.stdout.split(/\r?\n/).map((line) => Number(line.trim())).filter((pid) => Number.isSafeInteger(pid) && pid > 0);
	if (pids.length === 0) return {};
	const created = await runtime.process.createdAt(pids);
	return created.ok ? Object.fromEntries(pids.map((pid) => [String(pid), created.value[String(pid)] ?? null])) : {};
};

const stillAlive = async (runtime: RuntimePorts, before: HubProcesses): Promise<number[]> => {
	const pids = Object.keys(before).map(Number);
	if (pids.length === 0) return [];
	const now = await runtime.process.createdAt(pids);
	// A process table that cannot be read cannot confirm an exit: the pids stay listed and the wait runs out.
	if (!now.ok) return pids;
	return pids.filter((pid) => {
		const born = now.value[String(pid)];
		return born !== null && born !== undefined && born === before[String(pid)];
	});
};

const waitForExit = async (runtime: RuntimePorts, before: HubProcesses, polls: number): Promise<number[]> => {
	let alive = await stillAlive(runtime, before);
	for (let poll = 0; poll < polls && alive.length > 0; poll += 1) {
		await runtime.clock.sleep(EXIT_POLL_MS);
		alive = await stillAlive(runtime, before);
	}
	return alive;
};

// Stops the hub's task and returns only once its processes have exited (by pid); one that outlives the wait is killed by pid.
// The failure text is returned, never thrown: the caller goes on to the bridge and starts the hub again either way.
const stopHub = async (runtime: RuntimePorts): Promise<string | null> => {
	const before = await hubProcesses(runtime);
	const stopped = await runtime.service.stop();
	let alive = await waitForExit(runtime, before, EXIT_POLLS);
	for (const pid of alive) await runtime.process.killTree(pid, true);
	if (alive.length > 0) alive = await waitForExit(runtime, before, KILLED_EXIT_POLLS);
	if (alive.length > 0) return `processes ${alive.join(", ")} did not exit`;
	return stopped.ok ? null : stopped.error;
};

// The hub is Rig's to stop and start only where the telegram feature is on; the state of `~/.raf` is the newer one while the bridge is pending.
const hubManaged = async (runtime: RuntimePorts): Promise<boolean> => {
	const messages = messagesFor(runtime.language);
	const raf = await readState(runtime.fs, dataRootOf(runtime.home), messages);
	const state = raf.ok ? raf : await readRigState(runtime);
	return state.ok && state.value.features.telegram === true;
};

// ---- the bridge with the hub stopped ---------------------------------------------------------------------------------

const BRIDGE_ATTEMPTS = 2;

export type AssistedBridge = {
	outcome: BridgeOutcome;
	// The relays that hold files (nothing was stopped when there are any).
	holders: RelayHolder[];
	// untouched: the hub was not stopped (not managed, or relays hold files). started: stopped or checked, and started again. start-failed: it did not start.
	hub: "untouched" | "started" | "start-failed";
	// What went wrong with the hub itself, for the report; null when nothing did.
	hubProblem: string | null;
};

// A pending bridge, with the hub stopped when it is the one holding files: stop the hub and wait for its processes to exit, run the bridge step,
// start the hub. The hub is started again whatever the bridge did, also when it fails or throws. Relays that hold files are not touched: the
// hub is left running and they are named in the pending reason. A second attempt covers a hub that started again in the middle of the first
// (its own logon task); the stop is repeated for it.
export const assistedBridge = async (
	runtime: RuntimePorts,
	ports: MigrationPorts,
	movedNow: boolean,
	writeProgress: (event: ProgressEvent) => void,
	// The result of a plain attempt the caller already made: with no hub to stop, a second plain attempt would only repeat it.
	earlier: BridgeOutcome | null = null,
): Promise<Result<AssistedBridge>> => {
	const messages = messagesFor(runtime.language);
	const holders = await liveRelayHolders(runtime);
	if (holders.length > 0) {
		const reason = messages.migration.heldBySessions(holders.map((holder) => `${holder.session} (pid ${holder.pid})`).join(", "));
		return ok({ outcome: { status: "pending", reason }, holders, hub: "untouched", hubProblem: null });
	}
	const managed = await hubManaged(runtime);
	if (!managed && earlier !== null) return ok({ outcome: earlier, holders, hub: "untouched", hubProblem: null });
	let hubProblem: string | null = null;
	let outcome: Result<BridgeOutcome> = ok({ status: "none" });
	try {
		for (let attempt = 1; attempt <= BRIDGE_ATTEMPTS; attempt += 1) {
			if (managed) {
				const stopFailure = await stopHub(runtime);
				if (stopFailure !== null) hubProblem = messages.migration.hubStopFailed(stopFailure);
			}
			outcome = await completeBridge(runtime, ports, movedNow, writeProgress);
			if (!managed || !outcome.ok || outcome.value.status !== "pending") break;
		}
	} catch (error) {
		outcome = err(messages.failure.unexpectedFailure(errorText(error)));
	}
	let hub: AssistedBridge["hub"] = "untouched";
	if (managed) {
		const started = await runtime.service.start();
		hub = started.ok ? "started" : "start-failed";
		if (!started.ok) hubProblem = messages.migration.hubStartFailed(started.error);
	}
	if (!outcome.ok) return outcome;
	return ok({ outcome: outcome.value, holders, hub, hubProblem });
};

// ---- the boot step ---------------------------------------------------------------------------------------------------

export type BootBridge = {
	// none: no bridge was pending. bridged: finished now. pending: still pending (reported). failed: the step stopped with an error (reported).
	status: "none" | "bridged" | "pending" | "failed";
	// The runtime the rest of the boot works with: `~/.raf` once the bridge is complete.
	runtime: RuntimePorts;
};

// The first step of the restore task at logon: a bridge that `raf install` could not finish (a process held `~/.agent-rig`) is finished now, before
// anything reopens files in the old folder. Never fails and never leaves the hub stopped; whatever cannot be done is one event for the hub
// to forward. A bridge that only lacks its link (the old folder is already renamed) needs no hub stop and is finished directly.
export const bridgeAtBoot = async (runtime: RuntimePorts, writeProgress: (event: ProgressEvent) => void = () => undefined): Promise<BootBridge> => {
	const messages = messagesFor(runtime.language);
	const ports = migrationPorts(runtime);
	let layout: Layout;
	try {
		layout = await detectLayout(ports);
	} catch {
		return { status: "none", runtime };
	}
	if (layout !== "bridge-pending" && layout !== "link-pending") return { status: "none", runtime };
	let status: BootBridge["status"];
	let text: string;
	let level: "info" | "warn" | "error" = "warn";
	let problem: string | null = null;
	try {
		const result: Result<AssistedBridge> = layout === "bridge-pending"
			? await assistedBridge(runtime, ports, false, writeProgress)
			: await completeBridge(runtime, ports, false, writeProgress).then((outcome) => outcome.ok ? ok({ outcome: outcome.value, holders: [], hub: "untouched" as const, hubProblem: null }) : outcome);
		if (!result.ok) {
			status = "failed";
			text = messages.migration.bridgeBootFailed(result.error);
		} else {
			problem = result.value.hubProblem;
			if (result.value.outcome.status === "bridged" || result.value.outcome.status === "already") {
				status = "bridged";
				text = messages.migration.bridgeBootDone();
				level = "info";
			} else {
				status = "pending";
				text = messages.migration.bridgeBootPending(result.value.outcome.status === "pending" ? result.value.outcome.reason : messages.migration.mismatch());
			}
		}
	} catch (error) {
		status = "failed";
		text = messages.migration.bridgeBootFailed(errorText(error));
	}
	// The one event of this step; the hub is up again by now (assistedBridge starts it first), so it forwards it.
	await emitRigEvent(runtime, status === "bridged" ? "migration-bridged" : "migration-bridge-pending", problem !== null && level === "info" ? "warn" : level, problem === null ? text : `${text} ${problem}`);	return { status, runtime: status === "bridged" ? inFolder(runtime) : runtime };
};
