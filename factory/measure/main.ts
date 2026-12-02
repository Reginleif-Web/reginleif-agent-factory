// `node measure/main.ts --out <dir> [--phases local,machine,gaps,restart,stop] [--scale 1] [--report-id <id>]`: the 28 test-program measurements
// (measure/program.ts). Exit codes: 0 done, 1 failed, 2 bad arguments, 3 watchdog, 5 the pre-flight refused (battery power, or another test or measurement run in progress; working load never refuses).
import { parseCliArgs, reportCliFailure, UsageError } from "../deploy/cli-args.ts";
import { PHASES, runProgram, type Phase } from "./program.ts";
import { PreflightRefused } from "./preflight.ts";

const USAGE = "usage: node measure/main.ts --out <dir> [--phases local,machine,gaps,restart,stop] [--scale <0.05..1>] [--report-id <id>]";

try {
	const { values } = parseCliArgs(process.argv.slice(2), { flags: { "--out": "value", "--phases": "value", "--scale": "value", "--report-id": "value" }, required: ["--out"] });
	const phases = (values["--phases"] ?? PHASES.join(",")).split(",").map((name) => name.trim()).filter(Boolean);
	for (const phase of phases) if (!(PHASES as readonly string[]).includes(phase)) throw new UsageError(`unknown phase ${phase}`);
	const scale = Number(values["--scale"] ?? "1");
	if (!Number.isFinite(scale) || scale <= 0 || scale > 1) throw new UsageError("--scale is a number above 0 and at most 1");
	const reportId = values["--report-id"] ?? `act-measurement-${new Date().toISOString().slice(0, 10)}`;
	try {
		const { values: results } = await runProgram({ out: values["--out"] as string, phases: phases as Phase[], scale, reportId });
		const bad = results.filter((result) => result.status === "violation");
		console.log(`DONE ${results.length} keys, ${results.filter((result) => result.status === "pending").length} pending, ${bad.length} violations${bad.length > 0 ? `: ${bad.map((result) => result.key).join(", ")}` : ""}`);
		process.exit(0);
	} catch (error) {
		if (error instanceof PreflightRefused) { console.error(`REFUSED ${error.message}`); process.exit(5); }
		if (String(error).includes("WATCHDOG")) { console.error(`WATCHDOG ${String(error)}`); process.exit(3); }
		console.error(`FAILED ${error instanceof Error ? error.stack : String(error)}`);
		process.exit(1);
	}
} catch (error) {
	reportCliFailure(error, "measure failed to start", USAGE);
}
