// The command line of `measure/main.ts`, parsed into the options of `runProgram` (program.ts). Kept apart from main.ts, which runs a
// whole measurement as soon as it is imported, so the parsing can be tested.
import { join, resolve } from "node:path";

import { parseCliArgs, UsageError } from "../deploy/cli-args.ts";
import { PHASES, type Phase, type ProgramOptions } from "./program.ts";

export const MEASURE_USAGE = "usage: node measure/main.ts --out <dir> [--phases local,machine,gaps,restart,stop] [--scale <0.05..1>] [--report-id <id>] [--report <file>] [--cases <name,name>]";

/** The report of a run goes into its own folder: only a deliberate `--report` (the real run's) may write the committed report. */
export const REPORT_FILE_NAME = "act-measurement.md";

export const parseMeasureArgs = (argv: readonly string[]): ProgramOptions => {
	const { values } = parseCliArgs(argv, { flags: { "--out": "value", "--phases": "value", "--scale": "value", "--report-id": "value", "--report": "value", "--cases": "value" }, required: ["--out"] });
	const phases = (values["--phases"] ?? PHASES.join(",")).split(",").map((name) => name.trim()).filter(Boolean);
	for (const phase of phases) if (!(PHASES as readonly string[]).includes(phase)) throw new UsageError(`unknown phase ${phase}`);
	const scale = Number(values["--scale"] ?? "1");
	if (!Number.isFinite(scale) || scale <= 0 || scale > 1) throw new UsageError("--scale is a number above 0 and at most 1");
	const out = values["--out"] as string;
	const cases = (values["--cases"] ?? "").split(",").map((name) => name.trim()).filter(Boolean);
	return {
		out,
		phases: phases as Phase[],
		...(cases.length === 0 ? {} : { cases }),
		scale,
		reportId: values["--report-id"] ?? `act-measurement-${new Date().toISOString().slice(0, 10)}`,
		reportPath: values["--report"] === undefined ? join(resolve(out), REPORT_FILE_NAME) : resolve(values["--report"]),
	};
};
