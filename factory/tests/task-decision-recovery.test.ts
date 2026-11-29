// A decision whose event and projection committed but whose outcome write (RecordDecisionOutcome) then ran out of retries: the row of
// `tasks`, the workflow's memory and the decision row must still agree, and the outbox row must not end `failed` for an effect that
// happened (temporal.md "Operations", database.md "Decisions"). The outage is a fake RecordDecisionOutcome that fails a set number of calls
// with a non-retryable failure: the call ends after one attempt, which is what an exhausted schedule-to-close looks like to the workflow
// (an ActivityFailure out of the local activity), without waiting through the real-time backoff of local retries.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { ApplicationFailure } from "@temporalio/common";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { WorkflowNotFoundError, type WorkflowHandle } from "@temporalio/client";
import { allTimeoutKeys } from "../control/activity-catalog.ts";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { createOutboxRelay, type RelayTimers } from "../control/outbox-relay.ts";
import { CONTROL_QUEUE, createWorkflowClient, taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { stateQuery } from "../workflows/task.ts";
import type { HandledOutcome, TaskState, UpdateKind } from "../workflows/task-state.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { controlBundle, sendUpdate } from "./temporal/task-stub.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let migratorClient: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof connectBench>;
let relayClient: ReturnType<typeof connectBench>;
let migratorRepo: Repo;
let controlRepo: Repo;
let env: TestWorkflowEnvironment;

const ids = (n: number): string => `2b000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const owner = ids(1);
const project = ids(2);
let counter = 100;
const nextId = (): string => ids(counter++);
const noTimers: RelayTimers = { every: () => () => undefined, sleep: async () => undefined };

/** RecordDecisionOutcome fails `failuresLeft` more calls, then answers; `failed` counts the calls that failed. */
interface Outage { failuresLeft: number; failed: number; persisted?: number }

const controlActivities = (outage: Outage) => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	const PersistTaskEvent: ControlActivities["PersistTaskEvent"] = async (input) => {
		outage.persisted = (outage.persisted ?? 0) + 1;
		return real.PersistTaskEvent(input);
	};
	const RecordDecisionOutcome: ControlActivities["RecordDecisionOutcome"] = async (input) => {
		if (outage.failuresLeft > 0) {
			outage.failuresLeft -= 1;
			outage.failed += 1;
			throw ApplicationFailure.nonRetryable("database outage (test)", "InfraOutage");
		}
		return real.RecordDecisionOutcome(input);
	};
	return { ...real, RecordDecisionOutcome, PersistTaskEvent };
};

/** Awaits `work` while the fake clock moves: the workflow's pace timers pass without wall-clock time, and a failing `work` is returned, not thrown. */
const settled = async <T>(work: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> => {
	let done = false;
	const watched = work.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error })).finally(() => { done = true; });
	while (!done) await env.sleep(1_100);
	return watched;
};

const taskRow = async (taskId: string) => (await migratorClient<{ status: string; current_revision: number }[]>`SELECT status, current_revision FROM tasks WHERE id = ${taskId}`)[0]!;
const decisionState = async (decisionId: string) => (await migratorClient<{ delivery_state: string }[]>`SELECT delivery_state FROM task_decisions WHERE id = ${decisionId}`)[0]!.delivery_state;
const outboxRow = async (id: string) => (await migratorClient<{ state: string; attempts: number }[]>`SELECT state, attempts FROM outbox_events WHERE id = ${id}`)[0]!;
const eventCount = async (taskId: string, dedupeKey: string): Promise<number> =>
	(await migratorClient<{ n: number }[]>`SELECT count(*)::int AS n FROM task_events WHERE task_id = ${taskId} AND dedupe_key = ${dedupeKey}`)[0]!.n;

const record = async (taskId: string, kind: UpdateKind): Promise<{ decisionId: string; outboxId: string }> => {
	const decisionId = nextId();
	const outboxId = nextId();
	await migratorRepo.decisions.record({
		decision: { id: decisionId, taskId, kind, actorId: owner, channel: "client", idempotencyKey: `key-${decisionId}`, requestHash: "h", deliveryState: "recorded", outboxId, revisionNumber: null, payload: {} },
		outbox: { id: outboxId, kind: "deliver_decision", taskId, decisionId, payload: { decision_id: decisionId }, state: "pending", attempts: 0 },
	});
	return { decisionId, outboxId };
};

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migratorClient = connectBench(bench.migratorUrl);
	migratorRepo = createRepo(drizzle(migratorClient));
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
	relayClient = connectBench(bench.controlUrl);
	await migratorClient`INSERT INTO owners (id, name) VALUES (${owner}, 'active owner')`;
	await migratorRepo.projects.create({ id: project, name: "decision-recovery-test", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	for (const key of allTimeoutKeys()) await migratorRepo.settings.set(key, 7, null);
	// Two deliveries end a row: the first fails or is released, the second is the last one (relay.maxAttempts counts claims).
	await migratorRepo.settings.set("relay.maxAttempts", 2, null);
	env = await startTimeSkipping();
});

after(async () => {
	await env?.teardown();
	await relayClient?.end();
	await controlClient?.end();
	await migratorClient?.end();
	await bench?.dispose();
});

/** A decisions-only TaskWorkflow of a fresh task (status CREATED), served by a Control Worker whose RecordDecisionOutcome follows `outage`. */
const withTask = async (outage: Outage, body: (taskId: string, handle: WorkflowHandle) => Promise<void>, decisionsOnly = true): Promise<void> => {
	const taskId = nextId();
	await migratorRepo.tasks.create({ id: taskId, projectId: project, title: `recovery-${taskId}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: controlActivities(outage), enableNonLocalActivities: false, maxCachedWorkflows: 0,
	});
	await control.runUntil((async () => {
		const handle = await env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(taskId), args: [{ taskId, decisionsOnly }] });
		await body(taskId, handle);
		// A cancel decision ends the workflow by itself (a final status), and terminating a completed workflow is an error.
		await handle.terminate("test done").catch((error: unknown) => { if (!(error instanceof WorkflowNotFoundError)) throw error; });
	})());
};

describe("RecordDecisionOutcome out of retries after the event and projection committed", () => {
	test("the Update waits for the database and completes applied; the row, the memory and the decision agree; a redelivery returns the same result", async () => {
		const outage: Outage = { failuresLeft: 1, failed: 0 };
		await withTask(outage, async (taskId, handle) => {
			const { decisionId } = await record(taskId, "pause");
			const first = await settled(sendUpdate(handle as never, "pause", decisionId));
			assert.ok(first.ok, `the Update must not fail for an outage of the outcome write: ${first.ok ? "" : String((first.error as Error).message)}`);
			const expected: HandledOutcome = { outcome: "applied", refusal: null, status: "PAUSED" };
			assert.deepEqual((first as { value: HandledOutcome }).value, expected);
			assert.equal(outage.failed, 1, "the outage was lived through");
			// Same update id again (the relay's redelivery): the stored result, not a second effect.
			const again = await settled(sendUpdate(handle as never, "pause", decisionId));
			assert.deepEqual(again.ok ? again.value : again.error, expected);
			const state = await handle.query<TaskState, []>(stateQuery);
			assert.equal(state.status, "PAUSED", "the workflow's memory follows the committed row");
			assert.equal((await taskRow(taskId)).status, "PAUSED");
			assert.equal(await decisionState(decisionId), "applied");
			assert.equal(await eventCount(taskId, `decision:${decisionId}`), 1);
		});
	});

	test("memory and row agree after an outage of the outcome write, and a later decision does not overwrite the row with a status older than it", async () => {
		const outage: Outage = { failuresLeft: 1, failed: 0 };
		await withTask(outage, async (taskId, handle) => {
			const pause = await record(taskId, "pause");
			const first = await settled(sendUpdate(handle as never, "pause", pause.decisionId));
			const memory = (await handle.query<TaskState, []>(stateQuery)).status;
			const row = (await taskRow(taskId)).status;
			assert.equal(memory, row, `memory (${memory}) and the row (${row}) must agree after the Update ${first.ok ? "completed" : "failed"}`);
			// A second decision on the same task: it must act on the state the row has, and may not write a status over a newer one.
			const cancel = await record(taskId, "cancel");
			const second = await settled(sendUpdate(handle as never, "cancel", cancel.decisionId));
			const after = (await taskRow(taskId)).status;
			assert.ok(second.ok, "the second decision gets an outcome");
			assert.equal(after, (second as { value: HandledOutcome }).value.status, "the row shows the status the decision answered with");
		});
	});

	test("the outbox row of the decision is delivered, never failed: a released delivery meets the stored result", async () => {
		const outage: Outage = { failuresLeft: 1, failed: 0 };
		await withTask(outage, async (taskId) => {
			const { decisionId, outboxId } = await record(taskId, "pause");
			const relay = createOutboxRelay({ repo: createRepo(drizzle(relayClient)), workflows: createWorkflowClient(env.client), owner: "relay-recovery-test", timers: noTimers });
			const rounds: string[] = [];
			for (let round = 0; round < 2; round += 1) {
				const pressed = await settled(relay.pressOnce());
				assert.ok(pressed.ok, `a relay round does not throw: ${pressed.ok ? "" : String(pressed.error)}`);
				rounds.push((pressed as unknown as { value: { rows: { id: string; outcome: string }[] } }).value.rows.filter((r) => r.id === outboxId).map((r) => r.outcome).join(",") || "-");
				// The retry delay of a released row, skipped (the database clock is not the fake one).
				await migratorClient`UPDATE outbox_events SET next_attempt_at = now() - interval '1 second' WHERE id = ${outboxId}`;
				if ((await outboxRow(outboxId)).state === "done") break;
			}
			const row = await outboxRow(outboxId);
			assert.notEqual(row.state, "failed", `the row must not end failed for an effect that happened (rounds: ${rounds.join(" | ")}, attempts ${row.attempts})`);
			assert.equal(await decisionState(decisionId), "applied");
			assert.equal((await taskRow(taskId)).status, "PAUSED");
		});
	});
});

describe("a lifecycle commit against a row that moved away from the state the workflow decided against", () => {
	test("the write is refused and parks: the row keeps the newer status, no event is written, and the workflow asks again after a pace", async () => {
		const outage: Outage = { failuresLeft: 0, failed: 0, persisted: 0 };
		await withTask(outage, async (taskId, handle) => {
			// The workflow's memory is CREATED; the row was moved to PAUSED (a transition the guard allows from CREATED) by something else before the first commit (temporal.md "Operations").
			await migratorClient`UPDATE tasks SET status = 'PAUSED', resume_to = 'CREATED' WHERE id = ${taskId}`;
			// The infra pace of the lifecycle is the schedule-to-close of PersistTaskEvent: 7 s here (the beforeAll timeout settings), so a round of
			// 8 s of fake time passes one pace. Two refused commits show that the workflow asked again and did not give up or overwrite.
			for (let round = 0; round < 50 && (outage.persisted ?? 0) < 2; round += 1) await env.sleep(8_000);
			assert.ok((outage.persisted ?? 0) >= 2, `the commit was asked again after a pace (calls: ${outage.persisted})`);
			assert.equal((await taskRow(taskId)).status, "PAUSED", "a stale baseline must not overwrite the newer status of the row");
			const lifecycleEvents = (await migratorClient<{ n: number }[]>`SELECT count(*)::int AS n FROM task_events WHERE task_id = ${taskId} AND dedupe_key LIKE 'lifecycle:%'`)[0]!.n;
			assert.equal(lifecycleEvents, 0, "a refused write leaves no event behind");
			assert.equal((await handle.query<TaskState, []>(stateQuery)).status, "CREATED", "the memory did not move on a refused write");
		}, false);
	});
});
