import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { migrate } from "../db/migrate.ts";
import { readCall } from "../rights/call-reading.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";

// Migration 0019: the width of a grant (governance.md "The width of a grant"). The answer of the chief engineer holds the width the code
// confirmed, the database copies it to the grant in the same statement, refuses a width that does not fit the request, and neither row can
// change it afterwards. Rows from before the migration are exact (the column default).
const bench = databaseBench(import.meta.url);

type Sql = ReturnType<typeof connectBench>;
/** A task, a requesting run, a request for the given call, and an independent chief engineer run that may answer it. */
async function fixture(sql: Sql, action: string, target: string, conditions: unknown) {
	const task = randomUUID(), request = randomUUID(), requester = randomUUID(), engineer = randomUUID(), requesterRun = randomUUID(), engineerRun = randomUUID();
	await sql`INSERT INTO agents (id) VALUES (${requester}), (${engineer})`;
	await sql`INSERT INTO tasks (id, depth) VALUES (${task}, 0)`;
	await sql`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${requesterRun}, ${task}, ${requester}, 'implementer')`;
	await sql`INSERT INTO right_requests (id, task_id, run_id, participant, action, target, conditions, handling_task_id, request_hash, call_reading)
		VALUES (${request}, ${task}, ${requesterRun}, 'builder', ${action}, ${target}, ${jsonb(conditions)}::text::jsonb, ${task}, ${randomUUID()}, ${jsonb(await readCall({ action, target, conditions }, {}))}::text::jsonb)`; // since 0020 the API stores the reading of the raw call with every request
	await sql`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${engineerRun}, ${task}, ${engineer}, 'chief_engineer')`;
	const answer = (scope: string | null, scopeKey: string | null, extra: { stepKind?: string; answer?: string } = {}) => {
		const id = randomUUID();
		const grant = (extra.stepKind ?? "chief_engineer") === "chief_engineer" && (extra.answer ?? "grant") === "grant";
		return { id, run: scope === null
			? sql`INSERT INTO right_answers (id, request_id, step, step_kind, answer, clause_id, answer_run_id) VALUES (${id}, ${request}, 1, 'chief_engineer', 'grant', 'clause', ${engineerRun})`
			: sql`INSERT INTO right_answers (id, request_id, step, step_kind, answer, clause_id, answer_run_id, scope, scope_key)
				VALUES (${id}, ${request}, 1, ${extra.stepKind ?? "chief_engineer"}, ${extra.answer ?? "grant"}, ${grant ? "clause" : null}, ${grant ? engineerRun : null}, ${scope}, ${scopeKey})` };
	};
	return { answer, request };
}
const bashCall = { tool_input: { command: "git diff --stat" } };

it("a grant answer with no width, as every row before the migration, makes an exact grant", async () => {
	const db = await bench;
	await migrate({ url: db.migratorUrl });
	const sql = connectBench(db.migratorUrl);
	try {
		const { answer } = await fixture(sql, "tool", "Bash", bashCall);
		const written = answer(null, null);
		await written.run;
		const [row] = await sql`SELECT scope, scope_key FROM right_answers WHERE id = ${written.id}`;
		assert.deepEqual([row!.scope, row!.scope_key], ["exact", null]);
		const [grant] = await sql`SELECT scope, scope_key FROM right_grants WHERE answer_id = ${written.id}`;
		assert.deepEqual([grant!.scope, grant!.scope_key], ["exact", null]);
	} finally { await sql.end(); }
});

it("the width of the answer is copied to the grant: command with its key, tool with the tool name", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		for (const [scope, key] of [["command", "git diff"], ["tool", "Bash"]] as const) {
			const { answer } = await fixture(sql, "tool", "Bash", bashCall);
			const written = answer(scope, key);
			await written.run;
			const [grant] = await sql`SELECT scope, scope_key, "right" FROM right_grants WHERE answer_id = ${written.id}`;
			assert.deepEqual([grant!.scope, grant!.scope_key], [scope, key]);
			assert.deepEqual(grant!.right, { action: "tool", target: "Bash", conditions: bashCall }, "the stored right stays the request's own call");
		}
		const { answer } = await fixture(sql, "tool", "Read", { tool_input: { file_path: "a.ts" } });
		const written = answer("tool", "Read");
		await written.run;
		assert.equal((await sql`SELECT scope_key FROM right_grants WHERE answer_id = ${written.id}`)[0]!.scope_key, "Read");
	} finally { await sql.end(); }
});

it("a width that is not one of the three, or whose key does not say it, is refused", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		for (const [scope, key] of [["planet", "x"], ["command", null], ["tool", null], ["exact", "git diff"], ["", null]] as const) {
			const { answer } = await fixture(sql, "tool", "Bash", bashCall);
			await assert.rejects(answer(scope, key).run, /right_answers_scope|violates check/i, `${scope} ${key}`);
		}
	} finally { await sql.end(); }
});

it("only a grant of the chief engineer has a width above exact: not a refusal, not a call to the owner, not the code's or the owner's answer", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		for (const extra of [{ answer: "refuse" }, { answer: "call_owner" }, { stepKind: "code", answer: "refuse" }, { stepKind: "code", answer: "call_owner" }]) {
			const { answer } = await fixture(sql, "tool", "Bash", bashCall);
			await assert.rejects(answer("tool", "Bash", extra).run, /right_answers_scope|violates check/i, JSON.stringify(extra));
		}
	} finally { await sql.end(); }
});

it("the guard refuses a width that does not fit the request: another tool, a request that is not a tool call, command on a tool that has no command line", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		const wrongTool = await fixture(sql, "tool", "Bash", bashCall);
		await assert.rejects(wrongTool.answer("tool", "Read").run, /tool width must name the requested tool/);
		const notATool = await fixture(sql, "read", "Bash", bashCall);
		await assert.rejects(notATool.answer("tool", "Bash").run, /tool width must name the requested tool/);
		const noShell = await fixture(sql, "tool", "Read", { tool_input: { file_path: "a" } });
		await assert.rejects(noShell.answer("command", "read").run, /command width is for a shell tool/);
		const notATool2 = await fixture(sql, "read", "Bash", bashCall);
		await assert.rejects(notATool2.answer("command", "git diff").run, /command width is for a shell tool/);
		const blank = await fixture(sql, "tool", "Bash", bashCall);
		await assert.rejects(blank.answer("command", " ").run, /command width is for a shell tool/);
		for (const request of [wrongTool.request, notATool.request, noShell.request, notATool2.request, blank.request]) assert.equal((await sql`SELECT 1 FROM right_answers WHERE request_id = ${request}`).length, 0, "nothing was written");
		const shell = await fixture(sql, "tool", "PowerShell", { tool_input: { command: "Get-ChildItem" } });
		await shell.answer("command", "get-childitem").run;
	} finally { await sql.end(); }
});

it("neither row changes its width afterwards, and an owner's grant is exact", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		const { answer } = await fixture(sql, "tool", "Bash", bashCall);
		const written = answer("command", "git diff");
		await written.run;
		await assert.rejects(sql`UPDATE right_grants SET scope = 'tool', scope_key = 'Bash' WHERE answer_id = ${written.id}`, /immutable|content|column/i);
		await assert.rejects(sql`UPDATE right_grants SET scope_key = 'git' WHERE answer_id = ${written.id}`, /immutable|content|column/i);
		await assert.rejects(sql`UPDATE right_answers SET scope = 'tool', scope_key = 'Bash' WHERE id = ${written.id}`, /immutable/i);
		assert.equal((await sql`SELECT scope FROM right_grants WHERE answer_id = ${written.id}`)[0]!.scope, "command");
		// A grant that ends keeps its width: the ending columns are the only ones that change.
		await sql`UPDATE right_grants SET ended_at = now(), ended_by = 'revocation' WHERE answer_id = ${written.id}`;
		assert.deepEqual(Object.values((await sql`SELECT scope, scope_key FROM right_grants WHERE answer_id = ${written.id}`)[0]!), ["command", "git diff"]);
	} finally { await sql.end(); }
});

it("the migration is applied once", async () => {
	const db = await bench;
	assert.deepEqual(await migrate({ url: db.migratorUrl }), []);
});
