// The pre-flight of the measuring phase (measurement-runs rule: idle machine, named conditions, refuse otherwise). `judge` is pure and
// unit-tested; `collectFacts` reads the machine through measure/preflight.ps1. The thresholds are choices, not measurements:
//  - CPU: the mean of the load samples must be at most 15 percent and no sample above 40 percent (a quiet desktop with Docker idle sits
//    at a few percent; a build or a test run is far above);
//  - programs that make the machine busy by being open (games, editors, renderers) are refused by name;
//  - another test run or agent process of this machine (`node --test`, a type check) is refused by its command line; an agent program that only sits open is not refused, one that works shows in the CPU figure,
//    except the processes of this very run (given as `ownPids`);
//  - mains power (a laptop on battery throttles).
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export interface ProcessFact {
	readonly name: string;
	readonly pid: number;
	readonly command: string;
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
	readonly maxMeanCpuPercent: number;
	readonly maxPeakCpuPercent: number;
	/** Process names (lower case, with `.exe`) that are refused whenever they run. */
	readonly refusedNames: readonly string[];
	/** Command-line patterns of other test runs and agents. */
	readonly refusedCommands: readonly RegExp[];
}

export const DEFAULT_POLICY: PreflightPolicy = {
	maxMeanCpuPercent: 15,
	maxPeakCpuPercent: 40,
	refusedNames: ["unity.exe", "unityhub.exe", "unrealeditor.exe", "ue4editor.exe", "blender.exe", "obs64.exe", "qemu-system-x86_64.exe", "devenv.exe", "rider64.exe", "studio64.exe", "handbrake.exe", "ffmpeg.exe"],
	refusedCommands: [/\bnode(\.exe)?\b.*\s--test\b/i, /\b(vitest|jest|mocha)\b/i, /\bbun(\.exe)?\b.*\btest\b/i, /\bnpm(\.cmd)?\b.*\btest\b/i, /\btsc(\.cmd)?\b/i],
};

export interface PreflightVerdict {
	readonly ok: boolean;
	/** Why it refuses; empty when it does not. */
	readonly reasons: readonly string[];
	/** What runs that matters (the busiest processes and the refused ones), named for the owner. */
	readonly running: readonly string[];
	readonly meanCpuPercent: number;
}

const shortCommand = (command: string): string => (command.length > 110 ? `${command.slice(0, 107)}...` : command);

/** Judges the facts. `ownPids` are the processes of this run (the harness and what it started): never counted against the machine. */
export const judge = (facts: PreflightFacts, policy: PreflightPolicy = DEFAULT_POLICY, ownPids: ReadonlySet<number> = new Set()): PreflightVerdict => {
	const reasons: string[] = [];
	const running: string[] = [];
	const loads = facts.cpuLoads;
	const mean = loads.length === 0 ? 0 : loads.reduce((sum, value) => sum + value, 0) / loads.length;
	const peak = loads.length === 0 ? 0 : Math.max(...loads);
	if (loads.length === 0) reasons.push("no CPU load sample could be taken");
	if (mean > policy.maxMeanCpuPercent) reasons.push(`the CPU is busy: mean ${mean.toFixed(1)} percent over ${loads.length} samples (limit ${policy.maxMeanCpuPercent})`);
	if (peak > policy.maxPeakCpuPercent) reasons.push(`the CPU peaks at ${peak.toFixed(0)} percent (limit ${policy.maxPeakCpuPercent})`);
	if (facts.onBattery === true) reasons.push("the machine is on battery power");
	for (const item of facts.busiest) {
		if (ownPids.has(item.pid) || item.cpuPercent < 3) continue;
		running.push(`${item.name} (pid ${item.pid}) ${item.cpuPercent.toFixed(0)} percent CPU${item.command === "" ? "" : `: ${shortCommand(item.command)}`}`);
	}
	for (const item of facts.processes) {
		if (ownPids.has(item.pid)) continue;
		const lower = item.name.toLowerCase();
		if (policy.refusedNames.includes(lower)) {
			reasons.push(`${item.name} (pid ${item.pid}) is running`);
			running.push(`${item.name} (pid ${item.pid})`);
		} else if (policy.refusedCommands.some((pattern) => pattern.test(item.command))) {
			reasons.push(`another test run or agent is running: pid ${item.pid} ${shortCommand(item.command)}`);
			running.push(`pid ${item.pid} ${shortCommand(item.command)}`);
		}
	}
	return { ok: reasons.length === 0, reasons, running: [...new Set(running)], meanCpuPercent: mean };
};

const SCRIPT = fileURLToPath(new URL("./preflight.ps1", import.meta.url));

export const collectFacts = async (samples = 5): Promise<PreflightFacts> => {
	const { stdout } = await promisify(execFile)("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-Samples", String(samples)], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
	const raw = JSON.parse(stdout) as { cpuLoads: number | number[]; busiest: BusyFact[] | BusyFact | null; processes: ProcessFact[] | ProcessFact | null; onBattery: boolean | null; cores: number };
	const list = <T>(value: T[] | T | null): T[] => (value === null ? [] : Array.isArray(value) ? value : [value]);
	return { cpuLoads: list(raw.cpuLoads), busiest: list(raw.busiest), processes: list(raw.processes).map((item) => ({ ...item, command: item.command ?? "" })), onBattery: raw.onBattery, cores: raw.cores };
};

/** Reads the machine and judges it. Throws `PreflightRefused` (naming the reasons and what runs) when the machine is not idle. */
export class PreflightRefused extends Error {
	readonly verdict: PreflightVerdict;
	constructor(verdict: PreflightVerdict) {
		super(`the machine is not idle: ${verdict.reasons.join("; ")}${verdict.running.length === 0 ? "" : `. Running: ${verdict.running.join(" | ")}`}`);
		this.name = "PreflightRefused";
		this.verdict = verdict;
	}
}

export const preflight = async (ownPids: ReadonlySet<number> = new Set(), policy: PreflightPolicy = DEFAULT_POLICY, read: () => Promise<PreflightFacts> = collectFacts): Promise<PreflightVerdict> => {
	const verdict = judge(await read(), policy, ownPids);
	if (!verdict.ok) throw new PreflightRefused(verdict);
	return verdict;
};
