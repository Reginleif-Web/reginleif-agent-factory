// Fixtures for a task that must reach AWAITING_APPROVAL or ACCEPTED by a direct write (migration 0028, `tasks_review_evidence`): the database
// refuses both changes without a passing, independent review of the task's latest round, and ACCEPTED without an `accept` row naming it.
// The reviewer's provider is new for every call, so it is independent of whatever implementer runs the task already has. Run as the migrator.
import { randomUUID } from "node:crypto";
import type { connectBench } from "./database-bench.ts";

type Sql = ReturnType<typeof connectBench>;

/** A passing review of the task by an independent reviewer, of a round later than every review it has. Returns the review id. */
export const seedPassingReview = async (sql: Sql, taskId: string): Promise<string> => {
	const agent = randomUUID(), run = randomUUID(), review = randomUUID();
	await sql`INSERT INTO agents (id, provider) VALUES (${agent}, ${`evidence-${agent}`})`;
	await sql`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${run}, ${taskId}, ${agent}, 'reviewer')`;
	await sql`INSERT INTO task_reviews (id, task_id, run_id, reviewer_id, round, verdict)
		VALUES (${review}, ${taskId}, ${run}, ${agent}, (SELECT coalesce(max(round), 0) + 1 FROM task_reviews WHERE task_id = ${taskId}), 'pass')`;
	return review;
};

/** The acceptance row of the task on its latest review (a passing one is made when the latest is not), as the production commit of ACCEPTED writes it. */
export const seedAcceptance = async (sql: Sql, taskId: string): Promise<string> => {
	const latest = (await sql`SELECT af_0028_latest_review(${taskId}::uuid) AS id`)[0]!.id as string | null;
	const review = latest ?? await seedPassingReview(sql, taskId);
	await sql`INSERT INTO task_approvals (id, task_id, decision, review_id) VALUES (${randomUUID()}, ${taskId}, 'accept', ${review})`;
	return review;
};
