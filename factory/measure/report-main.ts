// `node measure/report-main.ts --out <dir> [--report-id <id>] [--banner <text>] [--to <file>]`: rebuilds the report from the sample and window files of a
// run (measure/main.ts), without starting a stack. With no samples every measured key is `pending` and only the owner values are set: that is the
// draft written when the pre-flight refused to start. `--to` defaults to docs/reports/act-measurement.md.
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseCliArgs, reportCliFailure } from "../deploy/cli-args.ts";
import { parseWorkerSettings } from "../worker/settings.ts";
import { buildInputs } from "./program.ts";
import { REPORT_PATH, renderReport } from "./report.ts";
import { computeValues } from "./rules.ts";

try {
	const { values } = parseCliArgs(process.argv.slice(2), { flags: { "--out": "value", "--report-id": "value", "--banner": "value", "--to": "value" }, required: ["--out"] });
	const out = resolve(values["--out"] as string);
	const files = { samples: join(out, "samples.jsonl"), windows: join(out, "windows.jsonl"), findings: join(out, "findings.log"), loads: join(out, "loads.jsonl"), preflight: join(out, "preflight.jsonl") };
	const worker = parseWorkerSettings({ machineId: "m", name: "n", api: { baseUrl: "http://127.0.0.1:1" }, temporal: { address: "x:1", tls: null }, credentials: {}, rafHomes: [out], worktreesRoot: out, repositories: [{ url: "u", path: out, remotes: {} }] });
	const inputs = buildInputs(files, join(homedir(), ".raf", "factory"), { heartbeatMs: worker.heartbeatMs, monitorPollMs: worker.monitorPollMs, checkHeartbeatMs: worker.checkHeartbeatMs, checkTimeoutSeconds: worker.checkTimeoutSeconds });
	const results = computeValues(inputs);
	const text = renderReport({ reportId: values["--report-id"] ?? "act-measurement-draft", values: results, inputs, files, stack: { postgres: "16", temporalNamespace: "af-measure" }, ...(values["--banner"] === undefined ? {} : { banner: values["--banner"] }) });
	writeFileSync(values["--to"] ?? REPORT_PATH, text);
	console.log(`report written: ${results.length} keys`);
} catch (error) {
	reportCliFailure(error, "report failed", "usage: node measure/report-main.ts --out <dir> [--report-id <id>] [--banner <text>] [--to <file>]");
}
