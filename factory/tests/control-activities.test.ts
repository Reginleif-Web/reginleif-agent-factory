import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { allTimeoutKeys, createActivityCatalog } from "../control/activity-catalog.ts";
import { createControlActivities, DecisionNotFoundError, ReadDecision, RecordDecisionOutcome, refusalCodes, type RefusalCode } from "../control/activities/index.ts";
import { TASK_CLOSED } from "../control/activities/refusal.ts";
import { migrate } from "../db/migrate.ts";
import { DedupeKeyConflict, StaleProjection, TaskRowConflictError, taskEventRepo, type TaskProjection } from "../db/repo/decisions.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { seedAcceptance, seedPassingReview } from "./review-evidence.ts";
import { startTimeSkipping, withWorker, workflowsPathOf } from "./temporal/bench.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let migratorClient: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof connectBench>;
let migratorRepo: Repo;
let controlRepo: Repo;

const ids = (n: number): string => `27000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const owner = ids(1);
const disabledOwner = ids(2);
const project = ids(3);
const task = ids(4);
let counter = 100;

// Inserts a decision and its outbox row the way the API does (one pair), as the migrator role.
const seedDecision = async (kind: string, extra: { revisionNumber?: number | null; payload?: unknown; actorId?: string | null; taskId?: string } = {}) => {
	const decisionId = ids(counter++);
	const outboxId = ids(counter++);
	const taskId = extra.taskId ?? task;
	const actorId = extra.actorId === undefined ? owner : extra.actorId;
	// A decision of the chief engineer has no owner: the check task_decisions_actor wants a chief engineer run of the task instead.
	const engineerRunId = actorId === null ? ids(counter++) : null;
	if (engineerRunId !== null) await migratorClient`INSERT INTO task_runs (id, task_id, role) VALUES (${engineerRunId}, ${taskId}, 'chief_engineer')`;
	const { decision } = await migratorRepo.decisions.record({
		decision: { id: decisionId, taskId, kind, actorId, engineerRunId, channel: engineerRunId === null ? "client" : "api", idempotencyKey: `key-${decisionId}`, requestHash: "h", deliveryState: "recorded", outboxId, revisionNumber: extra.revisionNumber ?? null, payload: extra.payload ?? {} },
		outbox: { id: outboxId, kind: "deliver_decision", taskId, decisionId, payload: { decision_id: decisionId }, state: "pending", attempts: 0 },
	});
	return decision;
};

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migratorClient = connectBench(bench.migratorUrl);
	migratorRepo = createRepo(drizzle(migratorClient));
	await migratorClient`INSERT INTO owners (id, name) VALUES (${owner}, 'active owner')`;
	await migratorClient`INSERT INTO owners (id, name, disabled_at) VALUES (${disabledOwner}, 'disabled owner', now())`;
	await migratorRepo.projects.create({ id: project, name: "activities-test", workspacePolicy: "worktree" });
	await migratorRepo.tasks.create({ id: task, projectId: project, title: "activities-test", priority: 1 }, { id: ids(5), requirements: "test", acceptanceCriteria: [], constraints: {} });
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
});

after(async () => {
	await controlClient?.end();
	await migratorClient?.end();
	await bench?.dispose();
});

describe("RecordDecisionOutcome", () => {
	test("the same call twice has one effect: one row_version bump, the first outcome stays", async () => {
		const decision = await seedDecision("pause");
		const first = await RecordDecisionOutcome(controlRepo, { decisionId: decision.id, outcome: "applied" });
		const afterFirst = await controlRepo.decisions.get(decision.id);
		const second = await RecordDecisionOutcome(controlRepo, { decisionId: decision.id, outcome: "applied" });
		const contradicting = await RecordDecisionOutcome(controlRepo, { decisionId: decision.id, outcome: "refused", refusalReason: "task_closed" });
		const afterAll = await controlRepo.decisions.get(decision.id);
		assert.equal(first.replayed, false);
		assert.equal(second.replayed, true);
		assert.equal(contradicting.replayed, true);
		assert.equal(contradicting.deliveryState, "applied");
		assert.equal(afterFirst?.rowVersion, BigInt(decision.rowVersion) + 1n);
		assert.equal(afterAll?.rowVersion, afterFirst?.rowVersion);
		assert.equal(afterAll?.deliveryState, "applied");
		assert.ok(afterAll?.resolvedAt && afterAll.deliveredAt);
	});

	test("a refused outcome stores its refusal code", async () => {
		const decision = await seedDecision("pause");
		const result = await RecordDecisionOutcome(controlRepo, { decisionId: decision.id, outcome: "refused", refusalReason: "not_allowed_in_state" });
		assert.equal(result.deliveryState, "refused");
		assert.equal((await controlRepo.decisions.get(decision.id))?.refusalReason, "not_allowed_in_state");
	});

	test("refuses a refused outcome without a known code, an applied one with a reason, and an unknown decision", async () => {
		const decision = await seedDecision("pause");
		await assert.rejects(RecordDecisionOutcome(controlRepo, { decisionId: decision.id, outcome: "refused" }), /refusal code/);
		await assert.rejects(RecordDecisionOutcome(controlRepo, { decisionId: decision.id, outcome: "refused", refusalReason: "because" }), /refusal code/);
		await assert.rejects(RecordDecisionOutcome(controlRepo, { decisionId: decision.id, outcome: "applied", refusalReason: "task_closed" }), /no refusal reason/);
		await assert.rejects(RecordDecisionOutcome(controlRepo, { decisionId: ids(9999), outcome: "applied" }), DecisionNotFoundError);
		assert.equal((await controlRepo.decisions.get(decision.id))?.deliveryState, "recorded");
	});

	test("af_control cannot write columns outside the four outcome columns, nor delete", async () => {
		const decision = await seedDecision("pause");
		for (const column of ["kind", "payload", "task_id", "revision_number", "outbox_id", "recorded_at"]) {
			await assert.rejects(controlClient.unsafe(`UPDATE task_decisions SET ${column} = ${column} WHERE id = '${decision.id}'`), (e: unknown) => (e as { code?: string }).code === "42501", column);
		}
		await assert.rejects(controlClient`DELETE FROM task_decisions WHERE id = ${decision.id}`, (e: unknown) => (e as { code?: string }).code === "42501");
		const [row] = await migratorClient`SELECT kind, delivery_state FROM task_decisions WHERE id = ${decision.id}`;
		assert.deepEqual({ ...row }, { kind: "pause", delivery_state: "recorded" });
	});
});

describe("ReadDecision refusals (database)", () => {
	const refusalOf = async (id: string) => (await ReadDecision(controlRepo, { decisionId: id })).refusal;

	test("an acceptable decision has no refusal and the read changes nothing", async () => {
		const decision = await seedDecision("pause");
		const before = await controlRepo.decisions.get(decision.id);
		const result = await ReadDecision(controlRepo, { decisionId: decision.id });
		assert.deepEqual({ refusal: result.refusal, taskStatus: result.taskStatus, currentRevision: result.currentRevision }, { refusal: null, taskStatus: "CREATED", currentRevision: 1 });
		assert.deepEqual(await controlRepo.decisions.get(decision.id), before);
	});

	test("not_allowed_in_state: approve while the task is not awaiting approval", async () => {
		assert.equal(await refusalOf((await seedDecision("approve", { revisionNumber: 1 })).id), "not_allowed_in_state");
	});

	test("revision_stale: a revision other than the task's current one", async () => {
		assert.equal(await refusalOf((await seedDecision("revise_requirements", { revisionNumber: 999 })).id), "revision_stale");
		assert.equal(await refusalOf((await seedDecision("revise_requirements", { revisionNumber: 1 })).id), null);
	});

	test("actor_not_allowed: a disabled owner", async () => {
		assert.equal(await refusalOf((await seedDecision("pause", { actorId: disabledOwner })).id), "actor_not_allowed");
	});

	test("already_resolved: a decision that has an outcome", async () => {
		const decision = await seedDecision("pause");
		await RecordDecisionOutcome(controlRepo, { decisionId: decision.id, outcome: "applied" });
		assert.equal(await refusalOf(decision.id), "already_resolved");
	});

	test("an unknown decision fails with DecisionNotFoundError", async () => {
		await assert.rejects(ReadDecision(controlRepo, { decisionId: ids(9998) }), DecisionNotFoundError);
	});
});

// D28 / F1: the workflow applies a decision as PersistTaskEvent (the `decision:<id>` event and the task row in one transaction),
// then RecordDecisionOutcome. A crash between the two leaves the effect committed and the decision row open; the replay's
// ReadDecision must recognise the application from the event instead of re-validating against the row its own first run changed.
const row = (over: Partial<TaskProjection>): TaskProjection => ({
	status: "CREATED", currentRevision: 1, blockKind: null, blockReason: null, blockHandler: null, resumeTo: null,
	pauseRequested: false, stopping: false, endUnconfirmed: false, assignedAgentId: null, completed: false, ...over,
});
// The projection the workflow's memory would hold for the row as it is now (the baseline a writer decides against).
const currentRow = async (taskId: string): Promise<TaskProjection> => {
	const [found] = await migratorClient`SELECT status, current_revision, block_kind, block_reason, block_handler, resume_to, pause_requested, stopping, end_unconfirmed, assigned_agent_id FROM tasks WHERE id = ${taskId}`;
	return {
		status: found!.status as string, currentRevision: Number(found!.current_revision), blockKind: found!.block_kind as string | null, blockReason: found!.block_reason as string | null,
		blockHandler: found!.block_handler as string | null, resumeTo: found!.resume_to as string | null, pauseRequested: found!.pause_requested as boolean,
		stopping: found!.stopping as boolean, endUnconfirmed: found!.end_unconfirmed as boolean, assignedAgentId: found!.assigned_agent_id as string | null, completed: false,
	};
};
// `expect` is the baseline the writer decided against; the default is the row as it is now (a setup step that owns the row).
const persistStep = async (taskId: string, dedupeKey: string, eventType: string, payload: unknown, projection: TaskProjection, writer: Repo["taskEvents"] = controlRepo.taskEvents, expect?: TaskProjection) =>
	writer.persist({ id: ids(counter++), taskId, runId: null, eventType, actorType: "workflow", actorId: null, payload, correlationId: null, dedupeKey }, { to: projection, expect: expect ?? await currentRow(taskId) });
// A task of its own, walked through legal transitions to the last projection of `path` (the moves the workflow made before the decision).
const taskAt = async (path: Partial<TaskProjection>[]): Promise<string> => {
	const taskId = ids(counter++);
	await migratorRepo.tasks.create({ id: taskId, projectId: project, title: "crash", priority: 1 }, { id: ids(counter++), requirements: "test", acceptanceCriteria: [], constraints: {} });
	for (const [index, step] of path.entries()) await persistStep(taskId, `setup:${index}`, "task_moved", {}, row(step));
	return taskId;
};
const toRunning: Partial<TaskProjection>[] = [{ status: "PLANNING" }, { status: "READY" }, { status: "ASSIGNED" }, { status: "RUNNING" }];

describe("ReadDecision after a crash between the effect and the outcome (database)", () => {
	// The first run of the workflow: the decision's event and its projection are committed, the outcome is not recorded (the crash).
	const appliedThenCrash = async (decision: { id: string; kind: string | null }, taskId: string, from: string, projection: TaskProjection) => {
		await persistStep(taskId, `decision:${decision.id}`, `decision_${decision.kind}`, { decisionId: decision.id, kind: decision.kind, from, to: projection.status, revision: projection.currentRevision }, projection);
		assert.equal((await controlRepo.decisions.get(decision.id))?.deliveryState, "recorded");
	};
	const replay = (id: string) => ReadDecision(controlRepo, { decisionId: id });

	test("resolve_block of a scope block: the task is no longer BLOCKED, the replay still sees it as applied", async () => {
		const taskId = await taskAt([{ status: "PLANNING" }, { status: "BLOCKED", blockKind: "scope", blockHandler: "owner", blockReason: "scope" }]);
		const decision = await seedDecision("resolve_block", { taskId, revisionNumber: 1, payload: { block_kind: "scope" } });
		assert.equal((await replay(decision.id)).refusal, null);
		await appliedThenCrash(decision, taskId, "BLOCKED", row({ status: "PLANNING" }));
		const result = await replay(decision.id);
		assert.deepEqual({ refusal: result.refusal, applied: result.applied }, { refusal: null, applied: { from: "BLOCKED", to: "PLANNING" } });
	});

	test("resolve_block by the chief engineer: the block the engineer handled is gone", async () => {
		const taskId = await taskAt([...toRunning, { status: "BLOCKED", blockKind: "execution", blockHandler: "chief_engineer", blockReason: "failed" }]);
		const decision = await seedDecision("resolve_block", { taskId, revisionNumber: 1, actorId: null, payload: { block_kind: "execution" } });
		assert.equal((await replay(decision.id)).refusal, null);
		await appliedThenCrash(decision, taskId, "BLOCKED", row({ status: "ASSIGNED" }));
		const result = await replay(decision.id);
		assert.deepEqual({ refusal: result.refusal, applied: result.applied }, { refusal: null, applied: { from: "BLOCKED", to: "ASSIGNED" } });
	});

	test("revise_requirements: the effect raised the task's revision past the decision's", async () => {
		const taskId = await taskAt([{ status: "PLANNING" }]);
		const decision = await seedDecision("revise_requirements", { taskId, revisionNumber: 1, payload: { requirements: "new" } });
		await appliedThenCrash(decision, taskId, "PLANNING", row({ status: "PLANNING", currentRevision: 2 }));
		const result = await replay(decision.id);
		assert.deepEqual({ refusal: result.refusal, applied: result.applied }, { refusal: null, applied: { from: "PLANNING", to: "PLANNING" } });
	});

	test("approve: the task reached ACCEPTED (final), the replay is not TaskClosed", async () => {
		// Migration 0028: the move to AWAITING_APPROVAL needs a passing review of the task, and ACCEPTED the acceptance row naming it.
		const taskId = await taskAt([...toRunning, { status: "VERIFYING" }]);
		await seedPassingReview(migratorClient, taskId);
		await persistStep(taskId, "setup:review", "task_moved", {}, row({ status: "AWAITING_APPROVAL" }));
		const decision = await seedDecision("approve", { taskId, revisionNumber: 1 });
		await seedAcceptance(migratorClient, taskId);
		await appliedThenCrash(decision, taskId, "AWAITING_APPROVAL", row({ status: "ACCEPTED", completed: true }));
		const result = await replay(decision.id);
		assert.deepEqual({ refusal: result.refusal, applied: result.applied }, { refusal: null, applied: { from: "AWAITING_APPROVAL", to: "ACCEPTED" } });
	});

	test("pause: the task is PAUSED, which refuses a second pause", async () => {
		const taskId = await taskAt(toRunning);
		const decision = await seedDecision("pause", { taskId });
		await appliedThenCrash(decision, taskId, "RUNNING", row({ status: "PAUSED", resumeTo: "RUNNING" }));
		const result = await replay(decision.id);
		assert.deepEqual({ refusal: result.refusal, applied: result.applied }, { refusal: null, applied: { from: "RUNNING", to: "PAUSED" } });
	});

	test("the event of another task or another decision does not make a decision applied", async () => {
		const taskId = await taskAt([{ status: "PLANNING" }]);
		const other = await seedDecision("pause", { taskId });
		const decision = await seedDecision("pause", { taskId });
		await appliedThenCrash(other, taskId, "PLANNING", row({ status: "PAUSED", resumeTo: "PLANNING" }));
		assert.equal((await replay(decision.id)).applied, null);
		assert.equal((await replay(decision.id)).refusal, "not_allowed_in_state");
	});

	test("a refused decision whose outcome was recorded returns its stored refusal, not already_resolved", async () => {
		const decision = await seedDecision("approve", { revisionNumber: 1 });
		await RecordDecisionOutcome(controlRepo, { decisionId: decision.id, outcome: "refused", refusalReason: "not_allowed_in_state" });
		const result = await replay(decision.id);
		assert.deepEqual({ refusal: result.refusal, applied: result.applied }, { refusal: "not_allowed_in_state", applied: null });
	});
});

// database.md "Optimistic check": the projection update carries `row_version = $read`; a zero-row update is a conflict, the writer re-reads
// and retries once, never overwrites a newer status. `afterRead` is the repo's test seam between the row read and the guarded update.
describe("projectTask row_version check (database)", () => {
	const versionOf = async (taskId: string): Promise<{ status: string; version: number; title: string }> => {
		const [found] = await migratorClient`SELECT status, row_version, title FROM tasks WHERE id = ${taskId}`;
		return { status: found!.status as string, version: Number(found!.row_version), title: found!.title as string };
	};
	const eventsOf = async (taskId: string, key: string): Promise<number> =>
		(await migratorClient`SELECT 1 FROM task_events WHERE task_id = ${taskId} AND dedupe_key = ${key}`).length;
	// A concurrent writer (the API: another workflow-unowned column) that bumps the version between the workflow's read and its update.
	const bump = (taskId: string) => migratorClient`UPDATE tasks SET title = ${`renamed-${counter++}`}, row_version = row_version + 1 WHERE id = ${taskId}`;

	test("one conflict on a column the workflow does not own: re-read, retry, applied once", async () => {
		const taskId = await taskAt([]);
		const before = await versionOf(taskId);
		const writer = taskEventRepo(drizzle(controlClient), { afterRead: async (attempt) => { if (attempt === 1) await bump(taskId); } });
		await persistStep(taskId, "conflict:1", "task_moved", {}, row({ status: "PLANNING" }), writer);
		const after = await versionOf(taskId);
		assert.deepEqual({ status: after.status, version: after.version, events: await eventsOf(taskId, "conflict:1") }, { status: "PLANNING", version: before.version + 2, events: 1 });
		assert.notEqual(after.title, before.title);
	});

	test("a conflict on every attempt: a retryable TaskRowConflictError, the event is rolled back, the row keeps its status", async () => {
		const taskId = await taskAt([]);
		const writer = taskEventRepo(drizzle(controlClient), { afterRead: async () => { await bump(taskId); } });
		await assert.rejects(persistStep(taskId, "conflict:2", "task_moved", {}, row({ status: "PLANNING" }), writer), TaskRowConflictError);
		assert.deepEqual({ status: (await versionOf(taskId)).status, events: await eventsOf(taskId, "conflict:2") }, { status: "CREATED", events: 0 });
	});

	test("the status moved under the writer: a non-retried StaleProjection, the newer status is kept, nothing is written", async () => {
		const taskId = await taskAt([{ status: "PLANNING" }]);
		const writer = taskEventRepo(drizzle(controlClient), {
			afterRead: async (attempt) => {
				if (attempt === 1) await migratorClient`UPDATE tasks SET status = 'READY', row_version = row_version + 1 WHERE id = ${taskId}`;
			},
		});
		await assert.rejects(persistStep(taskId, "conflict:3", "task_moved", {}, row({ status: "PAUSED", resumeTo: "PLANNING" }), writer, row({ status: "PLANNING" })), StaleProjection);
		assert.deepEqual({ status: (await versionOf(taskId)).status, events: await eventsOf(taskId, "conflict:3") }, { status: "READY", events: 0 });
	});

	// F4 (a retry of the activity): the first run's transaction rolled back, the row moved meanwhile, and the retry opens a new transaction.
	// It carries the baseline of the workflow's decision, so it must not take the newer row as its own baseline and overwrite it.
	test("a retry after the row moved on: the baseline is the workflow's, not the row's, so the newer status is never overwritten", async () => {
		const taskId = await taskAt([{ status: "PLANNING" }]);
		const decided = row({ status: "PLANNING" });
		await migratorClient`UPDATE tasks SET status = 'READY', row_version = row_version + 1 WHERE id = ${taskId}`;
		await assert.rejects(persistStep(taskId, "conflict:4", "task_moved", {}, row({ status: "PAUSED", resumeTo: "PLANNING" }), controlRepo.taskEvents, decided), StaleProjection);
		assert.deepEqual({ status: (await versionOf(taskId)).status, events: await eventsOf(taskId, "conflict:4") }, { status: "READY", events: 0 });
	});

	test("a row already at the projection to write (the first run committed it): a no-op, the event is stored once, the version does not move", async () => {
		const taskId = await taskAt([{ status: "PLANNING" }]);
		const decided = row({ status: "PLANNING" });
		const target = row({ status: "PAUSED", resumeTo: "PLANNING" });
		await persistStep(taskId, "conflict:5", "task_moved", {}, target, controlRepo.taskEvents, decided);
		const first = await versionOf(taskId);
		// The same event again (a redelivery) and a different key that targets the row's current projection: neither writes the row.
		await persistStep(taskId, "conflict:5", "task_moved", {}, target, controlRepo.taskEvents, decided);
		await persistStep(taskId, "conflict:6", "task_moved", {}, target, controlRepo.taskEvents, decided);
		assert.deepEqual({ version: (await versionOf(taskId)).version, status: (await versionOf(taskId)).status, events: await eventsOf(taskId, "conflict:5") }, { version: first.version, status: "PAUSED", events: 1 });
	});

	// A dedupe key names one event. The same key with other content is two different facts claiming one slot: it must never be answered
	// with the stored row as if it were the caller's (the caller would believe its own content was written). The same content is a redelivery.
	test("the same (task, key) with other content: a DedupeKeyConflict, nothing is written; the same content or adoptStored returns the stored row", async () => {
		const taskId = await taskAt([]);
		const first = await persistStep(taskId, "dedupe:1", "task_moved", { from: "CREATED", to: "PLANNING" }, row({ status: "PLANNING" }));
		const after = await versionOf(taskId);
		const again = await persistStep(taskId, "dedupe:1", "task_moved", { to: "PLANNING", from: "CREATED" }, row({ status: "PLANNING" }));
		assert.equal(again.id, first.id);
		await assert.rejects(persistStep(taskId, "dedupe:1", "task_moved", { from: "CREATED", to: "READY" }, row({ status: "PLANNING" })), (error: unknown) => error instanceof DedupeKeyConflict && error.dedupeKey === "dedupe:1" && error.taskId === taskId);
		await assert.rejects(persistStep(taskId, "dedupe:1", "task_paused", { from: "CREATED", to: "PLANNING" }, row({ status: "PLANNING" })), DedupeKeyConflict);
		const adopted = await controlRepo.taskEvents.persist({ id: ids(counter++), taskId, runId: null, eventType: "other", actorType: "workflow", actorId: null, payload: { other: true }, correlationId: null, dedupeKey: "dedupe:1" }, undefined, { adoptStored: true });
		assert.equal(adopted.id, first.id);
		assert.deepEqual({ events: await eventsOf(taskId, "dedupe:1"), version: (await versionOf(taskId)).version }, { events: 1, version: after.version });
	});
});

// The remaining codes need task states and an engineer run that the bench database cannot reach without the workflow;
// the check order is exercised against the handler's inputs through a stub repo.
describe("ReadDecision refusals (stub rows)", () => {
	type Row = Record<string, unknown>;
	const stub = (decision: Row, task: Row | undefined, ownerActive = true) => ({
		decisions: { get: async () => ({ id: "d", taskId: "t", deliveryState: "recorded", actorId: "o", revisionNumber: 1, payload: {}, ...decision }) },
		tasks: { get: async () => (task === undefined ? undefined : { status: "BLOCKED", currentRevision: 1, blockKind: "execution", blockHandler: "owner", ...task }) },
		owners: { activeById: async () => (ownerActive ? {} : undefined) },
		taskEvents: { byDedupeKey: async () => undefined },
	}) as unknown as Parameters<typeof ReadDecision>[0];
	const run = async (repo: Parameters<typeof ReadDecision>[0]) => (await ReadDecision(repo, { decisionId: "d" })).refusal;

	test("block_kind_mismatch: a choice of another kind than the block's", async () => {
		assert.equal(await run(stub({ kind: "resolve_block", payload: { block_kind: "usage_limit" } }, {})), "block_kind_mismatch");
		assert.equal(await run(stub({ kind: "resolve_block", payload: { block_kind: "execution" } }, {})), null);
	});

	test("block_handled: the chief engineer after the owner took the block; allowed while it handles it", async () => {
		assert.equal(await run(stub({ kind: "resolve_block", actorId: null }, { blockHandler: "owner" })), "block_handled");
		assert.equal(await run(stub({ kind: "resolve_block", actorId: null }, { blockHandler: "chief_engineer" })), null);
	});

	test("actor_not_allowed: an engineer deciding anything but resolve_block", async () => {
		assert.equal(await run(stub({ kind: "approve", actorId: null }, { status: "AWAITING_APPROVAL" })), "actor_not_allowed");
	});

	test("task_closed is not a ReadDecision outcome: a final task and a task that is gone fail with TaskClosed (the relay owns it)", async () => {
		const isTaskClosed = (e: unknown) => (e as { type?: string; nonRetryable?: boolean }).type === TASK_CLOSED && (e as { nonRetryable?: boolean }).nonRetryable === true;
		await assert.rejects(run(stub({ kind: "pause" }, { status: "CANCELLED" })), isTaskClosed);
		await assert.rejects(run(stub({ kind: "pause" }, undefined)), isTaskClosed);
	});

	test("not_allowed_in_state: PAUSED allows only resume, cancel, add_feedback, revise_requirements", async () => {
		assert.equal(await run(stub({ kind: "pause" }, { status: "PAUSED" })), "not_allowed_in_state");
		assert.equal(await run(stub({ kind: "resume" }, { status: "PAUSED" })), null);
		assert.equal(await run(stub({ kind: "resolve_block" }, { status: "RUNNING" })), "not_allowed_in_state");
	});

	test("every refusal code is a code the handler can name", () => {
		const named: RefusalCode[] = ["not_allowed_in_state", "revision_stale", "actor_not_allowed", "already_resolved", "block_kind_mismatch", "block_handled", "task_closed", "invalid_payload", "stale_projection", "dedupe_conflict"];
		assert.deepEqual([...refusalCodes], named);
	});
});

describe("local activities on the temporal bench", () => {
	let env: TestWorkflowEnvironment;
	before(async () => {
		env = await startTimeSkipping();
	});
	after(async () => {
		await env?.teardown();
	});

	test("a workflow calls ReadDecision through proxyLocalActivities with the timeout of act.ReadDecision.S", async () => {
		// The settings act.<Name>.* are not seeded by a migration (the catalog has no defaults), so the test sets them: 7 s
		// is arbitrary for an in-memory bench; the workflow only needs a positive bound.
		for (const key of allTimeoutKeys()) await migratorRepo.settings.set(key, 7, owner);
		const catalog = createActivityCatalog(await controlRepo.settings.snapshot(allTimeoutKeys()));
		const decision = await seedDecision("revise_requirements", { revisionNumber: 999 });
		const result = await withWorker(
			{ env, taskQueue: "control-activities", workflowsPath: workflowsPathOf(new URL("./temporal/read-decision-workflow.ts", import.meta.url).href), activities: createControlActivities(controlRepo, drizzle(controlClient)) },
			() => env.client.workflow.execute("ReadDecisionWorkflow", { taskQueue: "control-activities", workflowId: "read-decision-bench", args: [{ decisionId: decision.id, startToCloseSeconds: catalog.timeouts("ReadDecision").S }] }),
		);
		assert.equal(result.decisionId, decision.id);
		assert.equal(result.refusal, "revision_stale");
	});
});
