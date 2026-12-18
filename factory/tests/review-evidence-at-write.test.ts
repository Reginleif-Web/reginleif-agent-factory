// Probe category `review-same-subject` (testing.md), the part held at the write that changes the task: the acceptance of a task and its move to the
// owner's approval need a passing, independent review of the task's latest round, and the database refuses the status change without it. The production
// acceptance (PersistTaskEvent with the approval effect, as af_control) writes the row naming that review in the transaction of the status change.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "../db/migrate.ts";
import { ApprovalEvidenceMissing, type TaskProjection } from "../db/repo/decisions.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let migrator: ReturnType<typeof connectBench>;
let control: ReturnType<typeof connectBench>;
let repo: Repo;
let migratorRepo: Repo;
const owner = randomUUID();
const author = randomUUID(), reviewer = randomUUID();

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migrator = connectBench(bench.migratorUrl);
	control = connectBench(bench.controlUrl);
	repo = createRepo(drizzle(control));
	migratorRepo = createRepo(drizzle(migrator));
	await migrator`INSERT INTO owners (id, name) VALUES (${owner}, 'owner')`;
	await migrator`INSERT INTO agents (id, provider) VALUES (${author}, 'provider-a'), (${reviewer}, 'provider-b')`;
});
after(async () => {
	await control?.end();
	await migrator?.end();
	await (await benchPromise)?.dispose();
});

// A task in `status` with an implementer run of provider-a, as the lifecycle leaves it before its reviews.
const taskIn = async (status: string): Promise<string> => {
	const task = randomUUID();
	await migrator`INSERT INTO tasks (id, depth, status) VALUES (${task}, 0, ${status})`;
	await migrator`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${randomUUID()}, ${task}, ${author}, 'implementer')`;
	return task;
};
// A review of the task by the independent reviewer (provider-b) in `round`; the later one is the later insert, as in production.
const review = async (task: string, round: number, verdict: "pass" | "fail", disputes: string | null = null): Promise<string> => {
	const run = randomUUID(), id = randomUUID();
	await migrator`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${run}, ${task}, ${reviewer}, 'reviewer')`;
	await migrator`INSERT INTO task_reviews (id, task_id, run_id, reviewer_id, round, disputes_review_id, verdict) VALUES (${id}, ${task}, ${run}, ${reviewer}, ${round}, ${disputes}, ${verdict})`;
	return id;
};
const approveDecision = async (task: string): Promise<string> => {
	const id = randomUUID(), outbox = randomUUID();
	await migratorRepo.decisions.record({
		decision: { id, taskId: task, kind: "approve", actorId: owner, channel: "client", idempotencyKey: `key-${id}`, requestHash: "h", deliveryState: "recorded", outboxId: outbox, revisionNumber: 1, payload: {} },
		outbox: { id: outbox, kind: "deliver_decision", taskId: task, decisionId: id, payload: { decision_id: id }, state: "pending", attempts: 0 },
	});
	return id;
};
// The projection the workflow's memory would hold for the row as it is now (the baseline a writer decides against).
const currentRow = async (task: string): Promise<TaskProjection> => {
	const [found] = await migrator`SELECT status, current_revision, block_kind, block_reason, block_handler, resume_to, pause_requested, stopping, end_unconfirmed, assigned_agent_id FROM tasks WHERE id = ${task}`;
	return {
		status: found!.status as string, currentRevision: found!.current_revision as number, blockKind: found!.block_kind as string | null, blockReason: found!.block_reason as string | null,
		blockHandler: found!.block_handler as string | null, resumeTo: found!.resume_to as string | null, pauseRequested: found!.pause_requested as boolean,
		stopping: found!.stopping as boolean, endUnconfirmed: found!.end_unconfirmed as boolean, assignedAgentId: found!.assigned_agent_id as string | null, completed: false,
	};
};
const statusOf = async (task: string): Promise<string> => (await migrator`SELECT status FROM tasks WHERE id = ${task}`)[0]!.status as string;
// The workflow's commit of ACCEPTED, as PersistTaskEvent hands it to the repo.
const accept = async (task: string, decisionId: string, key = "approval") => repo.taskEvents.persist(
	{ id: randomUUID(), taskId: task, runId: null, eventType: "lifecycle_approval_confirmed", actorType: "workflow", actorId: null, payload: { decisionId }, correlationId: null, dedupeKey: key },
	{ to: { ...(await currentRow(task)), status: "ACCEPTED", completed: true }, expect: await currentRow(task) }, { effect: { kind: "approval", decisionId } },
);

describe("the production acceptance", () => {
	it("writes the row naming the latest passing review in the transaction of the status change", async () => {
		const task = await taskIn("AWAITING_APPROVAL");
		await review(task, 1, "fail");
		const passing = await review(task, 2, "pass");
		const decision = await approveDecision(task);
		await accept(task, decision);
		const rows = await migrator`SELECT review_id, decision_id, actor_id, decision, approval_type FROM task_approvals WHERE task_id = ${task}`;
		assert.deepEqual(rows.map((r) => ({ ...r })), [{ review_id: passing, decision_id: decision, actor_id: owner, decision: "accept", approval_type: "manual" }]);
		assert.equal(await statusOf(task), "ACCEPTED");
		// A redelivery of the same event writes nothing again.
		await accept(task, decision);
		assert.equal((await migrator`SELECT 1 FROM task_approvals WHERE task_id = ${task}`).length, 1);
	});

	it("cannot accept after a failed later round: a round-1 pass does not carry over, nothing is written", async () => {
		const task = await taskIn("AWAITING_APPROVAL");
		await review(task, 1, "pass");
		await review(task, 2, "fail");
		const decision = await approveDecision(task);
		await assert.rejects(accept(task, decision), ApprovalEvidenceMissing);
		assert.equal(await statusOf(task), "AWAITING_APPROVAL");
		assert.equal((await migrator`SELECT 1 FROM task_approvals WHERE task_id = ${task}`).length, 0);
		assert.equal((await migrator`SELECT 1 FROM task_events WHERE task_id = ${task}`).length, 0, "the event rolled back with the rest");
	});

	it("cannot accept a task that has no review at all", async () => {
		const task = await taskIn("AWAITING_APPROVAL");
		await assert.rejects(accept(task, await approveDecision(task)), ApprovalEvidenceMissing);
		assert.equal(await statusOf(task), "AWAITING_APPROVAL");
	});
});

describe("the database at the status change", () => {
	it("refuses ACCEPTED with no acceptance row, and with a row of an older round", async () => {
		const task = await taskIn("AWAITING_APPROVAL");
		const first = await review(task, 1, "pass");
		await assert.rejects(migrator`UPDATE tasks SET status = 'ACCEPTED' WHERE id = ${task}`, /acceptance row/i);
		// The row was written while round 1 was the latest; round 2 failed afterwards, so the evidence is no longer the current one.
		await migrator`INSERT INTO task_approvals (id, task_id, decision, review_id) VALUES (${randomUUID()}, ${task}, 'accept', ${first})`;
		await review(task, 2, "fail");
		await assert.rejects(migrator`UPDATE tasks SET status = 'ACCEPTED' WHERE id = ${task}`, /latest round/i);
		assert.equal(await statusOf(task), "AWAITING_APPROVAL");
	});

	it("refuses an acceptance row that relies on an older passing review, and one that relies on a settling review", async () => {
		const task = await taskIn("AWAITING_APPROVAL");
		const first = await review(task, 1, "pass");
		const second = await review(task, 2, "fail");
		await assert.rejects(migrator`INSERT INTO task_approvals (id, task_id, decision, review_id) VALUES (${randomUUID()}, ${task}, 'accept', ${first})`, /latest round/i);
		const settling = await review(task, 2, "pass", second);
		await assert.rejects(migrator`INSERT INTO task_approvals (id, task_id, decision, review_id) VALUES (${randomUUID()}, ${task}, 'accept', ${settling})`, /settling/i);
	});

	it("accepts ACCEPTED on a row that names the latest passing review", async () => {
		const task = await taskIn("AWAITING_APPROVAL");
		const passing = await review(task, 1, "pass");
		await migrator`INSERT INTO task_approvals (id, task_id, decision, review_id) VALUES (${randomUUID()}, ${task}, 'accept', ${passing})`;
		await migrator`UPDATE tasks SET status = 'ACCEPTED' WHERE id = ${task}`;
		assert.equal(await statusOf(task), "ACCEPTED");
	});

	it("moves a task from VERIFYING to AWAITING_APPROVAL only on a passing latest review", async () => {
		const task = await taskIn("VERIFYING");
		await assert.rejects(migrator`UPDATE tasks SET status = 'AWAITING_APPROVAL' WHERE id = ${task}`, /review/i);
		await review(task, 1, "fail");
		await assert.rejects(migrator`UPDATE tasks SET status = 'AWAITING_APPROVAL' WHERE id = ${task}`, /verdict pass/i);
		await review(task, 2, "pass");
		await migrator`UPDATE tasks SET status = 'AWAITING_APPROVAL' WHERE id = ${task}`;
		assert.equal(await statusOf(task), "AWAITING_APPROVAL");
	});
});

describe("the move into the gated state, whatever the previous state", () => {
	it("refuses PAUSED to AWAITING_APPROVAL (a resume) on a task with no passing latest review, and lets it through on one", async () => {
		const task = randomUUID();
		await migrator`INSERT INTO tasks (id, depth, status, resume_to) VALUES (${task}, 0, 'PAUSED', 'AWAITING_APPROVAL')`;
		await migrator`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${randomUUID()}, ${task}, ${author}, 'implementer')`;
		await assert.rejects(migrator`UPDATE tasks SET status = 'AWAITING_APPROVAL', resume_to = NULL WHERE id = ${task}`, /review/i);
		await review(task, 1, "fail");
		await assert.rejects(migrator`UPDATE tasks SET status = 'AWAITING_APPROVAL', resume_to = NULL WHERE id = ${task}`, /verdict pass/i);
		assert.equal(await statusOf(task), "PAUSED");
		await review(task, 2, "pass");
		await migrator`UPDATE tasks SET status = 'AWAITING_APPROVAL', resume_to = NULL WHERE id = ${task}`;
		assert.equal(await statusOf(task), "AWAITING_APPROVAL");
	});
});

describe("a finding outcome", () => {
	it("is refused when it names no run or no review: the run it answers is part of the fact", async () => {
		const task = await taskIn("REWORK_REQUIRED");
		const failed = await review(task, 1, "fail");
		await assert.rejects(migrator`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome) VALUES (${randomUUID()}, ${failed}, 'a', 'accepted')`, /name the review it answers and the run/i);
		const run = (await migrator`SELECT id FROM task_runs WHERE task_id = ${task} AND role = 'implementer'`)[0]!.id as string;
		await assert.rejects(migrator`INSERT INTO review_finding_outcomes (id, finding_key, outcome, run_id) VALUES (${randomUUID()}, 'a', 'accepted', ${run})`, /name the review it answers and the run/i);
		await migrator`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome, run_id) VALUES (${randomUUID()}, ${failed}, 'a', 'accepted', ${run})`;
	});
});
