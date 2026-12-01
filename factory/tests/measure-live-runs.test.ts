// The 12 runs as data: counts per role, the model source, the one stop-injected run, short invented prompts without private data.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LIVE_RUNS, RUN_IDS, selectRuns } from "../measure/live/runs.ts";
import { ACTIVITY_FAMILIES } from "../measure/live/types.ts";

describe("live runs", () => {
	it("are the 12 runs of the plan", () => {
		assert.deepEqual(RUN_IDS, ["I1", "I2", "I3", "I4", "R1", "R2", "S1", "P1", "C1", "C2", "C3", "C4"]);
		const count = (role: string) => LIVE_RUNS.filter((run) => run.role === role).length;
		assert.deepEqual([count("implement"), count("review"), count("settle"), count("plan"), count("chief_engineer")], [4, 2, 1, 1, 4]);
	});

	it("take the cheap model for every role but the chief engineer, whose model comes from an argument", () => {
		for (const run of LIVE_RUNS) assert.equal(run.modelFrom, run.role === "chief_engineer" ? "engineer" : "haiku", run.id);
	});

	it("inject a stop into I4 alone, about 20 s in", () => {
		assert.deepEqual(LIVE_RUNS.filter((run) => run.stopAfterSeconds !== null).map((run) => [run.id, run.stopAfterSeconds]), [["I4", 20]]);
	});

	it("name the activity families they feed, and only known ones", () => {
		for (const run of LIVE_RUNS) {
			assert.ok(run.families.length > 0, run.id);
			for (const family of run.families) assert.ok(ACTIVITY_FAMILIES.includes(family), `${run.id} ${family}`);
		}
		assert.deepEqual(LIVE_RUNS.filter((run) => run.families.includes("AskChiefEngineer")).map((run) => run.id), ["C1", "C2"]);
		assert.deepEqual(LIVE_RUNS.filter((run) => run.families.includes("AnswerBlock")).map((run) => run.id), ["C3", "C4"]);
		assert.deepEqual(LIVE_RUNS.filter((run) => run.families.includes("StopExecution")).map((run) => run.id), ["I4"]);
	});

	it("have short ASCII prompts that name no private data", () => {
		for (const run of LIVE_RUNS) {
			assert.ok(run.prompt.length > 20 && run.prompt.length < 500, run.id);
			assert.match(run.prompt, /^[\x20-\x7e]+$/u, run.id);
			assert.doesNotMatch(run.prompt, /@|[A-Za-z]:[\\/]|https?:|password|token|secret/iu, run.id);
		}
		assert.match(LIVE_RUNS[0]?.prompt as string, /add\(a, b\).*calc\.js.*calc\.test\.js/u);
	});

	it("are selected by id, in the order of the data, with or without the engineer runs", () => {
		assert.deepEqual(selectRuns(["S1", "I2"]).map((run) => run.id), ["I2", "S1"]);
		assert.equal(selectRuns(null, true).length, 8);
		assert.throws(() => selectRuns(["Z9"]), /unknown run id: Z9/u);
	});
});
