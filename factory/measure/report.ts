// The report of the measuring phase (docs/reports/act-measurement.md): for every start-required key its value, status, rule, sample
// count, statistic, regime and the formula with its numbers, then the sample statistics idle against busy, the findings of the run and
// the stand-ins it used. It is written from the rules' results and the sample files only, so it can be rebuilt without a measuring run.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { fileURLToPath } from "node:url";
import type { KeyResult, MeasuredInputs } from "./rules.ts";
import { OWNER_SOURCE, OWNER_SOURCE_DEC2, sourceOf } from "./rules.ts";
import { readSamples, type Sample } from "./samples.ts";
import { summarize } from "./stats.ts";
import { readWindows, secondsInWindows, type Window } from "./windows.ts";
import { readLoads, type CaseLoad } from "./case-load.ts";
import type { BackgroundLoad } from "./preflight.ts";

/** Where the report lives: the repository's docs folder, next to the other measurement reports. */
export const REPORT_PATH = fileURLToPath(new URL("../../docs/reports/act-measurement.md", import.meta.url));

const num = (x: number): string => (Number.isInteger(x) ? String(x) : x.toFixed(3));
const cell = (text: string): string => text.replaceAll("|", "/").replaceAll("\n", " ");

const statLine = (values: readonly number[]): string => {
	if (values.length === 0) return "no samples";
	const s = summarize(values);
	return `n ${s.n}; median ${num(s.median)} s; p95 ${num(s.p95)} s; p99 ${num(s.p99)} s; max ${num(s.max)} s`;
};

export interface ReportInput {
	readonly reportId: string;
	readonly values: readonly KeyResult[];
	readonly inputs: MeasuredInputs;
	readonly files: { readonly samples: string; readonly windows: string; readonly findings: string; readonly loads?: string; readonly preflight?: string };
	readonly stack: { readonly postgres: string; readonly temporalNamespace: string };
	readonly now?: Date;
	/** A paragraph under the title: used by a draft written before the measurement could run. */
	readonly banner?: string;
	/** The section about the live runs (measure/live/merge.ts `liveSection`); absent when no live run is merged. */
	readonly liveLines?: readonly string[];
}

/** A case whose slowest sample is more than this many times its median is listed with the load it ran under. */
export const SPREAD_LIMIT = 3;

const topCell = (load: CaseLoad): string => (load.top.length === 0 ? "none" : load.top.map((item) => `${item.name} ${item.cpuPercent.toFixed(1)}%`).join(", "));

/** The load section: the machine at the start, the load of every case, and the cases with a large spread. */
const loadSection = (input: ReportInput, names: readonly string[], samples: readonly Sample[], windows: readonly Window[]): string[] => {
	const lines: string[] = ["## Machine load during the run", ""];
	lines.push("The measurements ran under the machine's normal working load, by the owner's decision (2 Dec): the timeouts must hold in real conditions, so an Android emulator, game engines and other agents' programs were not stopped. The pre-flight refused only battery power and another test or measurement run; background load was recorded, never a reason to refuse. The values above include this load; the margins of the rules R-* are applied on top of it.", "");
	const starts = input.files.preflight === undefined || !existsSync(input.files.preflight) ? [] : readFileSync(input.files.preflight, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as { at: string; background: BackgroundLoad });
	if (starts.length === 0) lines.push("No pre-flight record (the run skipped the pre-flight).", "");
	for (const start of starts) {
		const b = start.background;
		lines.push(`At start (${start.at}): ${b.cores} logical CPUs; CPU load samples ${b.cpuLoads.map((value) => value.toFixed(0)).join(", ")} percent (mean ${b.meanCpuPercent.toFixed(1)}, peak ${b.peakCpuPercent.toFixed(0)}). Programs open that load a machine: ${b.programs.length === 0 ? "none of the named ones" : b.programs.join(", ")}. Busiest processes: ${b.busyProcesses.length === 0 ? "none above 3 percent" : b.busyProcesses.join("; ")}.`, "");
	}
	const loads = input.files.loads === undefined ? [] : readLoads(input.files.loads);
	const loadOf = (label: string, regime: string): CaseLoad | undefined => loads.filter((record) => record.label === label && record.regime === regime).at(-1)?.load;
	if (loads.length > 0) {
		lines.push("Per case: the machine's CPU use over the case (mean and the highest 2-second reading; it includes this run's own processes and the busy-regime spinners), the mean use by processes outside this run, and the five busiest processes outside it (share of the whole machine; a process that started and ended inside the case is not seen). The Docker Desktop processes and `vmmemWSL` carry this run's own PostgreSQL and Temporal containers, so they are part of the measured stack and not background load.", "", "| Case | Regime | CPU mean | CPU max | Outside the run, mean | Busiest outside the run |", "|---|---|---|---|---|---|");
		for (const record of loads) lines.push(`| ${record.label} | ${record.regime} | ${record.load.cpuMeanPercent.toFixed(0)}% | ${record.load.cpuMaxPercent.toFixed(0)}% | ${record.load.otherMeanPercent.toFixed(1)}% | ${cell(topCell(record.load))} |`);
		lines.push("");
	}
	const spread: string[] = [];
	for (const name of names) {
		const kind = name === "MonitorExecution" || name === "RunAutomatedChecks" ? "gap" : "S";
		for (const regime of ["idle", "busy"] as const) {
			const seconds = secondsInWindows(samples, windows, name, kind, regime);
			if (seconds.length < 2) continue;
			const s = summarize(seconds);
			if (s.median > 0 && s.max / s.median > SPREAD_LIMIT) {
				const load = loadOf(name, regime);
				spread.push(`- ${name} ${kind === "gap" ? "heartbeat gap" : "S"}, ${regime}: max ${num(s.max)} s against median ${num(s.median)} s (${(s.max / s.median).toFixed(1)} times). ${load === undefined ? "No load record." : `Load of the case: CPU mean ${load.cpuMeanPercent.toFixed(0)}%, max ${load.cpuMaxPercent.toFixed(0)}%; busiest outside the run: ${topCell(load)}.`}`);
			}
		}
	}
	lines.push(`Cases with a large spread (slowest sample more than ${SPREAD_LIMIT} times the median):`, "");
	lines.push(...(spread.length === 0 ? ["None."] : spread), "");
	return lines;
};

export const renderReport = (input: ReportInput): string => {
	const samples: Sample[] = readSamples(input.files.samples);
	const windows = readWindows(input.files.windows);
	const counts: Record<string, number> = {};
	for (const result of input.values) counts[result.status] = (counts[result.status] ?? 0) + 1;
	const lines: string[] = [];
	lines.push("# Measurement of the start-required settings (package 11)", "");
	if (input.banner !== undefined) lines.push(input.banner, "");
	lines.push(`Report id: \`${input.reportId}\`. Every value written to the settings table carries the source \`${sourceOf({ ...input.values[0]!, status: "measured" }, input.reportId)}\` (measured or derived) or \`${OWNER_SOURCE}\` (an owner's choice), in the column \`settings.source\` (migration 0018).`, "");
	if (input.inputs.gateTimeoutMs !== undefined || input.inputs.gpuMaxSeconds !== undefined || input.inputs.maxRunSecondsCeiling !== undefined) {
		lines.push(`Owner decision of 2 Dec (source \`${OWNER_SOURCE_DEC2}\`): registry.gateTimeoutMs ${String(input.inputs.gateTimeoutMs)} ms, gpu.maxSeconds ${String(input.inputs.gpuMaxSeconds)} s, and the max_run_seconds ceiling ${String(input.inputs.maxRunSecondsCeiling)} s. The first two are settings rows with that source; the ceiling is a limit of the execution policy, not a settings row, and only sets act.MonitorExecution.S. The keys that depend on them (act.AskQuestionGate.S and .C, act.MonitorExecution.S, act.RunGpuJob.S and .H) are derived from them by the rules.`, "");
	}
	lines.push(`Machine: ${cpus().length} logical CPUs (${cpus()[0]?.model ?? "unknown"}), ${(totalmem() / 2 ** 30).toFixed(0)} GiB, ${process.platform}. Node ${process.version}. PostgreSQL ${input.stack.postgres}, the real Temporal server on wall-clock time (namespace \`${input.stack.temporalNamespace}\`), the real API, the real executor as its own process with real Git over a disposable repository of 2,000 files and a local bare remote, the stand-in agent under the real runner.`, "");
	lines.push(`Status counts: ${Object.entries(counts).map(([status, n]) => `${status} ${n}`).join(", ")}.`, "");
	lines.push("Regimes: `idle` is the run without added load; `busy` adds two processes that spin on one CPU core each and a third that writes to the stack's PostgreSQL as fast as it can. The rules use the busy figures; idle ones are recorded below. Both regimes ran under the machine's normal working load (section Machine load during the run): the figures, and every value derived from them, include it.", "");

	lines.push("## Values", "", "| Key | Value | Status | Rule | n | Statistic | Regime | How |", "|---|---|---|---|---|---|---|---|");
	for (const result of input.values) {
		const how = result.blockedBy === undefined ? result.detail : `${result.detail} BLOCKED: ${result.blockedBy}`;
		lines.push(`| \`${result.key}\` | ${result.value === null ? "-" : `\`${String(result.value)}\``} | ${result.status} | ${result.rule} | ${result.n} | ${cell(result.statistic)} | ${result.regime} | ${cell(how)} |`);
	}
	lines.push("");

	const pending = input.values.filter((result) => result.status === "pending" || result.status === "violation");
	lines.push("## Not written yet", "");
	if (pending.length === 0) lines.push("Every key has a value.", "");
	else {
		lines.push("The Control Worker refuses to start while any of these is unset, and says which. They are not written.", "");
		for (const result of pending) lines.push(`- \`${result.key}\` (${result.status}): ${result.blockedBy ?? result.detail}`);
		lines.push("");
	}

	lines.push("## Samples, idle against busy", "", "Seconds, taken inside the window of the case that measures the activity (the setup calls of other cases are not counted).", "", "| Metric | Idle | Busy |", "|---|---|---|");
	const names = [...new Set(windows.map((window) => window.case))];
	for (const name of names) {
		const kind = name === "MonitorExecution" || name === "RunAutomatedChecks" ? "gap" : "S";
		lines.push(`| ${name} ${kind === "gap" ? "heartbeat gap" : "S"} | ${statLine(secondsInWindows(samples, windows, name, kind, "idle"))} | ${statLine(secondsInWindows(samples, windows, name, kind, "busy"))} |`);
	}
	const flat = (key: string, kind: Sample["kind"], regime: Sample["regime"]): number[] => samples.filter((sample) => sample.key === key && sample.kind === kind && sample.regime === regime).map((sample) => sample.seconds);
	for (const [label, key, kind] of [["Worker heartbeat lateness at the API (arrival gap minus 1 s)", "liveness", "jitter"], ["Stop order to confirmation, activity path", "order:activity", "order"], ["Stop order to confirmation, heartbeat path", "order:heartbeat", "order"], ["Worker restart to first poll", "restart", "restart"]] as const) {
		lines.push(`| ${label} | ${statLine(flat(key, kind, "idle"))} | ${statLine(flat(key, kind, "busy"))} |`);
	}
	lines.push("");

	lines.push(...loadSection(input, names, samples, windows));
	if (input.liveLines !== undefined) lines.push(...input.liveLines);

	lines.push("## Stand-ins and limits of this run", "");
	lines.push("- Artifact upload: the API has no handler for `POST /runs/{run_id}/artifacts` and `PUT /artifacts/{id}/content` (api.md lists them; `api/handlers` has none). UploadResults was timed against a stand-in that checksums the bytes and writes them to one file, so its S is without the server's own database work. Measure it again when the handlers exist.");
	lines.push("- StartAgentExecution and CollectResults are timed as whole activities through the real executor (the brief and run token from the API, the recovery lookup, the Git gate, the commit of the leftovers, the read of changes from real Git), with the stand-in agent behind the real runner and a model-free result. The one part of StartAgentExecution that world cannot time is the real Claude adapter's own start; S adds the live measurement of that call (rule R-S-machine+adapter), which double counts the stand-in's small start. A single whole-activity sample of the real Claude adapter needs paid runs (the live driver times adapter calls only, never an activity).");
	lines.push("- The pull request step of PublishArtifacts is not timed (it needs a real private GitHub repository); only the push to a local bare remote is.");
	lines.push("- RecordPrecedent writes through RegistryService and does not embed (the embedding is the API's background pass), so its S is a database write, not the embedder's 110 ms.");
	lines.push("- The stop-order phase calls the real stop effect (`createStopRunEffect`, `temporalStop`) in the driver's process against the real Control Worker process (which serves the workflow that carries the order to the machine) and the real executor; the relay's own outbox loop is not in the timing.");
	lines.push("- Heartbeat gaps are taken at the activity's own heartbeat call (the SDK offers no interceptor for it in this version); the SDK's throttle only spaces what it forwards, so the accepted gaps are at least these.");
	lines.push("- The Temporal server runs in a container: Q (queue wait) was recorded as observed only, from the server's scheduled time, and is not an input of any rule. R-Q uses the restart-to-first-poll time.");
	lines.push("");

	lines.push("## Findings of the run", "");
	const findings = existsSync(input.files.findings) ? readFileSync(input.files.findings, "utf8").split("\n").filter((line) => line.trim() !== "") : [];
	if (findings.length === 0) lines.push("None recorded.", "");
	else for (const line of findings) lines.push(`- ${line}`);
	lines.push("", `Sample file: \`${input.files.samples}\`. The sample and window files of one run hold everything above.`, "");
	return lines.join("\n");
};

export const writeReport = async (input: ReportInput & { out: string; path?: string }): Promise<void> => {
	const text = renderReport(input);
	writeFileSync(input.path ?? REPORT_PATH, text);
	writeFileSync(`${input.out}/values.json`, JSON.stringify(input.values, null, 2));
};
