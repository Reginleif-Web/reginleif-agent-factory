// A workflow of the tests only: it calls one machine activity by name on a queue, as the task workflow does, so that the executor's
// workers are exercised through Temporal (queue names, failure types) and not by a direct call.
import { proxyActivities } from "@temporalio/workflow";

export async function callMachine(queue: string, name: string, input: unknown): Promise<unknown> {
	// scheduleToStartTimeout: a call that nobody serves (a wrong queue name) must fail, not wait for ever. The executor starts polling within
	// about a second of `runExecutor` (a whole test takes 2 s), so 10 s is a failure bound, not a wait; it runs in real time (the test server
	// does not skip it).
	const activities = proxyActivities<Record<string, (value: unknown) => Promise<unknown>>>({ taskQueue: queue, scheduleToStartTimeout: "10 seconds", startToCloseTimeout: "60 seconds", retry: { maximumAttempts: 1 } });
	const call = activities[name];
	if (call === undefined) throw new Error(`no activity ${name}`);
	return call(input);
}
