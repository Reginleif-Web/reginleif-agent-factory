// Probe category `review-same-subject` (testing.md): a decision may rely only on a review of its own task, with the verdict that supports it, by a
// reviewer who is not an author of the subject. The decisions that hold a `task_reviews` id are `task_approvals.review_id` (the acceptance) and
// `review_finding_outcomes.review_id` (the answers to a review and the settling of a round). The refusals are the database's: no code path can write them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { migrate } from "../db/migrate.ts";
import { connectBench, databaseBench } from "./database-bench.ts";

const bench = databaseBench(import.meta.url);
it("applies the migrations", async () => {
	await migrate({ url: (await bench).migratorUrl });
});

it("refuses an acceptance that relies on a review of another task, a verdict that is not pass, or an author of the subject", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	const task = randomUUID(), other = randomUUID(), author = randomUUID(), reviewer = randomUUID(), laterAuthor = randomUUID(), laterProvider = randomUUID();
	const implementation = randomUUID(), passRun = randomUUID(), failRun = randomUUID(), otherRun = randomUUID();
	const pass = randomUUID(), fail = randomUUID(), otherPass = randomUUID();
	try {
		await sql`INSERT INTO tasks (id, depth) VALUES (${task}, 0), (${other}, 0)`;
		await sql`INSERT INTO agents (id, provider) VALUES (${author}, 'provider-a'), (${reviewer}, 'provider-b')`;
		await sql`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${implementation}, ${task}, ${author}, 'implementer'), (${passRun}, ${task}, ${reviewer}, 'reviewer'), (${failRun}, ${task}, ${reviewer}, 'reviewer'), (${otherRun}, ${other}, ${reviewer}, 'reviewer')`;
		await sql`INSERT INTO task_reviews (id, task_id, run_id, reviewer_id, verdict) VALUES (${pass}, ${task}, ${passRun}, ${reviewer}, 'pass'), (${fail}, ${task}, ${failRun}, ${reviewer}, 'fail'), (${otherPass}, ${other}, ${otherRun}, ${reviewer}, 'pass')`;

		await assert.rejects(sql`INSERT INTO task_approvals (id, task_id, decision, review_id) VALUES (${randomUUID()}, ${task}, 'accept', ${otherPass})`, /same task/i);
		await assert.rejects(sql`INSERT INTO task_approvals (id, task_id, decision, review_id) VALUES (${randomUUID()}, ${task}, 'accept', ${fail})`, /verdict pass/i);
		await assert.rejects(sql`INSERT INTO task_approvals (id, task_id, decision) VALUES (${randomUUID()}, ${task}, 'accept')`, /task_approvals_review/i);

		// The reviewer's agent (and then its provider) becomes an implementer of the task after its review: the review no longer counts.
		await sql`INSERT INTO agents (id, provider) VALUES (${laterAuthor}, 'provider-b'), (${laterProvider}, 'provider-c')`;
		await sql`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${randomUUID()}, ${task}, ${laterAuthor}, 'implementer')`;
		await assert.rejects(sql`INSERT INTO task_approvals (id, task_id, decision, review_id) VALUES (${randomUUID()}, ${task}, 'accept', ${pass})`, /independent/i);
	} finally { await sql.end(); }
});

it("accepts an acceptance that relies on a passing review of the same task by another author, and a refusal or change request without one", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	const task = randomUUID(), author = randomUUID(), reviewer = randomUUID(), implementation = randomUUID(), reviewRun = randomUUID(), review = randomUUID();
	try {
		await sql`INSERT INTO tasks (id, depth) VALUES (${task}, 0)`;
		await sql`INSERT INTO agents (id, provider) VALUES (${author}, 'provider-a'), (${reviewer}, 'provider-b')`;
		await sql`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${implementation}, ${task}, ${author}, 'implementer'), (${reviewRun}, ${task}, ${reviewer}, 'reviewer')`;
		await sql`INSERT INTO task_reviews (id, task_id, run_id, reviewer_id, verdict) VALUES (${review}, ${task}, ${reviewRun}, ${reviewer}, 'pass')`;
		await sql`INSERT INTO task_approvals (id, task_id, decision, review_id) VALUES (${randomUUID()}, ${task}, 'accept', ${review})`;
		await sql`INSERT INTO task_approvals (id, task_id, decision) VALUES (${randomUUID()}, ${task}, 'reject')`;
		await sql`INSERT INTO task_approvals (id, task_id, decision) VALUES (${randomUUID()}, ${task}, 'request_changes')`;
		// A review id on a row with no task cannot be the same subject.
		await assert.rejects(sql`INSERT INTO task_approvals (id, decision, review_id) VALUES (${randomUUID()}, 'reject', ${review})`, /same task/i);
	} finally { await sql.end(); }
});

it("refuses a finding outcome that relies on a review of another task, an author of the wrong role, or a settling that did not happen", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	const task = randomUUID(), other = randomUUID(), author = randomUUID(), otherAuthor = randomUUID(), reviewer = randomUUID(), settler = randomUUID();
	const implementation = randomUUID(), otherImplementation = randomUUID(), reviewRun = randomUUID(), settleRun = randomUUID(), strayRun = randomUUID();
	const failed = randomUUID(), passed = randomUUID(), passRun = randomUUID(), settling = randomUUID();
	try {
		await sql`INSERT INTO tasks (id, depth) VALUES (${task}, 0), (${other}, 0)`;
		await sql`INSERT INTO agents (id, provider) VALUES (${author}, 'provider-a'), (${otherAuthor}, 'provider-a'), (${reviewer}, 'provider-b'), (${settler}, 'provider-c')`;
		await sql`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${implementation}, ${task}, ${author}, 'implementer'), (${otherImplementation}, ${other}, ${otherAuthor}, 'implementer'), (${reviewRun}, ${task}, ${reviewer}, 'reviewer'), (${passRun}, ${task}, ${reviewer}, 'reviewer'), (${settleRun}, ${task}, ${settler}, 'reviewer'), (${strayRun}, ${task}, ${settler}, 'reviewer')`;
		await sql`INSERT INTO task_reviews (id, task_id, run_id, reviewer_id, verdict) VALUES (${failed}, ${task}, ${reviewRun}, ${reviewer}, 'fail'), (${passed}, ${task}, ${passRun}, ${reviewer}, 'pass')`;

		await assert.rejects(sql`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome, run_id) VALUES (${randomUUID()}, ${failed}, 'a', 'accepted', ${otherImplementation})`, /same task/i);
		await assert.rejects(sql`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome, run_id) VALUES (${randomUUID()}, ${passed}, 'a', 'accepted', ${implementation})`, /verdict pass/i);
		await assert.rejects(sql`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome, run_id) VALUES (${randomUUID()}, ${failed}, 'a', 'accepted', ${reviewRun})`, /implementer run/i);
		await assert.rejects(sql`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome, run_id) VALUES (${randomUUID()}, ${failed}, 'a', 'confirmed', ${implementation})`, /settling/i);
		await assert.rejects(sql`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome, run_id) VALUES (${randomUUID()}, ${failed}, 'a', 'confirmed', ${strayRun})`, /settling/i);
		await assert.rejects(sql`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome, run_id) VALUES (${randomUUID()}, ${failed}, 'a', 'dismissed', ${reviewRun})`, /settling/i);

		await sql`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome, run_id) VALUES (${randomUUID()}, ${failed}, 'a', 'disputed', ${implementation})`;
		await sql`INSERT INTO task_reviews (id, task_id, run_id, reviewer_id, disputes_review_id, verdict) VALUES (${settling}, ${task}, ${settleRun}, ${settler}, ${failed}, 'fail')`;
		await sql`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome, run_id) VALUES (${randomUUID()}, ${failed}, 'a', 'confirmed', ${settleRun})`;
	} finally { await sql.end(); }
});
