// The activity timeouts of the lifecycle test files are not a wall-clock bound a loaded machine can exceed (tests/temporal/timeouts.ts).
// Failure this guards: the full run at heavy load failed task-lifecycle "awaiting approval: not reached", the task BLOCKED `execution`,
// because every act.* timeout was 7 s of real time while the fake machine activities do real work (a database read, a workflow query on
// a worker without cache) under it; a call over 7 s ended its retries (schedule-to-close) and blocked the task.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ACTIVITIES, WORKFLOW_TASK_TIMEOUT_SECONDS, createActivityCatalog, invalidTimeoutKeys, localTimeoutViolations, settingKey, type ActivityName } from "../control/activity-catalog.ts";
import { TEST_LOCAL_SECONDS, TEST_MACHINE_SECONDS, TEST_WORKFLOW_TASK_TIMEOUT_SECONDS, testTimeouts } from "./temporal/timeouts.ts";

// The lifecycle family: the files that start TaskWorkflow and poll its state while fake machine activities do real work.
const LIFECYCLE_FILES = ["task-lifecycle.test.ts", "task-offpath.test.ts", "task-outcomes.test.ts", "task-planning.test.ts"];

const read = (name: string): string => readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), "utf8");
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("workflow test timeouts", () => {
	it("every act.* key has a valid value, and a local activity stays below the workflow task timeout the tests start with", () => {
		const timeouts = testTimeouts();
		assert.deepEqual(invalidTimeoutKeys(timeouts), []);
		const catalog = createActivityCatalog(timeouts);
		assert.deepEqual(localTimeoutViolations(catalog, TEST_WORKFLOW_TASK_TIMEOUT_SECONDS), []);
		assert.ok(TEST_LOCAL_SECONDS < TEST_WORKFLOW_TASK_TIMEOUT_SECONDS);
		// The production bound is unchanged: the tests relax their own workflow task timeout, not the rule.
		assert.equal(WORKFLOW_TASK_TIMEOUT_SECONDS, 10);
	});

	it("a machine call's timeouts are far above the 7 s that a loaded machine exceeded", () => {
		const timeouts = testTimeouts();
		for (const name of Object.keys(ACTIVITIES) as ActivityName[]) {
			if (ACTIVITIES[name].place === "local") continue;
			for (const kind of ACTIVITIES[name].kinds) assert.equal(timeouts[settingKey(name, kind)], TEST_MACHINE_SECONDS, `${name} ${kind}`);
		}
		assert.ok(TEST_MACHINE_SECONDS >= 600);
	});

	for (const file of LIFECYCLE_FILES) {
		it(`${file} takes its timeouts and its workflow task timeout from tests/temporal/timeouts.ts`, () => {
			const text = code(read(file));
			assert.ok(!/allTimeoutKeys\(\)/.test(text), "seed the act.* settings with seedTestTimeouts, not a literal loop over allTimeoutKeys()");
			assert.ok(/seedTestTimeouts\(/.test(text), "no seedTestTimeouts call");
			const starts = text.match(/workflow\.start\("TaskWorkflow"[^;]*;/g) ?? [];
			assert.ok(starts.length > 0, "no TaskWorkflow start found");
			for (const start of starts) assert.ok(start.includes("workflowTaskTimeout") && start.includes("TEST_WORKFLOW_TASK_TIMEOUT_SECONDS"), start);
		});
	}
});
