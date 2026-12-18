// The command line of `measure/main.ts`: a trial run must never overwrite the committed report (docs/reports/act-measurement.md),
// so the report goes next to the run's own files (`<out>/act-measurement.md`) unless `--report` names another file.
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { UsageError } from "../deploy/cli-args.ts";
import { PHASES, pickCases, unknownCases } from "../measure/program.ts";
import { REPORT_PATH } from "../measure/report.ts";
import { REPORT_FILE_NAME, parseMeasureArgs } from "../measure/args.ts";

describe("measure/main.ts command line", () => {
	it("the report follows --out when --report is not given, and is never the committed report", () => {
		const options = parseMeasureArgs(["--out", "trial-run"]);
		assert.equal(options.reportPath, join(resolve("trial-run"), REPORT_FILE_NAME));
		assert.notEqual(options.reportPath, REPORT_PATH);
	});

	it("--report names the report file, whatever --out is", () => {
		const options = parseMeasureArgs(["--out", "trial-run", "--report", "elsewhere/my-report.md"]);
		assert.equal(options.reportPath, resolve("elsewhere/my-report.md"));
	});

	it("--cases filters the local cases as well as the machine ones, and a name no phase knows is refused", () => {
		const local = [{ name: "SelectAgent" }, { name: "RequestReview" }, { name: "RecordRun" }];
		const machine = [{ name: "CheckBaseMerge" }, { name: "PrepareWorkspace" }];
		assert.deepEqual(pickCases(local, undefined).map((item) => item.name), ["SelectAgent", "RequestReview", "RecordRun"]);
		assert.deepEqual(pickCases(local, ["RequestReview", "CheckBaseMerge"]).map((item) => item.name), ["RequestReview"]);
		assert.deepEqual(pickCases(machine, ["RequestReview", "CheckBaseMerge"]).map((item) => item.name), ["CheckBaseMerge"]);
		assert.deepEqual(unknownCases([...local, ...machine], ["RequestReview", "CheckBaseMerge", "Nope"]), ["Nope"]);
	});

	it("the other options keep their defaults and their checks", () => {
		const options = parseMeasureArgs(["--out", "x", "--report-id", "id-1", "--scale", "0.5", "--phases", "local, machine"]);
		assert.deepEqual([options.reportId, options.scale, options.phases], ["id-1", 0.5, ["local", "machine"]]);
		assert.deepEqual(parseMeasureArgs(["--out", "x"]).phases, [...PHASES]);
		assert.throws(() => parseMeasureArgs(["--out", "x", "--phases", "nope"]), UsageError);
		assert.throws(() => parseMeasureArgs(["--out", "x", "--scale", "2"]), UsageError);
		assert.throws(() => parseMeasureArgs([]), UsageError);
	});
});
