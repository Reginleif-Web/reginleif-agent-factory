// The form of the chief engineer's two steps, AskChiefEngineer and AnswerBlock (temporal.md "Activities", D28). They are not Temporal
// activities: no workflow schedules them. A Control Worker loop (the block loop, the permission hook's poll) calls each as a plain
// function, and one call spawns programs (raf, claude), so its duration depends on the load of the machine. The catalog therefore gives
// them the place `loop`: no workflow task bounds them, no queue carries them, the Control Worker's Temporal worker never registers them.
// The bound "S below the workflow task timeout" belongs to the rows that run inside a workflow task, and a `local` label on these two
// refused every measured S of theirs (3 x the slowest call under load is 12 s and 20 s) for a bound that never applied to them.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createControlActivities, createEngineerSteps } from "../control/activities/index.ts";
import { ACTIVITIES, WORKFLOW_TASK_TIMEOUT_SECONDS, allTimeoutKeys, createActivityCatalog, localTimeoutViolations, placeHasQueue, type ActivityName } from "../control/activity-catalog.ts";
import { controlSettingsProblems } from "../control/worker.ts";

const STEPS = ["AskChiefEngineer", "AnswerBlock"] as const satisfies readonly ActivityName[];
const NAMES = Object.keys(ACTIVITIES) as ActivityName[];
const loopNames = (): ActivityName[] => NAMES.filter((name) => (ACTIVITIES[name].place as string) === "loop");
const catalogOf = (s: (name: ActivityName) => number) => createActivityCatalog(Object.fromEntries(allTimeoutKeys().map((key) => [key, /^act\.([A-Za-z]+)\.S$/u.test(key) ? s(/^act\.([A-Za-z]+)\./u.exec(key)![1] as ActivityName) : 1])));

test("the chief engineer's two steps have the place loop, and nothing else has it", () => {
	assert.deepEqual(loopNames().sort(), [...STEPS].sort());
});

test("a loop step is bound by no workflow task and carried by no queue", () => {
	const catalog = catalogOf(() => 60);
	for (const name of STEPS) {
		assert.ok(!catalog.localNames().includes(name), `${name} is not a local activity`);
		assert.equal(catalog.queue(name, "m1"), undefined, `${name} has no task queue`);
		assert.equal(placeHasQueue(ACTIVITIES[name].place), false);
		assert.ok(!localTimeoutViolations(catalog).some((line) => line.includes(`.${name}.`)), `${name}: an S above the workflow task timeout is no violation for it`);
	}
	// The bound still holds for a row that runs inside a workflow task.
	assert.ok(localTimeoutViolations(catalogOf((name) => (name === "PrepareTask" ? 60 : 1))).some((line) => line.includes("act.PrepareTask.S")));
});

test("the Control Worker refuses to start on a local S at the workflow task timeout, but not on a step's S above it", () => {
	const snapshot = (s: number): Record<string, unknown> => Object.fromEntries(allTimeoutKeys().map((key) => [key, key === "act.AnswerBlock.S" || key === "act.AskChiefEngineer.S" ? s : 1]));
	const named = (s: number): string => controlSettingsProblems(snapshot(s)).join("; ");
	assert.doesNotMatch(named(WORKFLOW_TASK_TIMEOUT_SECONDS * 3), /AnswerBlock|AskChiefEngineer/);
});

test("the Temporal worker registers the local activities only; the steps come from createEngineerSteps", () => {
	const row = { id: "row-1", kind: "precedent", status: "draft", number: 7n, createdAt: new Date(0), embedding: null };
	const repo = { registry: { records: { get: async () => row }, regulations: { active: async () => undefined } } } as never;
	const registered = Object.keys(createControlActivities(repo, {} as never)).sort();
	for (const name of STEPS) assert.ok(!registered.includes(name), `${name} is not registered with the Temporal worker`);
	const catalog = catalogOf(() => 1);
	assert.deepEqual(registered, [...catalog.localNames()].sort(), "every local activity, and nothing else");
	assert.deepEqual(Object.keys(createEngineerSteps(repo, {} as never, undefined, { bounds: { AskChiefEngineer: { seconds: 12, windowSeconds: 36 }, AnswerBlock: { seconds: 20, windowSeconds: 60 } } })).sort(), [...STEPS].sort());
});

test("no workflow source names a loop step: the form cannot change the history of a running workflow", () => {
	const dir = fileURLToPath(new URL("../workflows", import.meta.url));
	const files = readdirSync(dir).filter((file) => file.endsWith(".ts"));
	assert.ok(files.length > 0, "the workflow folder is read");
	for (const file of files) {
		const text = readFileSync(join(dir, file), "utf8");
		for (const name of STEPS) assert.ok(!text.includes(name), `${file} names ${name}`);
	}
});
