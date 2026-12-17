// `node measure/main.ts --out <dir> [--phases local,machine,gaps,restart,stop] [--scale 1] [--report-id <id>] [--report <file>]`: the 28 test-program
// measurements (measure/program.ts). The report goes to `<out>/act-measurement.md` unless `--report` names a file: a real run passes
// `--report docs/reports/act-measurement.md`, so a trial run never replaces the committed report.
// Exit codes: 0 done, 1 failed, 2 bad arguments, 3 watchdog, 5 the pre-flight refused (battery power, or another test or measurement run in progress; working load never refuses).
import { reportCliFailure } from "../deploy/cli-args.ts";
import { MEASURE_USAGE, parseMeasureArgs } from "./args.ts";
import { runProgram } from "./program.ts";
import { PreflightRefused } from "./preflight.ts";

try {
	const options = parseMeasureArgs(process.argv.slice(2));
	try {
		const { values: results } = await runProgram(options);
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
	reportCliFailure(error, "measure failed to start", MEASURE_USAGE);
}
