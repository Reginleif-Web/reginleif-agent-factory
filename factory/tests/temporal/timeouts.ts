// Activity timeouts of the workflow tests. A timeout of an activity is wall-clock time of the machine that runs the test, while
// the test's fake activities do real work under it (a database read, a workflow query that replays the history) and the
// machine may be loaded by other runs. A bound of a few seconds (7 s was used) made a test depend on the load: a call slower
// than the bound failed after its retries and BLOCKED the task with kind `execution` (task-lifecycle.test.ts, "a machine call
// that takes far longer ..."; the full run at heavy load failed "awaiting approval: not reached" this way after 1410 s of polling).
//
// No test of the files that use this waits for a timeout of its own to pass, so the bounds are far above any load: a call that
// is slow is waited for, and a call that hangs is released by the test's own gate or cancel, never by a clock.
import { ACTIVITIES, settingKey, type ActivityName } from "../../control/activity-catalog.ts";

/**
 * The workflow task timeout the test workflow starts with, seconds. Source: Temporal's documented maximum for a workflow task
 * (60 s); the time-skipping test server accepted it in the runs of these files. Production keeps the server default of 10 s (WORKFLOW_TASK_TIMEOUT_SECONDS); only a test
 * whose workflow tasks replay on a loaded machine raises it.
 */
export const TEST_WORKFLOW_TASK_TIMEOUT_SECONDS = 60;

/** A local activity runs inside a workflow task, so its start-to-close stays below the workflow task timeout (activity-catalog.ts, D28): a fifth below it. */
export const TEST_LOCAL_SECONDS = (TEST_WORKFLOW_TASK_TIMEOUT_SECONDS * 4) / 5;

/** A machine call (S, Q, H, C): one hour of the server's clock, which a test passes only by skipping time. */
export const TEST_MACHINE_SECONDS = 3600;

/** Every `act.*` setting of the catalog: local activities below the test's workflow task timeout, machine and gpu ones far above any load. */
export const testTimeouts = (): Record<string, number> => {
	const timeouts: Record<string, number> = {};
	for (const name of Object.keys(ACTIVITIES) as ActivityName[]) {
		const { place, kinds } = ACTIVITIES[name];
		for (const kind of kinds) timeouts[settingKey(name, kind)] = place === "local" ? TEST_LOCAL_SECONDS : TEST_MACHINE_SECONDS;
	}
	return timeouts;
};

/** Writes `testTimeouts()` through a repo's settings (the loop each workflow test file had, with the wall-clock bound 7 s). */
export const seedTestTimeouts = async (settings: { set(key: string, value: number, actor: null): Promise<unknown> }): Promise<void> => {
	for (const [key, value] of Object.entries(testTimeouts())) await settings.set(key, value, null);
};
