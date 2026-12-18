// The wake-up of a waiting task, end to end (temporal.md "Wake-ups"): a real Postgres, the real outbox relay, a time-skipping Temporal
// server and the production workflow. Nothing here sends the `wake` Signal by hand: the row comes from the change that frees the wait
// (a database trigger, migration 0023) and the relay delivers it. The causes one by one are tests/wake-causes.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowHandle } from "@temporalio/client";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { CHIEF_ENGINEER_AGENT_KEY } from "../control/activities/run-outcomes.ts";
import { createOutboxRelay, type RelayRepo } from "../control/outbox-relay.ts";
import { CONTROL_QUEUE, createWorkflowClient, taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { stateQuery } from "../workflows/task.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { seedAcceptance } from "./review-evidence.ts";
import { ActivityError, MACHINE_ACTIVITY_NAMES } from "../contracts/machine-activities.ts";
import { createMachineFakes, type MachineFakes } from "./fakes/machine-activities.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { collected, reviewPass } from "./fakes/outcomes.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { TEST_WORKFLOW_TASK_TIMEOUT_SECONDS, seedTestTimeouts } from "./temporal/timeouts.ts";
import { controlBundle } from "./temporal/task-stub.ts";
import { MACHINE_WORKER_ID, insertMachineWorker } from "./fakes/machine-worker.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let migratorClient: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof connectBench>;
let migratorRepo: Repo;
let controlRepo: Repo;
let env: TestWorkflowEnvironment;

const ids = (n: number): string => `3b000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const agent = ids(3);
const reviewer = ids(4);
const chief = ids(5);
let counter = 100;
const nextId = (): string => ids(counter++);

const CRITERIA = [{ id: "c1", text: "first" }];

const newProject = async (policy: { maxConcurrentTasks?: number } = {}): Promise<string> => {
	const id = nextId();
	await migratorRepo.projects.create({ id, name: `wake-${id}`, repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	// Source of the limits: test inputs, roomy enough that only the one a test names can bind.
	await migratorRepo.policies.create({ id: nextId(), projectId: id, allowedCommands: ["node"], autoAcceptLowRisk: false, maxChildDepth: 2, maxChildrenPerTask: 5, maxTokens: 1000, maxCost: "10", maxAttempts: 3, maxReworkRounds: 2, maxAutoFixes: 0, ...policy });
	return id;
};
const newTask = async (projectId: string): Promise<string> => {
	const id = nextId();
	await migratorRepo.tasks.create({ id, projectId, title: `wake-${id}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: CRITERIA, constraints: {} });
	return id;
};
/** A task that exists only as a row (no workflow): the other end of a dependency, or a task that holds a project slot. */
const rowTask = async (projectId: string, status: string): Promise<string> => {
	const id = nextId();
	await migratorClient`INSERT INTO tasks(id, project_id, title, status, origin_type, depth, workflow_id, current_revision) VALUES (${id}, ${projectId}, 'row-only', ${status}, 'owner', 0, ${`task-${id}`}, 1)`;
	return id;
};

const dbStatus = async (taskId: string): Promise<string> => (await migratorClient<{ status: string }[]>`SELECT status FROM tasks WHERE id = ${taskId}`)[0]!.status;
const wakeRows = async (taskId: string): Promise<{ state: string }[]> => [...(await migratorClient<{ state: string }[]>`SELECT state FROM outbox_events WHERE kind = 'wake' AND task_id = ${taskId} ORDER BY seq`)];
const eventTypes = async (taskId: string): Promise<string[]> =>
	(await migratorClient<{ event_type: string }[]>`SELECT event_type FROM task_events WHERE task_id = ${taskId} ORDER BY seq`).map((r) => r.event_type);

/** Polls the database row until `done` holds; a bounded count of yields, no clock. */
const untilRow = async (label: string, check: () => Promise<boolean>, detail: () => Promise<string> = async () => ""): Promise<void> => {
	for (let round = 0; round < 300000; round += 1) {
		if (await check()) return;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.fail(`${label}: not reached ${await detail()}`);
};
/** What the task looked like when a wait gave up: its state and events. */
const lookOf = (taskId: string) => async (): Promise<string> => `(status ${await dbStatus(taskId)}; events ${(await eventTypes(taskId)).join(", ")})`;

interface Harness { fakes: MachineFakes; aborts: Set<AbortController>; stubSelect: boolean }

const harness = (stubSelect: boolean): Harness => ({ fakes: createMachineFakes(MACHINE_WORKER_ID), aborts: new Set(), stubSelect });

/** Planner run, then the implementer run and the reviewer's pass, for each task that will get that far. */
const implementationPath = (h: Harness): void => {
	const exited = { outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } } as const;
	h.fakes.MonitorExecution.script(exited, exited);
	h.fakes.CollectResults.script({ outcome: { kind: "succeed", output: collected() } }, { outcome: { kind: "succeed", output: reviewPass() } });
};

const machineActivities = (h: Harness): Record<string, (input: unknown) => Promise<unknown>> => {
	const activities: Record<string, (input: unknown) => Promise<unknown>> = {};
	for (const name of MACHINE_ACTIVITY_NAMES) {
		activities[name] = async (input) => {
			const context = Context.current();
			const abort = new AbortController();
			h.aborts.add(abort);
			const relay = (): void => abort.abort(context.cancellationSignal.reason);
			context.cancellationSignal.addEventListener("abort", relay, { once: true });
			try {
				return await h.fakes[name].run(input, { signal: abort.signal });
			} catch (error) {
				if (error instanceof ActivityError) throw ApplicationFailure.create({ type: error.kind, nonRetryable: !error.retryable, message: error.message });
				throw error;
			} finally {
				context.cancellationSignal.removeEventListener("abort", relay);
				h.aborts.delete(abort);
			}
		};
	}
	return activities;
};

const controlActivities = (h: Harness) => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	const SelectAgent: ControlActivities["SelectAgent"] = h.stubSelect
		? (async () => ({ chosen: { agentId: agent, workerId: MACHINE_WORKER_ID } })) as unknown as ControlActivities["SelectAgent"]
		: real.SelectAgent;
	const RequestReview = (async () => ({ kind: "reviewer", agentId: reviewer, provider: "reviewer-provider", existingReviewId: null })) as unknown as ControlActivities["RequestReview"];
	return { ...real, SelectAgent, RequestReview };
};

const withWorkers = async <T>(h: Harness, body: () => Promise<T>): Promise<T> => {
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: controlActivities(h), enableNonLocalActivities: false,
		// No workflow cache and so no sticky queue: see task-lifecycle.test.ts.
		maxCachedWorkflows: 0,
	});
	const machine = await Worker.create({ connection: env.nativeConnection, taskQueue: h.fakes.PrepareWorkspace.queue!, activities: machineActivities(h) });
	try {
		return await control.runUntil(machine.runUntil(body()));
	} finally {
		for (const abort of h.aborts) abort.abort(new Error("test ended"));
	}
};

const start = (taskId: string): Promise<WorkflowHandle> =>
	env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(taskId), args: [{ taskId }], workflowTaskTimeout: `${TEST_WORKFLOW_TASK_TIMEOUT_SECONDS} seconds` });

const relayOf = () => createOutboxRelay({ repo: controlRepo as unknown as RelayRepo, workflows: createWorkflowClient(env.client), owner: "wake-relay" });

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migratorClient = connectBench(bench.migratorUrl);
	controlClient = connectBench(bench.controlUrl);
	migratorRepo = createRepo(drizzle(migratorClient));
	controlRepo = createRepo(drizzle(controlClient));
	await insertMachineWorker(migratorClient);
	// The real router (the second scenario) needs a machine that lists the adapter of an enabled agent.
	await migratorClient`UPDATE workers SET capabilities = ${JSON.stringify({ adapters: ["cli"] })}::jsonb WHERE id = ${MACHINE_WORKER_ID}`;
	await migratorClient`INSERT INTO agents(id, name, provider, adapter_type, enabled) VALUES (${agent}, 'wake-agent', 'implementer-provider', 'cli', true), (${reviewer}, 'wake-reviewer', 'reviewer-provider', 'cli', true), (${chief}, 'wake-chief', 'chief-provider', 'cli', true)`;
	await seedTestTimeouts(migratorRepo.settings);
	await migratorRepo.settings.set("attempt.max", 3, null);
	await migratorRepo.settings.set("rework.maxRounds", 2, null);
	await migratorRepo.settings.set("autoFix.max", 0, null);
	await migratorRepo.settings.set("retry.infra.maxAttempts", 2, null);
	await migratorRepo.settings.set(CHIEF_ENGINEER_AGENT_KEY, chief, null);
	await migratorRepo.settings.set("limit.maxWait", 100, null);
	await migratorRepo.settings.set("registry.gateTimeoutMs", 100, null);
	env = await startTimeSkipping();
});

after(async () => {
	await env?.teardown();
	await controlClient?.end();
	await migratorClient?.end();
	await bench?.dispose();
});

describe("a waiting task is woken by the change that frees it, through the outbox and the relay", () => {
	test("a dependent task starts when its dependency is ACCEPTED: no signal is sent by hand", async () => {
		const project = await newProject();
		const dependency = await rowTask(project, "AWAITING_APPROVAL");
		const dependent = await newTask(project);
		await migratorClient`INSERT INTO task_dependencies(task_id, depends_on_task_id, dependency_type) VALUES (${dependent}, ${dependency}, 'requires_accepted')`;
		const h = harness(true);
		scriptPlannerRun(h.fakes);
		implementationPath(h);
		await withWorkers(h, async () => {
			const handle = await start(dependent);
			await untilRow("the dependent waits", async () => (await dbStatus(dependent)) === "WAITING_DEPENDENCIES");
			const relay = relayOf();
			await relay.pressOnce();
			assert.equal(await dbStatus(dependent), "WAITING_DEPENDENCIES", "nothing has changed: the dependency is not ACCEPTED");
			assert.deepEqual(await wakeRows(dependent), []);
			// The dependency is accepted (the owner's approval, as far as this task can see): one statement, and the row comes with it.
			await seedAcceptance(migratorClient, dependency);
			await migratorClient`UPDATE tasks SET status = 'ACCEPTED', completed_at = now() WHERE id = ${dependency}`;
			assert.deepEqual((await wakeRows(dependent)).map((r) => r.state), ["pending"]);
			await relay.pressOnce();
			await untilRow("the dependent is through", async () => (await dbStatus(dependent)) === "AWAITING_APPROVAL", lookOf(dependent));
			assert.deepEqual((await wakeRows(dependent)).map((r) => r.state), ["done"], "the relay delivered it");
			assert.ok((await eventTypes(dependent)).includes("lifecycle_dependencies_satisfied"));
			assert.equal((await handle.describe()).status.name, "RUNNING");
		});
	});

	test("a task parked on a full project limit starts when the running task leaves its slot", async () => {
		const project = await newProject({ maxConcurrentTasks: 1 });
		const holder = await rowTask(project, "RUNNING");
		// What SelectAgent wrote when it routed the holder: the project limit counts claims.
		await migratorClient`INSERT INTO capacity_claims(id, decision_key, task_id, project_id, agent_id, worker_id) VALUES (${randomUUID()}, ${`select-agent:${holder}:1`}, ${holder}, ${project}, ${agent}, ${MACHINE_WORKER_ID})`;
		const waiter = await newTask(project);
		const h = harness(false);
		scriptPlannerRun(h.fakes);
		implementationPath(h);
		await withWorkers(h, async () => {
			await start(waiter);
			// The real router refuses the planner and the task is parked: PLANNING, one notice, no run.
			await untilRow("the no-agent notice", async () => (await migratorClient`SELECT 1 FROM notifications WHERE task_id = ${waiter} AND event_type = 'no_eligible_agent'`).length > 0);
			assert.equal(await dbStatus(waiter), "PLANNING");
			const relay = relayOf();
			await relay.pressOnce();
			assert.equal(await dbStatus(waiter), "PLANNING", "the limit is still full");
			await migratorClient`UPDATE tasks SET status = 'PAUSED', resume_to = 'RUNNING' WHERE id = ${holder}`;
			assert.deepEqual((await wakeRows(waiter)).map((r) => r.state), ["pending"]);
			await relay.pressOnce();
			await untilRow("the waiter is through", async () => (await dbStatus(waiter)) === "AWAITING_APPROVAL", lookOf(waiter));
			assert.deepEqual((await wakeRows(waiter)).map((r) => r.state), ["done"]);
			assert.ok((await eventTypes(waiter)).includes("lifecycle_agent_reselect"));
		});
	});

	test("a wake for a task that is not waiting changes nothing; a wake for a task with no workflow is closed without a retry", async () => {
		const project = await newProject();
		const dependency = await rowTask(project, "AWAITING_APPROVAL");
		const dependent = await newTask(project);
		const stranger = await rowTask(project, "ASSIGNED");
		await migratorClient`INSERT INTO task_dependencies(task_id, depends_on_task_id, dependency_type) VALUES (${dependent}, ${dependency}, 'requires_accepted')`;
		const h = harness(true);
		scriptPlannerRun(h.fakes);
		implementationPath(h);
		await withWorkers(h, async () => {
			await start(dependent);
			await untilRow("the dependent waits", async () => (await dbStatus(dependent)) === "WAITING_DEPENDENCIES");
			const relay = relayOf();
			await seedAcceptance(migratorClient, dependency);
			await migratorClient`UPDATE tasks SET status = 'ACCEPTED', completed_at = now() WHERE id = ${dependency}`;
			await relay.pressOnce();
			await untilRow("the dependent is through", async () => (await dbStatus(dependent)) === "AWAITING_APPROVAL", lookOf(dependent));
			const before = await eventTypes(dependent);
			// The same wake again (a relay that died after the signal and before the mark), and one for a task whose workflow does not exist.
			await migratorClient`INSERT INTO outbox_events(id, kind, task_id, payload, state, attempts) VALUES (${randomUUID()}, 'wake', ${dependent}, '{}'::jsonb, 'pending', 0), (${randomUUID()}, 'wake', ${stranger}, '{}'::jsonb, 'pending', 0)`;
			const round = await relay.pressOnce();
			assert.deepEqual(round.rows.map((r) => r.outcome).sort(), ["done", "done"]);
			assert.equal((await handleState(dependent)).status, "AWAITING_APPROVAL");
			assert.deepEqual(await eventTypes(dependent), before, "the extra wake left no event and no state change");
		});
	});
});

const handleState = async (taskId: string) => env.client.workflow.getHandle(taskWorkflowId(taskId)).query(stateQuery);
