// The report of the measuring phase (docs/reports/act-measurement.md): for every start-required key its value, status, rule, sample
// count, statistic, regime and the formula with its numbers, then the sample statistics idle against busy, the findings of the run and
// the stand-ins it used. It is written from the rules' results and the sample files only, so it can be rebuilt without a measuring run.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { fileURLToPath } from "node:url";
import type { KeyResult, MeasuredInputs } from "./rules.ts";
import { OWNER_SOURCE, sourceOf } from "./rules.ts";
import { readSamples, type Sample } from "./samples.ts";
import { summarize } from "./stats.ts";
import { readWindows, secondsInWindows } from "./windows.ts";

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
	readonly files: { readonly samples: string; readonly windows: string; readonly findings: string };
	readonly stack: { readonly postgres: string; readonly temporalNamespace: string };
	readonly now?: Date;
	/** A paragraph under the title: used by a draft written before the measurement could run. */
	readonly banner?: string;
}

export const renderReport = (input: ReportInput): string => {
	const samples: Sample[] = readSamples(input.files.samples);
	const windows = readWindows(input.files.windows);
	const counts: Record<string, number> = {};
	for (const result of input.values) counts[result.status] = (counts[result.status] ?? 0) + 1;
	const lines: string[] = [];
	lines.push("# Measurement of the start-required settings (package 11)", "");
	if (input.banner !== undefined) lines.push(input.banner, "");
	lines.push(`Report id: \`${input.reportId}\`. Every value written to the settings table carries the source \`${sourceOf({ ...input.values[0]!, status: "measured" }, input.reportId)}\` (measured or derived) or \`${OWNER_SOURCE}\` (an owner's choice), in the column \`settings.source\` (migration 0018).`, "");
	lines.push(`Machine: ${cpus().length} logical CPUs (${cpus()[0]?.model ?? "unknown"}), ${(totalmem() / 2 ** 30).toFixed(0)} GiB, ${process.platform}. Node ${process.version}. PostgreSQL ${input.stack.postgres}, the real Temporal server on wall-clock time (namespace \`${input.stack.temporalNamespace}\`), the real API, the real executor as its own process with real Git over a disposable repository of 2,000 files and a local bare remote, the stand-in agent under the real runner.`, "");
	lines.push(`Status counts: ${Object.entries(counts).map(([status, n]) => `${status} ${n}`).join(", ")}.`, "");
	lines.push("Regimes: `idle` is a quiet machine (the pre-flight refuses to start otherwise); `busy` adds two processes that spin on one CPU core each and a third that writes to the stack's PostgreSQL as fast as it can. The rules use the busy figures; idle ones are recorded below.", "");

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

	lines.push("## Stand-ins and limits of this run", "");
	lines.push("- Artifact upload: the API has no handler for `POST /runs/{run_id}/artifacts` and `PUT /artifacts/{id}/content` (api.md lists them; `api/handlers` has none). UploadResults was timed against a stand-in that checksums the bytes and writes them to one file, so its S is without the server's own database work. Measure it again when the handlers exist.");
	lines.push("- The pull request step of PublishArtifacts is not timed (it needs a real private GitHub repository); only the push to a local bare remote is.");
	lines.push("- RecordPrecedent and CaptureRegulationVersion are in the catalog and built by factories, but `createControlActivities` does not register them with the Control Worker; they were timed through the driver's own worker with the same factories. A workflow that calls them today would find no activity. RecordPrecedent writes through RegistryService and does not embed (the embedding is the API's background pass), so its S is a database write, not the embedder's 110 ms.");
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
