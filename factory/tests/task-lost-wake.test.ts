// A wake that arrives while the check of a wait is running is never lost (temporal.md "Wake-ups", "A wake during the check").
// The check is an activity that reads PostgreSQL (ResolveDependencies, SelectAgent) and answers "wait"; a cause that commits after
// its read, and the Signal that follows, can reach the workflow before that answer does. The answer is then stale and the wake is
// the only thing that says so: the workflow must check again without another wake.
//
// How the race is produced without a sleep: the check is a local activity, held by the test. A local activity runs inside a
// workflow task, and the Signal is delivered to the workflow only in a workflow task; the worker's core completes the open task
// ("heartbeats" it) when a local activity outlives most of the task timeout, and the Signal comes in the next task while the activity
// still runs. The test polls the history until that task started, and only then lets the activity answer. The one wall-clock cost
// is that heartbeat (0.8 of WORKFLOW_TASK_TIMEOUT_SECONDS), which belongs to the worker and cannot be injected.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ApplicationFailure } from "@temporalio/activity";
import type { WorkflowHandle } from "@temporalio/client";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { CONTROL_QUEUE, taskWorkflowId } from "../control/workflow-client.ts";
import { stateQuery, wakeSignal } from "../workflows/task.ts";
import { initialState, type TaskState } from "../workflows/task-state.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { controlBundle, makeStub, stubSettings } from "./temporal/task-stub.ts";

/** The workflow task timeout of these tests, seconds: short, because the heartbeat that delivers the Signal mid-activity comes at a fraction of it. */
const WORKFLOW_TASK_TIMEOUT_SECONDS = 2;

let env: TestWorkflowEnvironment;
before(async () => { env = await startTimeSkipping(); });
after(async () => { await env?.teardown(); });

interface Probe {
	readonly name: string;
	/** Calls of the check so far. */
	calls: number;
	/** Resolves the first call of the check (held until then). */
	release: () => void;
}

/** A check activity: the first call is held by the test, every later one answers at once; `answer` is what call number n returns (or throws). */
const check = <T>(name: string, answer: (n: number) => T): { probe: Probe; run: () => Promise<T> } => {
	let release!: () => void;
	const held = new Promise<void>((resolve) => { release = resolve; });
	const probe: Probe = { name, calls: 0, release };
	return {
		probe,
		run: async () => {
			probe.calls += 1;
			const n = probe.calls;
			if (n === 1) await held;
			return answer(n);
		},
	};
};

const noAgent = (): never => { throw ApplicationFailure.nonRetryable("no agent allowed by profile", "NoEligibleAgent"); };

interface Scenario {
	readonly label: string;
	readonly carried: Partial<TaskState>;
	/** The held check, and the activities it needs next to the stub's. */
	readonly make: () => { probe: Probe; activities: Record<string, (input: never) => Promise<unknown>> };
}

const prepared = async () => ({
	taskId: "t", revision: 1, projectId: "p", title: "t", description: null, priority: 1, requirements: "r", acceptanceCriteria: [], constraints: {},
	repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main",
});
const notified = async () => ({ notification: null, created: true });

const scenarios: Scenario[] = [
	{
		label: "WAITING_DEPENDENCIES: ResolveDependencies answers 'still open' after the dependency ended",
		carried: { status: "WAITING_DEPENDENCIES" },
		make: () => {
			const { probe, run } = check("ResolveDependencies", () => ({ open: ["dependency"], satisfied: [], failed: [] }));
			return { probe, activities: { ResolveDependencies: run } };
		},
	},
	{
		label: "ASSIGNED: SelectAgent answers NoEligibleAgent after an agent came",
		carried: { status: "ASSIGNED" },
		make: () => {
			const { probe, run } = check("SelectAgent", noAgent);
			return { probe, activities: { SelectAgent: run, NotifyUser: notified } };
		},
	},
	{
		label: "PLANNING: the planner's SelectAgent answers NoEligibleAgent after an agent came",
		carried: { status: "PLANNING" },
		make: () => {
			const { probe, run } = check("SelectAgent", noAgent);
			return { probe, activities: { SelectAgent: run, NotifyUser: notified, PrepareTask: prepared } };
		},
	},
];

/** True once a workflow task started after the first Signal of the history: the workflow has run its handler. */
const signalDelivered = async (handle: WorkflowHandle): Promise<boolean> => {
	const events = (await handle.fetchHistory()).events ?? [];
	const signalAt = events.findIndex((event) => event.workflowExecutionSignaledEventAttributes != null);
	return signalAt >= 0 && events.slice(signalAt + 1).some((event) => event.workflowTaskStartedEventAttributes != null);
};

/** Bounded polls (no clock): a yield between rounds. */
const poll = async (label: string, done: () => Promise<boolean> | boolean, rounds = 4000): Promise<void> => {
	for (let round = 0; round < rounds; round += 1) {
		if (await done()) return;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.fail(`${label}: not reached`);
};

describe("a wake that arrives during the check of a wait", () => {
	for (const scenario of scenarios) {
		test(`${scenario.label}: the check runs again without another wake`, async () => {
			const taskId = `lost-wake-${Math.random().toString(16).slice(2)}`;
			const { probe, activities } = scenario.make();
			const stub = makeStub({}, stubSettings());
			const worker = await Worker.create({
				connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
				activities: { ...stub.activities, ...activities }, enableNonLocalActivities: false,
			});
			await worker.runUntil((async () => {
				const handle = await env.client.workflow.start("TaskWorkflow", {
					taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(taskId), workflowTaskTimeout: `${WORKFLOW_TASK_TIMEOUT_SECONDS} seconds`,
					args: [{ taskId, carried: { ...initialState(taskId), ...scenario.carried, taskId } }],
				});
				try {
					await poll(`${probe.name} started`, async () => { await handle.describe(); return probe.calls === 1; });
					// The cause is committed and its wake sent while the check is running; the workflow has handled the Signal before the check answers.
					await handle.signal(wakeSignal);
					await poll("the Signal reached the workflow", () => signalDelivered(handle), 200000);
					probe.release();
					await poll(`${probe.name} asked a second time with no further wake`, async () => { await handle.query(stateQuery); return probe.calls >= 2; });
					assert.equal(probe.calls, 2, "once more, not in a loop");
					assert.notEqual((await handle.query(stateQuery)).status, "CREATED");
				} finally {
					probe.release();
					await handle.terminate("test ended");
				}
			})());
		});
	}
});
