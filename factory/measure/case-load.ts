// The load a measured case ran under. The measurements run under the machine's normal working load (an emulator, an editor, other agents'
// programs may be open), so every case records what else used the CPU while it ran: the machine's CPU mean and peak over the case
// (os.cpus() read every few seconds, a negligible cost), the part of it that is not this run's own process tree, and the five busiest
// processes outside the run (the difference of two snapshots of each process's accumulated CPU time, taken before the first and after the last
// sample of the case, so nothing is polled while the timed calls run). A process that started and ended inside the case is not in the snapshots.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileHiddenAsync } from "../process-hygiene/hidden-process.ts";
import type { Regime } from "./samples.ts";

export interface ProcEntry {
	readonly pid: number;
	readonly ppid: number;
	readonly name: string;
	/** CPU seconds the process has used since it started. */
	readonly cpuSeconds: number;
	readonly command: string;
}
export interface ProcSnapshot {
	readonly atMs: number;
	readonly procs: readonly ProcEntry[];
}
export interface CpuTimes {
	readonly idle: number;
	readonly total: number;
}
export interface TopProcess {
	readonly name: string;
	readonly pid: number;
	/** Share of the whole machine (all logical CPUs) during the case, in percent. */
	readonly cpuPercent: number;
	readonly command: string;
}
export interface CaseLoad {
	readonly cpuMeanPercent: number;
	readonly cpuMaxPercent: number;
	readonly cpuSamples: number;
	/** The machine's mean CPU use by processes outside this run's tree. */
	readonly otherMeanPercent: number;
	readonly top: readonly TopProcess[];
}

/** The pids of `rootPid` and everything below it in either snapshot, plus `extra`. */
export const ownTree = (snapshots: readonly ProcSnapshot[], rootPid: number, extra: Iterable<number> = []): Set<number> => {
	const own = new Set<number>([rootPid, ...extra]);
	const entries = snapshots.flatMap((snapshot) => snapshot.procs);
	for (let grew = true; grew;) {
		grew = false;
		for (const entry of entries) if (!own.has(entry.pid) && own.has(entry.ppid)) { own.add(entry.pid); grew = true; }
	}
	return own;
};

/** The busiest processes outside `own` between two snapshots, and the whole outside CPU use in percent of the machine. */
export const topProcesses = (before: ProcSnapshot, after: ProcSnapshot, cores: number, own: ReadonlySet<number>, count = 5): { top: TopProcess[]; otherPercent: number } => {
	const seconds = Math.max((after.atMs - before.atMs) / 1000, 0.001);
	const was = new Map(before.procs.map((entry) => [`${entry.pid}:${entry.name}`, entry.cpuSeconds]));
	const used: TopProcess[] = [];
	for (const entry of after.procs) {
		// Pid 0 is the System Idle Process: the CPU's idle time, not a program that uses it.
		if (own.has(entry.pid) || entry.pid === 0) continue;
		const delta = entry.cpuSeconds - (was.get(`${entry.pid}:${entry.name}`) ?? 0);
		if (delta <= 0) continue;
		used.push({ name: entry.name, pid: entry.pid, cpuPercent: (delta / seconds / cores) * 100, command: entry.command });
	}
	used.sort((a, b) => b.cpuPercent - a.cpuPercent);
	return { top: used.slice(0, count), otherPercent: used.reduce((sum, item) => sum + item.cpuPercent, 0) };
};

export interface MeterDeps {
	cpuTimes(): CpuTimes;
	procs(): Promise<ProcSnapshot>;
	cores: number;
	rootPid: number;
	/** Pids that belong to this run although they are not below `rootPid` in the process table. */
	extraOwn?: () => Iterable<number>;
}

export interface CaseLoadMeter {
	/** Takes the first readings; the case starts after it. */
	start(): Promise<void>;
	/** Takes one CPU reading (the production wrapper calls it every few seconds). */
	sample(): void;
	/** Takes the last readings and returns the load of the case. */
	finish(): Promise<CaseLoad>;
}

const busyPercent = (from: CpuTimes, to: CpuTimes): number => (to.total - from.total <= 0 ? 0 : (1 - (to.idle - from.idle) / (to.total - from.total)) * 100);

export const createCaseLoadMeter = (deps: MeterDeps): CaseLoadMeter => {
	let first: CpuTimes | undefined;
	let last: CpuTimes | undefined;
	let before: ProcSnapshot | undefined;
	let peak = 0;
	let samples = 0;
	const read = (): void => {
		const now = deps.cpuTimes();
		if (last !== undefined) { peak = Math.max(peak, busyPercent(last, now)); samples += 1; }
		last = now;
	};
	return {
		async start() {
			first = deps.cpuTimes();
			last = first;
			before = await deps.procs();
		},
		sample: read,
		async finish() {
			if (first === undefined || before === undefined) throw new Error("the load meter was not started");
			read();
			const after = await deps.procs();
			const mean = busyPercent(first, last as CpuTimes);
			const own = ownTree([before, after], deps.rootPid, deps.extraOwn?.() ?? []);
			const { top, otherPercent } = topProcesses(before, after, deps.cores, own);
			return { cpuMeanPercent: mean, cpuMaxPercent: Math.max(peak, samples === 0 ? mean : 0), cpuSamples: samples, otherMeanPercent: otherPercent, top };
		},
	};
};

const SCRIPT = fileURLToPath(new URL("./procs.ps1", import.meta.url));

export const cpuTimesNow = (): CpuTimes => {
	let idle = 0;
	let total = 0;
	for (const cpu of cpus()) {
		idle += cpu.times.idle;
		total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
	}
	return { idle, total };
};

export const readProcSnapshot = async (): Promise<ProcSnapshot> => {
	const { stdout } = await execFileHiddenAsync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
	const parsed = JSON.parse(stdout) as ProcEntry | ProcEntry[];
	return { atMs: Date.now(), procs: Array.isArray(parsed) ? parsed : [parsed] };
};

/** One line of `loads.jsonl`: the load a case (or a phase part) ran under. */
export interface LoadRecord {
	readonly label: string;
	readonly regime: Regime;
	readonly from: string;
	readonly to: string;
	readonly load: CaseLoad;
}
export const recordLoad = (file: string, record: LoadRecord): void => {
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, `${JSON.stringify(record)}\n`);
};
export const readLoads = (file: string): LoadRecord[] =>
	existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as LoadRecord) : [];

export const CPU_SAMPLE_MS = 2000;

/** The meter of a real case: this process is the root of the run's tree, a reading every `CPU_SAMPLE_MS`. */
export const startCaseLoad = async (extraOwn: () => Iterable<number> = () => []): Promise<{ finish(): Promise<CaseLoad> }> => {
	const meter = createCaseLoadMeter({ cpuTimes: cpuTimesNow, procs: readProcSnapshot, cores: cpus().length, rootPid: process.pid, extraOwn });
	await meter.start();
	const timer = setInterval(() => meter.sample(), CPU_SAMPLE_MS);
	let result: Promise<CaseLoad> | undefined;
	// Finishing twice returns the first answer, so a cleanup after a failed case can finish it again safely.
	return { finish: () => { clearInterval(timer); result ??= meter.finish(); return result; } };
};
