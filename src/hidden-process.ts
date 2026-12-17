// The one place that starts child processes for code and tests, and the guard that keeps a run from leaving them behind.
//
// Two defects it closes (both measured on the owner's machine: a few hours of test runs left about 520 console hosts):
//
// 1. A console program started by a process that has no console (a detached runner, a harness without one) and without
//    CREATE_NO_WINDOW gets a console of its own, and with Windows Terminal as the default terminal each console is a
//    visible window and an OpenConsole.exe -Embedding process. `windowsHide: true` is CREATE_NO_WINDOW, so every start in
//    this file forces it; the scan tests fail when code starts a process any other way.
// 2. Processes a run starts can outlive their use (a test that fails before its cleanup, an aborted run). While a run
//    is active, RIG_PROCESS_LEDGER names a file and every start through this module appends the pid and the time of the
//    start to it. A test file's process closes its own entries when it ends, the run closes all of them when it ends or
//    is aborted, and a guard aborts the run when windows or live processes pass their bounds.
//
// Closing is always by pid, and only when the process now alive under that pid was created no later than the recorded
// start (a pid the system reused for a newer process is never touched). Never by image name.
//
// This file is self-contained (Node built-ins only) because it is used by two packages: factory/ and Rig's src/. The two
// copies are byte-identical; a test of each package checks that.

import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess, ExecFileException, ExecFileOptions } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

/** Names the ledger file of the active run; absent outside a guarded run, then nothing is recorded. */
export const LEDGER_ENV = "RIG_PROCESS_LEDGER";

/**
 * A process created this much later than the recorded start is not the recorded process. The start is recorded right after
 * the start call returns, so the real creation time is at or before it; the margin only absorbs the resolution of the
 * process table's clock. It must stay far below how soon the system hands a freed pid to a new process: a margin longer
 * than that lets a bystander that was given a recycled pid pass for the recorded process, and the sweep closes it.
 * - Windows: the table's creation time and the parent's clock are both the system clock, with a tick of 15.6 ms; measured
 *   on 300 real children (Windows 11): creation time minus recorded start was -3..0 ms. The margin is 3 ticks (50 ms).
 *   Measured pid reuse (4 and 16 parallel starters of short processes, 20 s each): the shortest gap between a start and the
 *   next start with the same pid was 1.6 s, and 45 of 462 reuses came within 2 s, so the old margin of 2 s was inside it.
 * - elsewhere: `ps` gives the age in whole seconds, so the creation time is exact to 1 s (2 s with the time between the
 *   start and the table read); pids are handed out in sequence there and come back only after the pid space wraps.
 */
export const START_TOLERANCE_MS = process.platform === "win32" ? 50 : 2000;

/**
 * Guard check interval. A flood measured on the owner's machine was about 170 windows per hour (one every 21 s), so a check
 * every 5 s notices a bound passed within one window of it.
 */
export const GUARD_INTERVAL_MS = 5000;

/**
 * Visible console windows (`OpenConsole.exe -Embedding`) a run may open. Zero are legitimate: every process the run starts is
 * hidden. The margin of 3 is for terminals the owner opens by hand while a run is going; the flood was hundreds.
 */
export const MAX_NEW_CONSOLE_WINDOWS = 3;

const POWERSHELL = "powershell.exe";
// One line per process: pid|parent pid|creation time (epoch ms)|name|command line. CreationDate is empty for a few system processes.
const WINDOWS_TABLE_SCRIPT = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $_.Name, ($_.CommandLine -replace '[\\r\\n]+', ' ') } }";
const TABLE_TIMEOUT_MS = 30_000;
const TABLE_BUFFER_BYTES = 64 * 1024 * 1024;
const CONSOLE_HOST_NAMES = new Set(["conhost.exe", "openconsole.exe"]);

export type ProcessRow = { pid: number; parentPid: number; createdMs: number; name: string; commandLine: string };
export type LedgerEntry = { pid: number; startedAtMs: number; owner: number; command: string };

// ---- starting processes -------------------------------------------------------------------------------------------

// Forces `windowsHide: true` into the options of a call shaped (file, args?, options?, callback?).
export const withHiddenWindow = (call: readonly unknown[]): unknown[] => {
	const out = [...call];
	const index = Array.isArray(out[1]) ? 2 : 1;
	const current = out[index];
	if (current !== null && typeof current === "object") out[index] = { ...current, windowsHide: true };
	else out.splice(index, current === undefined ? 1 : 0, { windowsHide: true });
	return out;
};

const commandText = (call: readonly unknown[]): string => {
	const [file, args] = call;
	return [String(file), ...(Array.isArray(args) ? args.map(String) : [])].join(" ").slice(0, 300);
};

/** Appends a started process to the ledger of the active run (nothing outside a run). */
export const recordProcess = (pid: number | undefined, command: string): void => {
	const path = process.env[LEDGER_ENV];
	if (path === undefined || path === "" || pid === undefined) return;
	const entry: LedgerEntry = { pid, startedAtMs: Date.now(), owner: process.pid, command };
	try {
		appendFileSync(path, `${JSON.stringify(entry)}\n`);
	} catch {
		// The run's ledger is gone (the run ended); there is nothing to protect any more.
		return;
	}
	armExitSweep(path);
};

const spawnUnsafe = (...call: unknown[]): ChildProcess => {
	const child = (spawn as (...parameters: unknown[]) => ChildProcess)(...withHiddenWindow(call));
	recordProcess(child.pid, commandText(call));
	return child;
};

/** `child_process.spawn` with the window always hidden; the process is recorded in the run's ledger. */
export const spawnHidden = spawnUnsafe as unknown as typeof spawn;

/**
 * `child_process.spawn` with the window always hidden, NOT recorded in the ledger: for the one kind of process that is meant to
 * outlive the process that starts it (a reaper that cleans up after its starter has ended). A recorded process would be closed
 * by the starter's own exit sweep, which runs right after the exit handler that started it, so it could never do its work. The
 * caller owns its end: it must end by itself within a bound.
 */
export const spawnSurvivor = ((...call: unknown[]) => (spawn as (...parameters: unknown[]) => ChildProcess)(...withHiddenWindow(call))) as unknown as typeof spawn;

/** `child_process.spawnSync` with the window always hidden (the process has ended when it returns, so it is not recorded). */
export const spawnSyncHidden = ((...call: unknown[]) => (spawnSync as (...parameters: unknown[]) => unknown)(...withHiddenWindow(call))) as unknown as typeof spawnSync;

/** `child_process.execFileSync` with the window always hidden. */
export const execFileSyncHidden = ((...call: unknown[]) => (execFileSync as (...parameters: unknown[]) => unknown)(...withHiddenWindow(call))) as unknown as typeof execFileSync;

/** `child_process.execFile` (file, args, options, callback) with the window always hidden; recorded like spawnHidden. */
export const execFileHidden = (file: string, args: readonly string[], options: ExecFileOptions, callback: (error: ExecFileException | null, stdout: string, stderr: string) => void): ChildProcess => {
	const call = [file, args, options, callback];
	const child = (execFile as (...parameters: unknown[]) => ChildProcess)(...withHiddenWindow(call));
	recordProcess(child.pid, commandText(call));
	return child;
};

/** The promise form of `execFileHidden` (what `promisify(execFile)` is): resolves with the output, rejects with an error that carries stdout and stderr. */
export const execFileHiddenAsync = (file: string, args: readonly string[], options: ExecFileOptions = {}): Promise<{ stdout: string; stderr: string }> =>
	new Promise((resolve, reject) => {
		execFileHidden(file, args, options, (error, stdout, stderr) => {
			if (error === null) resolve({ stdout, stderr });
			else reject(Object.assign(error, { stdout, stderr }));
		});
	});

// ---- the process table --------------------------------------------------------------------------------------------

const parseWindowsTable = (text: string): ProcessRow[] => {
	const rows: ProcessRow[] = [];
	for (const line of text.split(/\r?\n/u)) {
		const parts = line.split("|");
		if (parts.length < 5) continue;
		const pid = Number(parts[0]);
		const parentPid = Number(parts[1]);
		const createdMs = Number(parts[2]);
		if (!Number.isInteger(pid) || !Number.isInteger(parentPid) || !Number.isFinite(createdMs)) continue;
		rows.push({ pid, parentPid, createdMs, name: parts[3] ?? "", commandLine: parts.slice(4).join("|") });
	}
	return rows;
};

// `ps` on Linux: pid, parent pid, seconds since start, command name. The creation time is now minus the elapsed seconds.
const parsePosixTable = (text: string, nowMs: number): ProcessRow[] => {
	const rows: ProcessRow[] = [];
	for (const line of text.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
		if (match === null) continue;
		rows.push({ pid: Number(match[1]), parentPid: Number(match[2]), createdMs: nowMs - Number(match[3]) * 1000, name: match[4] ?? "", commandLine: match[4] ?? "" });
	}
	return rows;
};

/** Every live process: pid, parent, creation time. Empty when the table cannot be read (the guard then does nothing). */
export const readProcessTable = (): ProcessRow[] => {
	if (process.platform === "win32") {
		const result = spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TABLE_SCRIPT], { encoding: "utf8", windowsHide: true, timeout: TABLE_TIMEOUT_MS, maxBuffer: TABLE_BUFFER_BYTES });
		return result.status === 0 ? parseWindowsTable(result.stdout) : [];
	}
	const result = spawnSync("ps", ["-axo", "pid=,ppid=,etimes=,comm="], { encoding: "utf8", timeout: TABLE_TIMEOUT_MS, maxBuffer: TABLE_BUFFER_BYTES });
	return result.status === 0 ? parsePosixTable(result.stdout, Date.now()) : [];
};

/**
 * The same table without holding the process: the periodic guard check runs inside the test runner, and a synchronous table read
 * (measured here: 2.5 to 7 s per read with about 420 processes and other test runs on the machine) stops its event loop for the whole
 * read, so the timers of tests running at that moment (5 s each) fire late and fail, and the next test's cleanup then removes the
 * folder a timed-out test still uses.
 */
export const readProcessTableAsync = (): Promise<ProcessRow[]> =>
	new Promise((resolve) => {
		const [file, args] = process.platform === "win32"
			? [POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TABLE_SCRIPT]]
			: ["ps", ["-axo", "pid=,ppid=,etimes=,comm="]];
		execFile(file as string, args as string[], { encoding: "utf8", windowsHide: true, timeout: TABLE_TIMEOUT_MS, maxBuffer: TABLE_BUFFER_BYTES }, (error, stdout) => {
			if (error !== null) resolve([]);
			else resolve(process.platform === "win32" ? parseWindowsTable(stdout) : parsePosixTable(stdout, Date.now()));
		});
	});

// ---- the ledger and closing what it lists --------------------------------------------------------------------------

export const readLedger = (path: string): LedgerEntry[] => {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return [];
	}
	const entries = new Map<number, LedgerEntry>();
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (typeof parsed === "object" && parsed !== null && "pid" in parsed && "startedAtMs" in parsed && "owner" in parsed && typeof parsed.pid === "number" && typeof parsed.startedAtMs === "number" && typeof parsed.owner === "number") {
				entries.set(parsed.pid, { pid: parsed.pid, startedAtMs: parsed.startedAtMs, owner: parsed.owner, command: "command" in parsed ? String(parsed.command) : "" });
			}
		} catch {
			// A torn last line from a process that was killed while writing.
		}
	}
	return [...entries.values()];
};

/**
 * The processes of the ledger that are still the recorded ones, and everything below them, parents before children.
 * A ledger pid counts only when the live process under it is the recorded one: it was created no later than the recorded
 * start (plus the tolerance) and, while its owner (the process that started it) is alive, it is the owner's child. A
 * process the system created later under a reused pid is not ours and is left out with its children; the parent check
 * makes that exact while the owner lives (a bystander is never the owner's child), so the creation time alone decides
 * only after the owner is gone. An entry whose pid is its own owner (a process vouching for itself) needs no parent.
 */
export const liveStarted = (entries: readonly LedgerEntry[], rows: readonly ProcessRow[]): ProcessRow[] => {
	const byPid = new Map(rows.map((row) => [row.pid, row]));
	const ownerAlive = (entry: LedgerEntry): boolean => {
		const owner = byPid.get(entry.owner);
		return owner !== undefined && owner.createdMs <= entry.startedAtMs;
	};
	const isRecorded = (entry: LedgerEntry, row: ProcessRow): boolean =>
		row.createdMs <= entry.startedAtMs + START_TOLERANCE_MS && (entry.pid === entry.owner || row.parentPid === entry.owner || !ownerAlive(entry));
	const children = new Map<number, ProcessRow[]>();
	for (const row of rows) children.set(row.parentPid, [...(children.get(row.parentPid) ?? []), row]);
	const result: ProcessRow[] = [];
	const seen = new Set<number>();
	const walk = (row: ProcessRow): void => {
		if (seen.has(row.pid)) return;
		seen.add(row.pid);
		result.push(row);
		// A child is created after its parent; a row whose parent pid was reused by a newer process is older than it and is skipped.
		for (const child of children.get(row.pid) ?? []) if (child.createdMs >= row.createdMs) walk(child);
	};
	for (const entry of entries) {
		const row = byPid.get(entry.pid);
		if (row !== undefined && isRecorded(entry, row)) walk(row);
	}
	return result;
};

export type Killer = (pid: number) => void;

const killPid: Killer = (pid) => {
	try {
		process.kill(pid);
	} catch {
		// Already gone, or not ours to kill: nothing to do.
	}
};

/** Pids that must never be closed: this process and its ancestors. */
const protectedPids = (rows: readonly ProcessRow[]): Set<number> => {
	const byPid = new Map(rows.map((row) => [row.pid, row]));
	const result = new Set<number>([process.pid]);
	let cursor = byPid.get(process.pid);
	while (cursor !== undefined && !result.has(cursor.parentPid)) {
		result.add(cursor.parentPid);
		cursor = byPid.get(cursor.parentPid);
	}
	return result;
};

export type SweepDependencies = { table: () => ProcessRow[]; kill: Killer };
const REAL_DEPENDENCIES: SweepDependencies = { table: readProcessTable, kill: killPid };

/**
 * Closes the processes the ledger lists (only those of `owner` when given) that are still alive, with their descendants,
 * children before parents, by pid. Returns the pids it closed.
 */
export const sweepLedger = (ledgerPath: string, options: { owner?: number } = {}, dependencies: SweepDependencies = REAL_DEPENDENCIES): number[] => {
	const entries = readLedger(ledgerPath).filter((entry) => options.owner === undefined || entry.owner === options.owner);
	if (entries.length === 0) return [];
	const rows = dependencies.table();
	const guarded = protectedPids(rows);
	const victims = liveStarted(entries, rows).filter((row) => !guarded.has(row.pid)).reverse();
	for (const victim of victims) dependencies.kill(victim.pid);
	return victims.map((row) => row.pid);
};

const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
	}
};

let exitSweepArmed = false;

/** At the end of this process: closes what it started and left running. One table read, and only when some recorded pid is alive. */
const armExitSweep = (ledgerPath: string): void => {
	if (exitSweepArmed) return;
	exitSweepArmed = true;
	process.once("exit", () => {
		try {
			if (readLedger(ledgerPath).some((entry) => entry.owner === process.pid && isAlive(entry.pid))) sweepLedger(ledgerPath, { owner: process.pid });
		} catch {
			// The end of a process must not fail because of the cleanup.
		}
	});
};

/** For a test file that ends before its process does (one process runs many files): closes what this process started so far. */
export const sweepOwnProcesses = (): number[] => {
	const path = process.env[LEDGER_ENV];
	if (path === undefined || path === "") return [];
	if (!readLedger(path).some((entry) => entry.owner === process.pid && isAlive(entry.pid))) return [];
	return sweepLedger(path, { owner: process.pid });
};

// ---- the guard ----------------------------------------------------------------------------------------------------

export type GuardLimits = { maxNewConsoleWindows: number; maxLiveStarted: number };
export type GuardViolation = { kind: "windows" | "console-hosts" | "live-processes"; count: number; bound: number; newest: ProcessRow | null; report: string };

const newestOf = (rows: readonly ProcessRow[]): ProcessRow | null => rows.reduce<ProcessRow | null>((latest, row) => (latest === null || row.createdMs > latest.createdMs ? row : latest), null);
const describe = (row: ProcessRow | null): string => (row === null ? "none found" : `pid ${row.pid} ${row.name}: ${row.commandLine.slice(0, 300)}`);

/**
 * Decides whether a run has passed a bound. `treeRoots` are the pids whose whole subtree counts as the run's own (the
 * process that runs the guard); the ledger adds the processes started through this module.
 * - visible console windows: live `OpenConsole.exe -Embedding` processes created since the run began;
 * - console hosts of the run: live conhost.exe / OpenConsole.exe whose creator belongs to the run;
 * - live processes of the run: ledger processes alive plus their descendants and the subtree of the roots, console hosts left out.
 */
export const evaluateGuard = (rows: readonly ProcessRow[], entries: readonly LedgerEntry[], runStartedAtMs: number, limits: GuardLimits, treeRoots: readonly number[] = [process.pid]): GuardViolation | null => {
	const windows = rows.filter((row) => row.name.toLowerCase() === "openconsole.exe" && row.commandLine.includes("-Embedding") && row.createdMs >= runStartedAtMs);
	if (windows.length > limits.maxNewConsoleWindows) {
		const newest = newestOf(windows);
		return { kind: "windows", count: windows.length, bound: limits.maxNewConsoleWindows, newest, report: `${windows.length} new console windows opened since the run began (bound ${limits.maxNewConsoleWindows}); newest: ${describe(newest)}` };
	}
	const rootRows = treeRoots.flatMap((pid) => rows.filter((row) => row.pid === pid));
	const own = liveStarted([...entries, ...rootRows.map((row) => ({ pid: row.pid, startedAtMs: row.createdMs, owner: row.pid, command: row.commandLine }))], rows);
	const ownPids = new Set(own.map((row) => row.pid));
	const hosts = rows.filter((row) => CONSOLE_HOST_NAMES.has(row.name.toLowerCase()) && row.createdMs >= runStartedAtMs && ownPids.has(row.parentPid));
	const hostBound = limits.maxLiveStarted + limits.maxNewConsoleWindows;
	if (hosts.length > hostBound) {
		const newest = newestOf(hosts);
		return { kind: "console-hosts", count: hosts.length, bound: hostBound, newest, report: `${hosts.length} console hosts of the run are alive (bound ${hostBound}); newest: ${describe(newest)}` };
	}
	const live = own.filter((row) => !CONSOLE_HOST_NAMES.has(row.name.toLowerCase()) && !treeRoots.includes(row.pid));
	if (live.length > limits.maxLiveStarted) {
		const newest = newestOf(live);
		return { kind: "live-processes", count: live.length, bound: limits.maxLiveStarted, newest, report: `${live.length} processes started by the run are alive (bound ${limits.maxLiveStarted}); newest: ${describe(newest)}` };
	}
	return null;
};

export type GuardEnvironment = {
	table: () => ProcessRow[] | Promise<ProcessRow[]>;
	ledger: () => LedgerEntry[];
	now: () => number;
	/** Called once with the first violation; the real one closes the run's processes and exits. */
	onViolation: (violation: GuardViolation) => void;
};

/** One guard check, then the same again every `intervalMs` through `schedule` (a timer in production, a fake in tests). */
export const createGuard = (environment: GuardEnvironment, limits: GuardLimits, intervalMs: number, schedule: (run: () => void, ms: number) => () => void) => {
	const startedAtMs = environment.now();
	let stopped = false;
	let cancel: (() => void) | undefined;
	// A read still under way when the next tick comes is not started again (reads can take seconds on a loaded machine).
	let reading = false;
	const check = async (): Promise<GuardViolation | null> => {
		if (stopped || reading) return null;
		reading = true;
		try {
			const table = await environment.table();
			if (stopped) return null;
			const violation = evaluateGuard(table, environment.ledger(), startedAtMs, limits);
			if (violation !== null) {
				stopped = true;
				cancel?.();
				environment.onViolation(violation);
			}
			return violation;
		} finally {
			reading = false;
		}
	};
	return {
		check,
		start: (): void => { cancel = schedule(() => { void check(); }, intervalMs); },
		stop: (): void => { stopped = true; cancel?.(); },
	};
};

export type RunProcessGuard = { ledgerPath: string; end: () => void };

/**
 * Begins a guarded run in this process: publishes the ledger file `ledgerPath` to every process this one starts
 * (RIG_PROCESS_LEDGER), starts the guard (the window counts matter on Windows; the live-process bound holds everywhere), and
 * returns `end`, which stops the guard and closes whatever the run left alive. The caller makes the ledger's folder and removes
 * it after `end` (this file deletes nothing). A violation closes the run's processes, runs `cleanup` (what the suite would
 * have done at its end, such as removing containers and the ledger folder), prints the reason and exits the whole run with 1.
 */
export const beginGuardedRun = (ledgerPath: string, limits: GuardLimits, cleanup: () => Promise<void> = async () => undefined, intervalMs: number = GUARD_INTERVAL_MS): RunProcessGuard => {
	process.env[LEDGER_ENV] = ledgerPath;
	const everything = (): void => {
		sweepLedger(ledgerPath);
		// The run's own subtree (test file processes started by the test runner itself, not through this module).
		const rows = readProcessTable();
		const guarded = protectedPids(rows);
		const subtree = liveStarted([{ pid: process.pid, startedAtMs: Number.MAX_SAFE_INTEGER, owner: process.pid, command: "" }], rows).filter((row) => !guarded.has(row.pid)).reverse();
		for (const row of subtree) killPid(row.pid);
	};
	const guard = createGuard({
		table: readProcessTableAsync,
		ledger: () => readLedger(ledgerPath),
		now: Date.now,
		onViolation: (violation) => {
			process.stderr.write(`process guard: aborting the run. ${violation.report}\n`);
			everything();
			void cleanup().catch((error: unknown) => process.stderr.write(`process guard: cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`)).finally(() => process.exit(1));
		},
	}, limits, intervalMs, (run, ms) => {
		const timer = setInterval(run, ms);
		timer.unref();
		return () => clearInterval(timer);
	});
	guard.start();
	return {
		ledgerPath,
		end: () => {
			guard.stop();
			try {
				sweepLedger(ledgerPath);
			} finally {
				delete process.env[LEDGER_ENV];
			}
		},
	};
};
