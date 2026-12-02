// The pre-flight of the measuring phase. The owner's decision (2 Dec): the `act.*` measurements run under the machine's normal working load,
// because the timeouts must hold in real conditions, so background load is recorded and never a reason to refuse. `judge` is pure and
// unit-tested; `collectFacts` reads the machine through measure/preflight.ps1. It refuses only what would distort the numbers without being
// normal load:
//  - another test run or measurement run of ours (`node --test`, a type check, measure/main.ts), found by its command line, except the
//    processes of this very run (given as `ownPids`);
//  - battery power (a laptop on battery throttles).
// It records, in the verdict and so in the report: the CPU load samples at start, the busiest processes, and the programs that make a machine
// busy by being open (an emulator, a game engine, a renderer; named below). The source of the CPU figures and the names is the machine itself
// (the pre-flight run), the list of names a choice of what to point out, not a limit. Each measured case records its own load beside it
// (measure/case-load.ts).
import { execFileHiddenAsync } from "../process-hygiene/hidden-process.ts";
import { fileURLToPath } from "node:url";

export interface ProcessFact {
	readonly name: string;
	readonly pid: number;
	readonly command: string;
	/** The parent's pid, when the machine reports it. */
	readonly ppid?: number;
}
export interface BusyFact extends ProcessFact {
	readonly cpuPercent: number;
}
export interface PreflightFacts {
	readonly cpuLoads: readonly number[];
	readonly busiest: readonly BusyFact[];
	readonly processes: readonly ProcessFact[];
	/** True on battery, false on mains, null when the machine has no battery. */
	readonly onBattery: boolean | null;
	readonly cores: number;
}

export interface PreflightPolicy {
	/** Process names (lower case, with `.exe`) that are pointed out in the report whenever they run; never refused. */
	readonly notedNames: readonly string[];
	/** Command-line patterns of other test runs and measurement runs: refused. */
	readonly refusedCommands: readonly RegExp[];
}

export const DEFAULT_POLICY: PreflightPolicy = {
	notedNames: ["unity.exe", "unityhub.exe", "unrealeditor.exe", "ue4editor.exe", "blender.exe", "obs64.exe", "qemu-system-x86_64.exe", "devenv.exe", "rider64.exe", "studio64.exe", "handbrake.exe", "ffmpeg.exe"],
	refusedCommands: [/\bnode(\.exe)?\b.*\s--test\b/i, /\b(vitest|jest|mocha)\b/i, /\bbun(\.exe)?\b.*\btest\b/i, /\bnpm(\.cmd)?\b.*\btest\b/i, /\btsc(\.cmd)?\b/i, /\bmeasure[\\/](live[\\/])?(main|program)\.ts\b/i],
};

/** The background load at the start of a run, as it goes into the report. */
export interface BackgroundLoad {
	readonly cpuLoads: readonly number[];
	readonly meanCpuPercent: number;
	readonly peakCpuPercent: number;
	/** The busiest processes outside this run, named for the owner. */
	readonly busyProcesses: readonly string[];
	/** The noted programs that run (emulator, engines, renderers). */
	readonly programs: readonly string[];
	readonly cores: number;
}

export interface PreflightVerdict {
	readonly ok: boolean;
	/** Why it refuses; empty when it does not. */
	readonly reasons: readonly string[];
	/** The processes of the refusing reasons, named for the owner. */
	readonly running: readonly string[];
	readonly background: BackgroundLoad;
}

const shortCommand = (command: string): string => (command.length > 110 ? `${command.slice(0, 107)}...` : command);

/** `ownPids`, the processes below them and the ones above them (the shell that launched the run carries the run's command line too). */
const withRelatives = (processes: readonly ProcessFact[], ownPids: ReadonlySet<number>): Set<number> => {
	const own = new Set(ownPids);
	for (let grew = true; grew;) {
		grew = false;
		for (const item of processes) if (!own.has(item.pid) && item.ppid !== undefined && own.has(item.ppid)) { own.add(item.pid); grew = true; }
	}
	// Only the chain of launchers above the run, never their other children (those may be another run).
	const parent = new Map(processes.map((item) => [item.pid, item.ppid]));
	const all = new Set(own);
	for (const pid of ownPids) for (let up = parent.get(pid); up !== undefined && up !== 0 && !all.has(up); up = parent.get(up)) all.add(up);
	return all;
};

/** Judges the facts. `ownPids` are the processes of this run (the harness and what it started): never counted against the machine. */
export const judge = (facts: PreflightFacts, policy: PreflightPolicy = DEFAULT_POLICY, givenOwn: ReadonlySet<number> = new Set()): PreflightVerdict => {
	const ownPids = withRelatives(facts.processes, givenOwn);
	const reasons: string[] = [];
	const running: string[] = [];
	const busyProcesses: string[] = [];
	const programs: string[] = [];
	const loads = facts.cpuLoads;
	if (facts.onBattery === true) reasons.push("the machine is on battery power");
	for (const item of facts.busiest) {
		if (ownPids.has(item.pid) || item.cpuPercent < 3) continue;
		busyProcesses.push(`${item.name} (pid ${item.pid}) ${item.cpuPercent.toFixed(0)} percent CPU${item.command === "" ? "" : `: ${shortCommand(item.command)}`}`);
	}
	for (const item of facts.processes) {
		if (ownPids.has(item.pid)) continue;
		if (policy.notedNames.includes(item.name.toLowerCase())) programs.push(`${item.name} (pid ${item.pid})`);
		else if (policy.refusedCommands.some((pattern) => pattern.test(item.command))) {
			reasons.push(`another test run or measurement run is in progress: pid ${item.pid} ${shortCommand(item.command)}`);
			running.push(`pid ${item.pid} ${shortCommand(item.command)}`);
		}
	}
	const background: BackgroundLoad = {
		cpuLoads: loads,
		meanCpuPercent: loads.length === 0 ? 0 : loads.reduce((sum, value) => sum + value, 0) / loads.length,
		peakCpuPercent: loads.length === 0 ? 0 : Math.max(...loads),
		busyProcesses: [...new Set(busyProcesses)],
		programs: [...new Set(programs)],
		cores: facts.cores,
	};
	return { ok: reasons.length === 0, reasons, running: [...new Set(running)], background };
};

const SCRIPT = fileURLToPath(new URL("./preflight.ps1", import.meta.url));

export const collectFacts = async (samples = 5): Promise<PreflightFacts> => {
	const { stdout } = await execFileHiddenAsync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-Samples", String(samples)], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
	const raw = JSON.parse(stdout) as { cpuLoads: number | number[]; busiest: BusyFact[] | BusyFact | null; processes: ProcessFact[] | ProcessFact | null; onBattery: boolean | null; cores: number };
	const list = <T>(value: T[] | T | null): T[] => (value === null ? [] : Array.isArray(value) ? value : [value]);
	return { cpuLoads: list(raw.cpuLoads), busiest: list(raw.busiest), processes: list(raw.processes).map((item) => ({ ...item, command: item.command ?? "" })), onBattery: raw.onBattery, cores: raw.cores };
};

/** Thrown when the machine is on battery or another test or measurement run is in progress. */
export class PreflightRefused extends Error {
	readonly verdict: PreflightVerdict;
	constructor(verdict: PreflightVerdict) {
		super(`the machine cannot be measured now: ${verdict.reasons.join("; ")}`);
		this.name = "PreflightRefused";
		this.verdict = verdict;
	}
}

/** Reads the machine and judges it. Throws `PreflightRefused` for battery power or another run; background load never refuses. */
export const preflight = async (ownPids: ReadonlySet<number> = new Set(), policy: PreflightPolicy = DEFAULT_POLICY, read: () => Promise<PreflightFacts> = collectFacts): Promise<PreflightVerdict> => {
	const verdict = judge(await read(), policy, ownPids);
	if (!verdict.ok) throw new PreflightRefused(verdict);
	return verdict;
};
