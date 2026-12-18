// The kind of a task (database.md "Task kind", migration 0031): `code` is judged by the review evidence of 0025 and 0029 exactly as before; `generation` makes files
// or text for the owner, has no review, and is accepted only by the owner (never by a policy). The kind is fixed when the task is made.
// Probe category `review-same-subject` for the code half (the regression of 0029), `generation-never-auto` for the generation half.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "../db/migrate.ts";
import { ApprovalEvidenceMissing, type TaskProjection } from "../db/repo/decisions.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { seedPassingReview } from "./review-evidence.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let migrator: ReturnType<typeof connectBench>;
let control: ReturnType<typeof connectBench>;
let repo: Repo;
let migratorRepo: Repo;
const owner = randomUUID();

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migrator = connectBench(bench.migratorUrl);
	control = connectBench(bench.controlUrl);
	repo = createRepo(drizzle(control));
	migratorRepo = createRepo(drizzle(migrator));
	await migrator`INSERT INTO owners (id, name) VALUES (${owner}, 'owner')`;
});
after(async () => {
	await control?.end();
	await migrator?.end();
	await (await benchPromise)?.dispose();
});

const taskOf = async (kind: "code" | "generation", status: string): Promise<string> => {
	const task = randomUUID();
	await migrator`INSERT INTO tasks (id, depth, status, kind) VALUES (${task}, 0, ${status}, ${kind})`;
	return task;
};
const statusOf = async (task: string): Promise<string> => (await migrator`SELECT status FROM tasks WHERE id = ${task}`)[0]!.status as string;
const approveDecision = async (task: string): Promise<string> => {
	const id = randomUUID(), outbox = randomUUID();
	await migratorRepo.decisions.record({
		decision: { id, taskId: task, kind: "approve", actorId: owner, channel: "client", idempotencyKey: `key-${id}`, requestHash: "h", deliveryState: "recorded", outboxId: outbox, revisionNumber: 1, payload: {} },
		outbox: { id: outbox, kind: "deliver_decision", taskId: task, decisionId: id, payload: { decision_id: id }, state: "pending", attempts: 0 },
	});
	return id;
};
const currentRow = async (task: string): Promise<TaskProjection> => {
	const [found] = await migrator`SELECT status, current_revision, block_kind, block_reason, block_handler, resume_to, pause_requested, stopping, end_unconfirmed, assigned_agent_id FROM tasks WHERE id = ${task}`;
	return {
		status: found!.status as string, currentRevision: found!.current_revision as number, blockKind: found!.block_kind as string | null, blockReason: found!.block_reason as string | null,
		blockHandler: found!.block_handler as string | null, resumeTo: found!.resume_to as string | null, pauseRequested: found!.pause_requested as boolean,
		stopping: found!.stopping as boolean, endUnconfirmed: found!.end_unconfirmed as boolean, assignedAgentId: found!.assigned_agent_id as string | null, completed: false,
	};
};
// The workflow's commit of ACCEPTED, as PersistTaskEvent hands it to the repo (the production path of an approval).
const accept = async (task: string, decisionId: string) => repo.taskEvents.persist(
	{ id: randomUUID(), taskId: task, runId: null, eventType: "lifecycle_approval_confirmed", actorType: "workflow", actorId: null, payload: { decisionId }, correlationId: null, dedupeKey: "approval" },
	{ to: { ...(await currentRow(task)), status: "ACCEPTED", completed: true }, expect: await currentRow(task) }, { effect: { kind: "approval", decisionId } },
);
const policyId = async (): Promise<string> => {
	const id = randomUUID();
	await migrator`INSERT INTO execution_policies (id, version) VALUES (${id}, (SELECT coalesce(max(version), 0) + 1 FROM execution_policies WHERE project_id IS NULL))`;
	return id;
};

describe("the kind of a task", () => {
	it("is `code` unless the task is made as a generation, and only those two exist", async () => {
		const task = randomUUID();
		await migrator`INSERT INTO tasks (id, depth, status) VALUES (${task}, 0, 'CREATED')`;
		assert.equal((await migrator`SELECT kind FROM tasks WHERE id = ${task}`)[0]!.kind, "code");
		await assert.rejects(migrator`INSERT INTO tasks (id, depth, status, kind) VALUES (${randomUUID()}, 0, 'CREATED', 'video')`, /tasks_kind/);
	});

	it("never changes after the insert, in either direction", async () => {
		const code = await taskOf("code", "CREATED");
		const generation = await taskOf("generation", "CREATED");
		await assert.rejects(migrator`UPDATE tasks SET kind = 'generation' WHERE id = ${code}`, /kind of a task never changes/);
		await assert.rejects(migrator`UPDATE tasks SET kind = 'code' WHERE id = ${generation}`, /kind of a task never changes/);
		// The roles of the API and the control component have no right to write the column at all (their grants on `tasks` are per column and 0031 adds none).
		await assert.rejects(control`UPDATE tasks SET kind = 'generation' WHERE id = ${code}`, /permission denied/);
		// An update that writes the same kind, or none, is no change.
		await migrator`UPDATE tasks SET kind = 'code', title = 'same' WHERE id = ${code}`;
		assert.equal((await migrator`SELECT kind FROM tasks WHERE id = ${code}`)[0]!.kind, "code");
	});
});

describe("a code task: the review evidence of 0029, as before", () => {
	it("is refused an acceptance row that names no review, whoever writes it", async () => {
		const task = await taskOf("code", "AWAITING_APPROVAL");
		await assert.rejects(migrator`INSERT INTO task_approvals (id, task_id, decision) VALUES (${randomUUID()}, ${task}, 'accept')`, /task_approvals_review/i);
		await assert.rejects(migrator`INSERT INTO task_approvals (id, task_id, decision, approval_type, policy_id) VALUES (${randomUUID()}, ${task}, 'accept', 'policy_auto', ${await policyId()})`, /task_approvals_review/i);
	});

	it("does not reach AWAITING_APPROVAL or ACCEPTED without the passing review of its latest round", async () => {
		const verifying = await taskOf("code", "VERIFYING");
		await assert.rejects(migrator`UPDATE tasks SET status = 'AWAITING_APPROVAL' WHERE id = ${verifying}`, /must rely on a review/i);
		const awaiting = await taskOf("code", "AWAITING_APPROVAL");
		await assert.rejects(migrator`UPDATE tasks SET status = 'ACCEPTED' WHERE id = ${awaiting}`, /acceptance row/i);
		await assert.rejects(accept(awaiting, await approveDecision(awaiting)), ApprovalEvidenceMissing);
		assert.equal(await statusOf(awaiting), "AWAITING_APPROVAL");
	});

	it("is accepted on a passing independent review, the row naming it", async () => {
		const task = await taskOf("code", "AWAITING_APPROVAL");
		const review = await seedPassingReview(migrator, task);
		await accept(task, await approveDecision(task));
		assert.equal(await statusOf(task), "ACCEPTED");
		const rows = await migrator`SELECT review_id, approval_type FROM task_approvals WHERE task_id = ${task}`;
		assert.deepEqual(rows.map((r) => ({ ...r })), [{ review_id: review, approval_type: "manual" }]);
	});
});

describe("the review gap function", () => {
	it("finds no gap in no review for a generation task, and a gap for a code task", async () => {
		const generation = await taskOf("generation", "AWAITING_APPROVAL"), code = await taskOf("code", "AWAITING_APPROVAL");
		assert.equal((await migrator`SELECT af_0029_review_gap(${generation}::uuid, NULL) AS gap`)[0]!.gap, null);
		assert.match((await migrator`SELECT af_0029_review_gap(${code}::uuid, NULL) AS gap`)[0]!.gap as string, /must rely on a review of the task/);
	});
});

describe("a generation task", () => {
	it("reaches AWAITING_APPROVAL on its checks, with no review", async () => {
		const task = await taskOf("generation", "VERIFYING");
		await migrator`UPDATE tasks SET status = 'AWAITING_APPROVAL' WHERE id = ${task}`;
		assert.equal(await statusOf(task), "AWAITING_APPROVAL");
	});

	it("is accepted by the owner's approval with no review, the row naming none", async () => {
		const task = await taskOf("generation", "AWAITING_APPROVAL");
		await accept(task, await approveDecision(task));
		assert.equal(await statusOf(task), "ACCEPTED");
		const rows = await migrator`SELECT review_id, approval_type, actor_id FROM task_approvals WHERE task_id = ${task}`;
		assert.deepEqual(rows.map((r) => ({ ...r })), [{ review_id: null, approval_type: "manual", actor_id: owner }]);
	});

	it("is never accepted by a policy: not by a row, not by an unspecified type", async () => {
		const task = await taskOf("generation", "AWAITING_APPROVAL");
		await assert.rejects(migrator`INSERT INTO task_approvals (id, task_id, decision, approval_type, policy_id) VALUES (${randomUUID()}, ${task}, 'accept', 'policy_auto', ${await policyId()})`, /only by the owner/);
		await assert.rejects(migrator`INSERT INTO task_approvals (id, task_id, decision) VALUES (${randomUUID()}, ${task}, 'accept')`, /only by the owner/);
		assert.equal((await migrator`SELECT 1 FROM task_approvals WHERE task_id = ${task}`).length, 0);
	});

	it("is not moved to ACCEPTED without the owner's row, even when a policy row got in by another way", async () => {
		const task = await taskOf("generation", "AWAITING_APPROVAL");
		await assert.rejects(migrator`UPDATE tasks SET status = 'ACCEPTED' WHERE id = ${task}`, /acceptance row of the owner/);
		// The status trigger is a layer of its own: with the row guard off, a policy row is still not the owner's acceptance.
		await migrator`ALTER TABLE task_approvals DISABLE TRIGGER task_approvals_review`;
		try {
			await migrator`INSERT INTO task_approvals (id, task_id, decision, approval_type, policy_id) VALUES (${randomUUID()}, ${task}, 'accept', 'policy_auto', ${await policyId()})`;
		} finally {
			await migrator`ALTER TABLE task_approvals ENABLE TRIGGER task_approvals_review`;
		}
		await assert.rejects(migrator`UPDATE tasks SET status = 'ACCEPTED' WHERE id = ${task}`, /only by the owner/);
		assert.equal(await statusOf(task), "AWAITING_APPROVAL");
	});

	it("still judges a review that is named: a review of another task does not count", async () => {
		const generation = await taskOf("generation", "AWAITING_APPROVAL");
		const other = await taskOf("code", "VERIFYING");
		const foreign = await seedPassingReview(migrator, other);
		const decision = await approveDecision(generation);
		await assert.rejects(migrator`INSERT INTO task_approvals (id, task_id, decision, approval_type, decision_id, actor_id, review_id) VALUES (${randomUUID()}, ${generation}, 'accept', 'manual', ${decision}, ${owner}, ${foreign})`, /same task/);
	});
});
