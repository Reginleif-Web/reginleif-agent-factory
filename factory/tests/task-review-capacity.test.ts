// A review (and the settling run of a dispute) waits for a free place instead of retrying into a timeout (temporal.md "Reviewer (D20)", "Wake-ups";
// database.md "Capacity claims"). The only eligible reviewer of a task is a Codex agent, and another task's Codex job holds the machine: the adapter
// would refuse the start (`Busy`, a retried kind), the activity would retry until its schedule-to-close or `retry.infra.maxAttempts` ran out, and the
// task would be BLOCKED behind any job that lasts longer. Here the job lasts longer than the review start's timeout (time is skipped past three of them);
// the review is not started, the task waits in VERIFYING, and the release of the other task's place wakes it through the database trigger and the real
// relay. Real Postgres, time-skipping Temporal, the production workflow, the REAL RequestReview; the machine activities are fakes, and the fake start of a
// Codex agent refuses while another Codex run of the machine is live, as the adapter does (adapters/codex/adapter.ts busyRefusal).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowHandle } from "@temporalio/client";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { createOutboxRelay, type RelayRepo } from "../control/outbox-relay.ts";
import { CONTROL_QUEUE, createWorkflowClient, taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { stateQuery } from "../workflows/task.ts";
import { connectBench, createDatabaseBench, jsonb } from "./database-bench.ts";
import { ActivityError, MACHINE_ACTIVITY_NAMES, type CollectOutcomeValue } from "../contracts/machine-activities.ts";
import { collected, reviewFail, reviewPass, settled } from "./fakes/outcomes.ts";
import { createMachineFakes, type MachineFakes } from "./fakes/machine-activities.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { TEST_MACHINE_SECONDS, TEST_WORKFLOW_TASK_TIMEOUT_SECONDS, seedTestTimeouts } from "./temporal/timeouts.ts";
import { controlBundle } from "./temporal/task-stub.ts";
import { MACHINE_WORKER_ID, insertMachineWorker } from "./fakes/machine-worker.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let migratorClient: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof connectBench>;
let migratorRepo: Repo;
let controlRepo: Repo;
let env: TestWorkflowEnvironment;

const ids = (n: number): string => `2b000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const project = ids(2);
/** The implementer: provider provA, a Claude-type agent. */
const agent = ids(3);
/** The only agent of another provider with the reviewer role: a Codex agent, which the machine runs one job of at a time. */
const codexReviewer = ids(4);
const MACHINE = MACHINE_WORKER_ID;
let counter = 100;
const nextId = (): string => ids(counter++);

/** The longest a review start could be retried for (its schedule-to-close, tests/temporal/timeouts.ts), and what the other task's job lasts: three times that. */
const JOB_LASTS_MS = 3 * TEST_MACHINE_SECONDS * 1000;
const DOOMED = ["BLOCKED", "FAILED", "CANCELLED", "REJECTED"];

const dbStatus = async (taskId: string): Promise<string> => (await migratorClient<{ status: string }[]>`SELECT status FROM tasks WHERE id = ${taskId}`)[0]!.status;
const eventTypes = async (taskId: string): Promise<string[]> =>
	(await migratorClient<{ event_type: string }[]>`SELECT event_type FROM task_events WHERE task_id = ${taskId} ORDER BY seq`).map((r) => r.event_type.replace(/^lifecycle_/, ""));
const lookOf = async (taskId: string): Promise<string> => {
	const row = (await migratorClient<{ status: string; block_kind: string | null; block_reason: string | null }[]>`SELECT status, block_kind, block_reason FROM tasks WHERE id = ${taskId}`)[0]!;
	return `status ${row.status}${row.block_kind === null ? "" : ` ${row.block_kind} (${row.block_reason})`}; events ${(await eventTypes(taskId)).join(", ")}`;
};
const waitRows = async (taskId: string): Promise<string[]> => (await migratorClient<{ role: string }[]>`SELECT role FROM capacity_waits WHERE task_id = ${taskId}`).map((r) => r.role);
const wakeStates = async (taskId: string): Promise<string[]> => (await migratorClient<{ state: string }[]>`SELECT state FROM outbox_events WHERE kind = 'wake' AND task_id = ${taskId} ORDER BY seq`).map((r) => r.state);
const claimKeys = async (taskId: string): Promise<string[]> => (await migratorClient<{ decision_key: string }[]>`SELECT decision_key FROM capacity_claims WHERE task_id = ${taskId} ORDER BY created_at`).map((r) => r.decision_key);

/** Polls the database until `done`; a task that ends where this scenario never goes fails the wait at once, with what it was and did (never a bare timeout). */
const untilRow = async (label: string, taskId: string, done: () => Promise<boolean>): Promise<void> => {
	for (let round = 0; round < 300000; round += 1) {
		if (await done()) return;
		if (DOOMED.includes(await dbStatus(taskId))) assert.fail(`${label}: the task ended instead (${await lookOf(taskId)})`);
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.fail(`${label}: not reached (${await lookOf(taskId)})`);
};
const noticeSent = (taskId: string, who: "review" | "settle") => async (): Promise<boolean> =>
	(await migratorClient`SELECT 1 FROM notifications WHERE task_id = ${taskId} AND dedup_key = ${`no_eligible_agent:${taskId}:${who}`}`).length > 0;

const newTask = async (): Promise<string> => {
	const id = nextId();
	await migratorRepo.tasks.create({ id, projectId: project, title: `review-capacity-${id}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
	return id;
};

/** Another task's Codex job: a task that runs, holds the machine's one Codex place, and has a live run of the Codex agent on the machine. */
const codexJob = async (): Promise<string> => {
	const id = nextId();
	await migratorClient`INSERT INTO tasks(id, project_id, title, status, origin_type, depth, workflow_id, current_revision) VALUES (${id}, ${project}, 'other-codex-job', 'RUNNING', 'owner', 0, ${`task-${id}`}, 1)`;
	await migratorClient`INSERT INTO capacity_claims(id, decision_key, task_id, project_id, agent_id, worker_id, exclusive_key) VALUES (${randomUUID()}, ${`test:${id}`}, ${id}, ${project}, ${codexReviewer}, ${MACHINE}, ${`codex@${MACHINE}`})`;
	await migratorClient`INSERT INTO task_runs(id, task_id, role, agent_id, worker_id, execution_id, status, attempt_number) VALUES (${randomUUID()}, ${id}, 'implementer', ${codexReviewer}, ${MACHINE}, ${randomUUID()}, 'running', 1)`;
	return id;
};
/** The job ends: the task is paused (the status trigger releases its claim and writes the wake rows) and its run is over. */
const jobEnds = async (taskId: string): Promise<void> => {
	await migratorClient`UPDATE tasks SET status = 'PAUSED', resume_to = 'RUNNING' WHERE id = ${taskId}`;
	await migratorClient`UPDATE task_runs SET status = 'finished' WHERE task_id = ${taskId}`;
};

interface Harness {
	taskId: string;
	handle: WorkflowHandle | null;
	fakes: MachineFakes;
	aborts: Set<AbortController>;
	/** What runs just before the n-th CollectResults of the task (1-based; the planner's run is the first) answers. */
	beforeCollectAnswers: Map<number, () => Promise<void>>;
	collects: number;
}

const harness = async (): Promise<Harness> => {
	const fakes = createMachineFakes(MACHINE);
	scriptPlannerRun(fakes);
	return { taskId: await newTask(), handle: null, fakes, aborts: new Set(), beforeCollectAnswers: new Map(), collects: 0 };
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
				if (name === "StartAgentExecution") {
					// The adapter's own refusal (adapters/codex/adapter.ts): a Codex start while another Codex job of the machine has not ended. A retried kind, as wrap.ts maps `Busy`.
					const { executionId, agentId } = input as { executionId: string; agentId: string };
					const codex = (await migratorClient`SELECT 1 FROM agents WHERE id = ${agentId} AND adapter_type = 'codex'`).length > 0;
					const live = codex ? await migratorClient`SELECT r.execution_id FROM task_runs r JOIN agents a ON a.id = r.agent_id WHERE a.adapter_type = 'codex' AND r.worker_id = ${MACHINE} AND r.status NOT IN ('finished', 'failed', 'died', 'cancelled') AND r.execution_id <> ${executionId}` : [];
					if (live.length > 0) throw new ActivityError("HeartbeatTimeout", `codex busy: one Codex job at a time, and ${String(live[0]!.execution_id)} has not ended`);
				}
				const answer = await h.fakes[name].run(input, { signal: abort.signal });
				if (name === "CollectResults") {
					h.collects += 1;
					await h.beforeCollectAnswers.get(h.collects)?.();
				}
				return answer;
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

/** The real control activities, RequestReview included; only SelectAgent is stubbed (the router is not under test here). */
const controlActivities = () => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	const SelectAgent: ControlActivities["SelectAgent"] = async () =>
		({ chosen: { agentId: agent, workerId: MACHINE } }) as Awaited<ReturnType<ControlActivities["SelectAgent"]>>;
	return { ...real, SelectAgent };
};

const withWorkers = async <T>(h: Harness, body: () => Promise<T>): Promise<T> => {
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: controlActivities(), enableNonLocalActivities: false, maxCachedWorkflows: 0,
	});
	const machine = await Worker.create({ connection: env.nativeConnection, taskQueue: h.fakes.PrepareWorkspace.queue!, activities: machineActivities(h) });
	try {
		return await control.runUntil(machine.runUntil(body()));
	} finally {
		for (const abort of h.aborts) abort.abort(new Error("test ended"));
	}
};

const startLifecycle = async (h: Harness): Promise<WorkflowHandle> => {
	h.handle = await env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(h.taskId), args: [{ taskId: h.taskId }], workflowTaskTimeout: `${TEST_WORKFLOW_TASK_TIMEOUT_SECONDS} seconds` });
	return h.handle;
};
const relayOf = () => createOutboxRelay({ repo: controlRepo as unknown as RelayRepo, workflows: createWorkflowClient(env.client), owner: "review-capacity-relay" });

const monitorExits = (h: Harness, times: number): void => {
	for (let i = 0; i < times; i += 1) h.fakes.MonitorExecution.script({ outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } });
};
const collects = (h: Harness, ...outcomes: CollectOutcomeValue[]): void => {
	for (const output of outcomes) h.fakes.CollectResults.script({ outcome: { kind: "succeed", output } });
};
const startsOf = (h: Harness): { executionId: string; agentId: string; role: string }[] => h.fakes.StartAgentExecution.calls() as { executionId: string; agentId: string; role: string }[];

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migratorClient = connectBench(bench.migratorUrl);
	await insertMachineWorker(migratorClient);
	migratorRepo = createRepo(drizzle(migratorClient));
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
	const roles = (names: string[]): string => jsonb({ roles: names });
	await migratorClient`INSERT INTO agents (id, name, provider, adapter_type, capabilities, enabled) VALUES (${agent}, 'implementer', 'provA', 'cli', ${roles(["implementer"])}::text::jsonb, true)`;
	await migratorClient`INSERT INTO agents (id, name, provider, adapter_type, capabilities, enabled) VALUES (${codexReviewer}, 'codex-reviewer', 'provB', 'codex', ${roles(["implementer", "reviewer"])}::text::jsonb, true)`;
	await migratorRepo.projects.create({ id: project, name: "review-capacity-test", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	// Timeouts that no load reaches (tests/temporal/timeouts.ts); the limits fail closed at 0, so they are set. The infra retries are bounded at 2
	// attempts: the bound that ends a review start's retries early on the old behavior, whatever the clock.
	await seedTestTimeouts(migratorRepo.settings);
	await migratorRepo.settings.set("attempt.max", 3, null);
	await migratorRepo.settings.set("rework.maxRounds", 2, null);
	await migratorRepo.settings.set("autoFix.max", 0, null);
	await migratorRepo.settings.set("retry.infra.maxAttempts", 2, null);
	env = await startTimeSkipping();
});

after(async () => {
	await env?.teardown();
	await controlClient?.end();
	await migratorClient?.end();
	await bench?.dispose();
});

describe("a review whose only eligible reviewer is a Codex agent, while another task's Codex job holds the machine", () => {
	test("the review waits in VERIFYING past the start's timeout, is woken by the release, and then runs: the task is never BLOCKED", async () => {
		const job = await codexJob();
		const h = await harness();
		monitorExits(h, 2);
		collects(h, collected(), reviewPass());
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await untilRow("the review waits", h.taskId, noticeSent(h.taskId, "review"));
			assert.equal(await dbStatus(h.taskId), "VERIFYING");
			assert.deepEqual(await waitRows(h.taskId), ["review"]);
			assert.deepEqual(startsOf(h).map((s) => s.role), ["plan", "implement"], "no review start was made, so none was refused and none is retried");
			// The other task's job lasts three times the review start's timeout: the clock passes it, and nothing happens to the waiting task.
			await env.sleep(JOB_LASTS_MS);
			assert.equal(await dbStatus(h.taskId), "VERIFYING", await lookOf(h.taskId));
			assert.equal(startsOf(h).length, 2, "still no review start");
			assert.equal((await handle.query(stateQuery)).blockKind, null);
			// The job ends. The row that wakes the waiter comes from the database, in the transaction of the release; the relay delivers it.
			const relay = relayOf();
			await relay.pressOnce();
			assert.equal(await dbStatus(h.taskId), "VERIFYING", "nothing has changed: the job is still there");
			await jobEnds(job);
			assert.ok((await wakeStates(h.taskId)).includes("pending"), "the release wrote a wake row for the task in VERIFYING");
			await relay.pressOnce();
			await untilRow("the review ran", h.taskId, async () => (await dbStatus(h.taskId)) === "AWAITING_APPROVAL");
		});
		assert.deepEqual(startsOf(h).map((s) => [s.role, s.agentId]), [["plan", agent], ["implement", agent], ["review", codexReviewer]]);
		assert.deepEqual(await waitRows(h.taskId), [], "the wait ended with the claim");
		assert.ok((await claimKeys(h.taskId)).includes(`review:${h.taskId}:1`), "the review's place was claimed under the round's key");
		const kinds = await eventTypes(h.taskId);
		assert.ok(kinds.includes("review_started") && kinds.includes("review_passed"), kinds.join(", "));
		assert.ok(!kinds.includes("review_unavailable"));
	});
});

describe("the settling run of a dispute waits the same way", () => {
	const defect = { key: "d1", kind: "defect" as const, text: "defect d1" };
	test("the dispute is settled by the Codex reviewer once the other task's job ends; the task waits in RUNNING meanwhile and is not BLOCKED", async () => {
		const h = await harness();
		let job = "";
		// The other task's Codex job starts while the implementer answers the review (just before the report of its second run, the fourth collect of the
		// task, is delivered; the task holds no place then): the review before it met a free machine.
		h.beforeCollectAnswers.set(4, async () => { job = await codexJob(); });
		monitorExits(h, 5);
		collects(h,
			collected(),
			reviewFail([defect]),
			collected({ findingAnswers: [{ key: "d1", answer: "disputed", scope: "technical", reason: "the finding is wrong" }] }),
			settled([{ key: "d1", outcome: "dismissed", reason: "the code does what the requirement says" }]),
			reviewPass(),
		);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await untilRow("the settler waits", h.taskId, noticeSent(h.taskId, "settle"));
			assert.equal(await dbStatus(h.taskId), "RUNNING");
			assert.deepEqual(await waitRows(h.taskId), ["settle"]);
			assert.equal(startsOf(h).length, 4, "plan, implement, review, implement again: the settling run was not started");
			await env.sleep(JOB_LASTS_MS);
			assert.equal(await dbStatus(h.taskId), "RUNNING", await lookOf(h.taskId));
			assert.equal((await handle.query(stateQuery)).blockKind, null);
			await jobEnds(job);
			await relayOf().pressOnce();
			await untilRow("the dispute is settled and the task is through", h.taskId, async () => (await dbStatus(h.taskId)) === "AWAITING_APPROVAL");
		});
		assert.deepEqual(startsOf(h).slice(4).map((s) => [s.role, s.agentId]), [["settle", codexReviewer], ["review", codexReviewer]]);
		assert.ok((await claimKeys(h.taskId)).some((key) => key.startsWith("settle:")));
		assert.deepEqual(await waitRows(h.taskId), []);
	});
});
