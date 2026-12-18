// The merge of the live driver's saved runs (`<out>/runs/<id>.json`) into the measurement report: which timed steps are samples of which
// activity (the `live` inputs of the rules, measure/rules.ts), and the report section about the runs (time, tokens, spread).
// Pure over RunResult records; reading is one folder read. A step is a sample only when it succeeded and its run finished: a failed or
// abandoned call is not a healthy one (the driver saves it with ok false), and a run that did not finish proves nothing about the others.
//   AdapterStart         `start` steps of the agent runs: the real adapter's own start call, ONE PART of StartAgentExecution (the worker's
//                        activity also fetches the brief, looks the run up and holds the worktree lock), so never a sample of it
//   (the `collect` steps time adapter.collectResult alone, a part of CollectResults, and are no sample of anything: the whole activity,
//    with the Git gate and the commit of the leftovers, is timed in the machine world, machine-cases.ts)
//   AskChiefEngineer     every step of the right-request runs    AnswerBlock     every step of the block-answer runs
//   chiefEngineerRunS    wall time of a whole engineer run (the 5 x max of it is `chiefEngineer.maxSeconds`)
// For an engineer run each step is one bounded call of the real activity (engineer-port.ts), so each is one sample of that activity.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { MeasuredInputs } from "../rules.ts";
import { SPREAD_LIMIT } from "../report.ts";
import { summarize } from "../stats.ts";
import { RUN_IDS } from "./runs.ts";
import type { RunResult } from "./types.ts";

export type LiveSamples = NonNullable<MeasuredInputs["live"]>;
type SampleName = keyof LiveSamples;
interface Entry {
	readonly runId: string;
	readonly seconds: number;
}

const SAMPLE_NAMES: readonly SampleName[] = ["AdapterStart", "AskChiefEngineer", "AnswerBlock", "chiefEngineerRunS"];

const num = (x: number): string => (Number.isInteger(x) ? String(x) : x.toFixed(3));

/** The runs saved in `<out>/runs`, in the order of the run ids of the plan; no folder is no runs. */
export function readLiveResults(outDir: string): RunResult[] {
	const dir = join(outDir, "runs");
	if (!existsSync(dir)) return [];
	const rank = (id: string): number => {
		const at = RUN_IDS.indexOf(id);
		return at === -1 ? RUN_IDS.length : at;
	};
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as RunResult)
		.sort((a, b) => rank(a.runId) - rank(b.runId) || a.runId.localeCompare(b.runId));
}

/**
 * The runs of several live folders as one set, for a rerun that replaces only the invalid runs of an earlier package. `spec` is a comma-separated list
 * of folders; a folder may end in `#R1+R2` to take only those runs from it (an earlier folder's runs that were rerun are left out that way, so a failed
 * rerun can never bring back the invalid one). A later folder wins over an earlier one for the same run id. A name after `#` that is no known run id is refused.
 */
export function readLiveResultsOf(spec: string): RunResult[] {
	const byId = new Map<string, RunResult>();
	for (const { dir, only } of parseLiveSpec(spec)) {
		for (const run of readLiveResults(dir)) {
			if (only === null || only.includes(run.runId)) byId.set(run.runId, run);
		}
	}
	const rank = (id: string): number => {
		const at = RUN_IDS.indexOf(id);
		return at === -1 ? RUN_IDS.length : at;
	};
	return [...byId.values()].sort((a, b) => rank(a.runId) - rank(b.runId) || a.runId.localeCompare(b.runId));
}

/** The folders (made absolute) and run selections a `--live` value names; refuses an empty selection or one with an unknown run id. */
export function parseLiveSpec(spec: string): { dir: string; only: string[] | null }[] {
	return spec.split(",").map((item) => item.trim()).filter((item) => item !== "").map((part) => {
		const at = part.indexOf("#");
		const only = at === -1 ? null : part.slice(at + 1).split("+").map((id) => id.trim()).filter((id) => id !== "");
		if (only !== null && (only.length === 0 || only.some((id) => !RUN_IDS.includes(id)))) throw new Error(`live folder "${part}": unknown or missing run ids (known: ${RUN_IDS.join(", ")})`);
		return { dir: resolve(at === -1 ? part : part.slice(0, at)), only };
	});
}

/** The folders a `--live` value names, without the run selections. */
export const liveDirsOf = (spec: string): string[] => parseLiveSpec(spec).map((part) => part.dir);

/** The samples with the run each came from. */
function sampleEntries(results: readonly RunResult[]): Map<SampleName, Entry[]> {
	const found = new Map<SampleName, Entry[]>();
	const add = (name: SampleName, runId: string, seconds: number): void => {
		const list = found.get(name) ?? [];
		list.push({ runId, seconds });
		found.set(name, list);
	};
	for (const run of results) {
		if (run.status !== "finished") continue;
		if (run.role === "chief_engineer") {
			add("chiefEngineerRunS", run.runId, run.wallSeconds);
			for (const step of run.steps) {
				if (step.ok && (step.family === "AskChiefEngineer" || step.family === "AnswerBlock")) add(step.family, run.runId, step.seconds);
			}
			continue;
		}
		for (const step of run.steps) {
			if (!step.ok) continue;
			if (step.kind === "start") add("AdapterStart", run.runId, step.seconds);
		}
	}
	return found;
}

/** The `live` inputs of the rules; a name with no sample is absent, so its keys stay pending with the reason. */
export function liveSamples(results: readonly RunResult[]): LiveSamples {
	const live: Partial<Record<SampleName, readonly number[]>> = {};
	for (const [name, entries] of sampleEntries(results)) live[name] = entries.map((entry) => entry.seconds);
	return live as LiveSamples;
}

interface LiveLoadRecord {
	readonly cpuPercent: number;
	readonly windows: number;
}

/**
 * The load the live runs ran under, from the two files the run's watcher writes in the live folder: `preflight.jsonl` (the background load at
 * the start, in the shape of the main run's pre-flight record) and `load.jsonl` (one line every few seconds: the machine's CPU use and the
 * number of console windows). No file is no statement (the section then says the load was not recorded).
 */
export function liveLoadLines(outDir: string): string[] {
	const read = <T>(name: string): T[] => {
		const file = join(outDir, name);
		return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as T) : [];
	};
	// A pre-flight that refused to start (`ok` false: another test run was in progress) started no run, so it is no load a run ran under.
	const starts = read<{ at: string; ok?: boolean; background: { cores: number; meanCpuPercent: number; peakCpuPercent: number; busyProcesses: readonly string[]; programs: readonly string[] } }>("preflight.jsonl").filter((start) => start.ok !== false);
	const loads = read<LiveLoadRecord>("load.jsonl");
	if (starts.length === 0 && loads.length === 0) return ["Load during the live runs: not recorded.", ""];
	const lines: string[] = [];
	for (const start of starts) {
		const b = start.background;
		lines.push(`Background load at the start of the live runs (${start.at}): ${b.cores} logical CPUs, CPU mean ${b.meanCpuPercent.toFixed(1)}%, peak ${b.peakCpuPercent.toFixed(0)}%. Programs open that load a machine: ${b.programs.length === 0 ? "none of the named ones" : b.programs.join(", ")}. Busiest processes: ${b.busyProcesses.length === 0 ? "none above 3 percent" : b.busyProcesses.join("; ")}.`, "");
	}
	if (loads.length > 0) {
		const cpu = loads.map((record) => record.cpuPercent);
		lines.push(`Machine CPU use over the live runs (the runs' own processes included): ${loads.length} readings, mean ${(cpu.reduce((a, b) => a + b, 0) / cpu.length).toFixed(1)}%, highest ${Math.max(...cpu).toFixed(0)}%; most console windows seen at once: ${Math.max(...loads.map((record) => record.windows))}.`, "");
	}
	return lines;
}

const figure =(value: number | undefined): string => (value === undefined ? "not recorded" : String(value));

/** The report section about the live runs. */
export function liveSection(results: readonly RunResult[], loadLines: readonly string[] = []): string[] {
	const lines: string[] = ["## Live runs", ""];
	if (results.length === 0) return [...lines, "No live run was saved.", ""];
	lines.push("Real Claude runs through the real adapter, the real `raf exec` runner and the real `claude` program, on an invented tiny repository; the chief engineer runs go through the real Control Worker steps over a disposable database. A step is a sample of its activity only when it succeeded and its run finished. Tokens are what the adapter reports; a figure it did not report is not counted as zero.", "");
	lines.push("| Run | Role | Model | Status | Wall s | Tokens in | Tokens out | Outcome |", "|---|---|---|---|---|---|---|---|");
	for (const run of results) {
		lines.push(`| ${run.runId} | ${run.role} | ${run.model} | ${run.status} | ${run.wallSeconds.toFixed(3)} | ${figure(run.usage?.tokensIn)} | ${figure(run.usage?.tokensOut)} | ${run.outcome ?? run.error?.replaceAll("|", "/").slice(0, 120) ?? "none"} |`);
	}
	lines.push("");

	const roles = [...new Set(results.map((run) => run.role))];
	lines.push("Tokens per role (sum of the figures the adapter gave; the count says how many runs gave one):", "");
	for (const role of roles) {
		const runs = results.filter((run) => run.role === role);
		const ins = runs.map((run) => run.usage?.tokensIn).filter((value): value is number => value !== undefined);
		const outs = runs.map((run) => run.usage?.tokensOut).filter((value): value is number => value !== undefined);
		const sum = (values: readonly number[]): string => (values.length === 0 ? "not recorded" : String(values.reduce((a, b) => a + b, 0)));
		lines.push(`- ${role}: ${runs.length} runs, input ${sum(ins)}, output ${sum(outs)} tokens (given by ${ins.length} and ${outs.length} of the runs).`);
	}
	lines.push("");

	const entries = sampleEntries(results);
	lines.push("Samples of the live activities, seconds:", "", "| Sample | n | Median | p95 | Max |", "|---|---|---|---|---|");
	const spread: string[] = [];
	for (const name of SAMPLE_NAMES) {
		const list = entries.get(name);
		if (list === undefined) {
			lines.push(`| ${name} | 0 | - | - | - |`);
			continue;
		}
		const s = summarize(list.map((entry) => entry.seconds));
		lines.push(`| ${name} | ${s.n} | ${num(s.median)} | ${num(s.p95)} | ${num(s.max)} |`);
		const slowest = list.reduce((a, b) => (b.seconds > a.seconds ? b : a));
		if (list.length >= 2 && s.median > 0 && s.max / s.median > SPREAD_LIMIT) {
			spread.push(`- ${name}: max ${num(s.max)} s against median ${num(s.median)} s (${(s.max / s.median).toFixed(1)} times); the slowest sample is from run ${slowest.runId}.`);
		}
	}
	lines.push("", `Live samples with a large spread (slowest more than ${SPREAD_LIMIT} times the median):`, "", ...(spread.length === 0 ? ["None."] : spread), "");
	lines.push(...loadLines);
	return lines;
}
