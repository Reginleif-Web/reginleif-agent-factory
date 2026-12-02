// `node measure/report-main.ts --out <dir> [--live <dir>] [--report-id <id>] [--banner <text>] [--to <file>]`: rebuilds the report from the sample and window files of a
// run (measure/main.ts), without starting a stack. With no samples every measured key is `pending` and only the owner values are set: that is the
// draft written when the pre-flight refused to start. `--live <dir>` merges the saved runs of the live driver (measure/live/main.ts, `<dir>/runs`) into
// the inputs of the rules and adds the section about them (measure/live/merge.ts); the load the live runs ran under (`<dir>/preflight.jsonl`, `<dir>/load.jsonl`,
// written by the run's watcher) closes that section. `--live` takes several folders, comma-separated, a later one winning for the same run id; a folder may end in
// `#R1+R2` to take only those runs from it (readLiveResultsOf). `--to` defaults to docs/reports/act-measurement.md.
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseCliArgs, reportCliFailure } from "../deploy/cli-args.ts";
import { parseWorkerSettings } from "../worker/settings.ts";
import { liveDirsOf, liveLoadLines, liveSamples, liveSection, readLiveResultsOf } from "./live/merge.ts";
import { buildInputs } from "./program.ts";
import { REPORT_PATH, renderReport } from "./report.ts";
import { computeValues } from "./rules.ts";

const USAGE = "usage: node measure/report-main.ts --out <dir> [--live <dir>] [--report-id <id>] [--banner <text>] [--to <file>]";

try {
	const { values } = parseCliArgs(process.argv.slice(2), { flags: { "--out": "value", "--live": "value", "--report-id": "value", "--banner": "value", "--to": "value" }, required: ["--out"] });
	const out = resolve(values["--out"] as string);
	const files = { samples: join(out, "samples.jsonl"), windows: join(out, "windows.jsonl"), findings: join(out, "findings.log"), loads: join(out, "loads.jsonl"), preflight: join(out, "preflight.jsonl") };
	const worker = parseWorkerSettings({ machineId: "m", name: "n", api: { baseUrl: "http://127.0.0.1:1" }, temporal: { address: "x:1", tls: null }, credentials: {}, rafHomes: [out], worktreesRoot: out, repositories: [{ url: "u", path: out, remotes: {} }] });
	const measured = buildInputs(files, join(homedir(), ".raf", "factory"), { heartbeatMs: worker.heartbeatMs, monitorPollMs: worker.monitorPollMs, checkHeartbeatMs: worker.checkHeartbeatMs, checkTimeoutSeconds: worker.checkTimeoutSeconds });
	const liveSpec = values["--live"] as string | undefined;
	const liveResults = liveSpec === undefined ? [] : readLiveResultsOf(liveSpec);
	if (liveSpec !== undefined && liveResults.length === 0) throw new Error(`no saved live run in ${liveSpec}`);
	const inputs = liveSpec === undefined ? measured : { ...measured, live: liveSamples(liveResults) };
	const results = computeValues(inputs);
	const text = renderReport({
		reportId: values["--report-id"] ?? "act-measurement-draft", values: results, inputs, files, stack: { postgres: "16", temporalNamespace: "af-measure" },
		...(values["--banner"] === undefined ? {} : { banner: values["--banner"] }),
		...(liveSpec === undefined ? {} : { liveLines: liveSection(liveResults, liveDirsOf(liveSpec).flatMap((dir) => liveLoadLines(dir))) }),
	});
	writeFileSync(values["--to"] ?? REPORT_PATH, text);
	console.log(`report written: ${results.length} keys`);
} catch (error) {
	reportCliFailure(error, "report failed", USAGE);
}
