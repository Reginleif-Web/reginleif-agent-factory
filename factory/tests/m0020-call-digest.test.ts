import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { migrate } from "../db/migrate.ts";
import { readCall } from "../rights/call-reading.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { TEST_CALL_KEY } from "./test-call-key.ts";

// Migration 0020: a decision about a call is made on the raw call (governance.md "A secret in a call"). The request keeps the keyed digest of the
// raw call and what the API read from it; the database copies the digest to the grant in the statement that makes it, refuses a chief engineer's
// grant of a call the reading put on the owner's list and a width the reading does not give, and neither row changes afterwards. A request
// written before the migration has neither: its grant is exact and has no digest, so it never matches a call exactly.
const bench = databaseBench(import.meta.url);

type Sql = ReturnType<typeof connectBench>;
type Call = { action: string; target: string; conditions: unknown };
/** A task, a requesting run, a request for the call (with the given digest and reading), and an independent chief engineer run that may answer it. */
async function fixture(sql: Sql, call: Call, digest: string | null, reading: unknown) {
	const task = randomUUID(), request = randomUUID(), requester = randomUUID(), engineer = randomUUID(), requesterRun = randomUUID(), engineerRun = randomUUID();
	await sql`INSERT INTO agents (id) VALUES (${requester}), (${engineer})`;
	await sql`INSERT INTO tasks (id, depth) VALUES (${task}, 0)`;
	await sql`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${requesterRun}, ${task}, ${requester}, 'implementer')`;
	await sql`INSERT INTO right_requests (id, task_id, run_id, participant, action, target, conditions, handling_task_id, request_hash, call_digest, call_reading)
		VALUES (${request}, ${task}, ${requesterRun}, 'builder', ${call.action}, ${call.target}, ${jsonb(call.conditions)}::text::jsonb, ${task}, ${randomUUID()}, ${digest},
		${reading === null ? null : jsonb(reading)}::text::jsonb)`;
	await sql`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${engineerRun}, ${task}, ${engineer}, 'chief_engineer')`;
	const answer = (scope: string, scopeKey: string | null) => {
		const id = randomUUID();
		return { id, run: sql`INSERT INTO right_answers (id, request_id, step, step_kind, answer, clause_id, answer_run_id, scope, scope_key)
			VALUES (${id}, ${request}, 1, 'chief_engineer', 'grant', 'clause', ${engineerRun}, ${scope}, ${scopeKey})` };
	};
	return { answer, request };
}
const bash = (command: string): Call => ({ action: "tool", target: "Bash", conditions: { tool_input: { command } } });
const asReceived = async (call: Call) => [call, TEST_CALL_KEY.digest(call), await readCall(call, {})] as const;

it("the grant copies the digest of its request, and neither row changes it afterwards", async () => {
	const db = await bench;
	await migrate({ url: db.migratorUrl });
	const sql = connectBench(db.migratorUrl);
	try {
		const [call, digest, reading] = await asReceived(bash("git diff --stat"));
		const { answer, request } = await fixture(sql, call, digest, reading);
		const written = answer("exact", null);
		await written.run;
		const [grant] = await sql`SELECT call_digest FROM right_grants WHERE answer_id = ${written.id}`;
		assert.equal(grant!.call_digest, digest);
		await assert.rejects(sql`UPDATE right_grants SET call_digest = ${TEST_CALL_KEY.digest(bash("rm${IFS}-rf${IFS}~"))} WHERE answer_id = ${written.id}`, /immutable|content|column/i);
		await assert.rejects(sql`UPDATE right_requests SET call_digest = NULL WHERE id = ${request}`, /immutable/i);
		await assert.rejects(sql`UPDATE right_requests SET call_reading = '{}'::jsonb WHERE id = ${request}`, /immutable/i);
	} finally { await sql.end(); }
});

it("a digest has one shape: the keyed HMAC-SHA256, never a bare hash or a call", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		for (const wrong of ["a".repeat(64), "sha256:" + "a".repeat(64), "hmac-sha256:" + "A".repeat(64), "echo password=12345678"]) {
			await assert.rejects(fixture(sql, bash("echo"), wrong, null), /right_requests_call_digest/, wrong);
		}
	} finally { await sql.end(); }
});

it("a chief engineer's grant of a call the reading of the raw call put on the owner's list is refused, even when the stored row looks harmless", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		const [call, digest, reading] = await asReceived(bash("echo masked"));
		const { answer, request } = await fixture(sql, call, digest, { ...reading, ownerList: true });
		await assert.rejects(answer("exact", null).run, /owner's list is granted by the owner only/);
		assert.equal((await sql`SELECT 1 FROM right_answers WHERE request_id = ${request}`).length, 0, "nothing was written");
	} finally { await sql.end(); }
});

it("a width is granted only as the reading of the raw call gives it; a request without a reading is granted exact only", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		const [call, digest, reading] = await asReceived(bash("git diff --stat"));
		assert.deepEqual([reading.widths.command?.scope, reading.widths.command?.key], ["command", "git diff"], "the reading this test stands on");
		const other = await fixture(sql, call, digest, reading);
		await assert.rejects(other.answer("command", "git").run, /grant width must follow the reading of its call/);
		const narrowed = await fixture(sql, call, digest, { ...reading, widths: { ...reading.widths, tool: { scope: "exact", key: null, narrowedBecause: "dangerous" } } });
		await assert.rejects(narrowed.answer("tool", "Bash").run, /grant width must follow the reading of its call/);
		const old = await fixture(sql, call, null, null);
		await assert.rejects(old.answer("tool", "Bash").run, /grant width must follow the reading of its call/);
		await assert.rejects(old.answer("command", "git diff").run, /grant width must follow the reading of its call/);
		const exact = old.answer("exact", null);
		await exact.run;
		assert.equal((await sql`SELECT call_digest FROM right_grants WHERE answer_id = ${exact.id}`)[0]!.call_digest, null, "an old request's grant has no digest, so it matches no call exactly");
		const given = await fixture(sql, call, digest, reading);
		const wide = given.answer("command", "git diff");
		await wide.run;
		assert.deepEqual(Object.values((await sql`SELECT scope, scope_key, call_digest FROM right_grants WHERE answer_id = ${wide.id}`)[0]!), ["command", "git diff", digest]);
	} finally { await sql.end(); }
});

it("the migration is applied once", async () => {
	const db = await bench;
	assert.deepEqual(await migrate({ url: db.migratorUrl }), []);
});
