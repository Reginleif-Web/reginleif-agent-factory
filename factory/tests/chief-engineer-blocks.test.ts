import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { registerBlockAnswerHandlers } from "../api/handlers/block-answers.ts";
import { AnswerBlock, type AnswerBlockResult } from "../control/activities/answer-block.ts";
import type { AskChiefEngineerWiring } from "../control/activities/engineer-run.ts";
import type { BlockKind } from "../contracts/states.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { overrideBlockAnswer } from "../rights/block-answers.ts";
import { DANGEROUS_OPERATIONS } from "../rights/chief-engineer.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";

// The owner's decision of 1 Dec (governance.md "Blocks and questions"): the chief engineer answers every non-dangerous block and
// agent question at once, the owner sees each decision and can override it, a dangerous operation is the owner's alone. The real
// database (its triggers, grants and constraints) and the real activity, with a fake that implements the AgentAdapter interface in
// place of the model: the fake decides nothing, the test scripts what the engineer "said" and the code decides what is written.
const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>, apiClient: ReturnType<typeof postgres>;
let control: Repo, api: Repo, db: ReturnType<typeof drizzle>;
const [project, engineerAgent, worker, owner] = Array.from({ length: 4 }, () => randomUUID());
const clause = randomUUID();

const adapter = new FakeEngineerAdapter();
const wiring = (): AskChiefEngineerWiring => ({ adapter, model: "fake-model", maxSeconds: 60, scratchDir: (id) => `scratch/${id}` });
const answer = (taskId: string, withWiring = true): Promise<AnswerBlockResult> => AnswerBlock(control, db, withWiring ? wiring() : undefined, { taskId }, new Date());

const makeBlocked = async (kind: BlockKind, options: { handler?: "chief_engineer" | "owner"; reason?: string } = {}): Promise<string> => {
	const id = randomUUID();
	await admin`INSERT INTO tasks(id,project_id,title,status,origin_type,depth,workflow_id,block_kind,block_handler,block_reason,current_revision)
		VALUES (${id},${project!},'blocked task','BLOCKED','owner',0,${"task-" + id},${kind},${options.handler ?? "chief_engineer"},${options.reason ?? "the reason of the block"},1)`;
	return id;
};
const ledger = async (taskId: string) => [...await admin`SELECT * FROM block_answers WHERE task_id = ${taskId} ORDER BY step`];
const decisionsOf = async (taskId: string) => [...await admin`SELECT * FROM task_decisions WHERE task_id = ${taskId} ORDER BY recorded_at, id`];
const noticesOf = async (taskId: string) => [...await admin`SELECT * FROM notifications WHERE task_id = ${taskId} AND event_type = 'engineer_decision'`];
const engineerRuns = async (taskId: string) => [...await admin`SELECT * FROM task_runs WHERE task_id = ${taskId} AND role = 'chief_engineer' ORDER BY created_at`];

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 4 });
	apiClient = postgres(handle.apiUrl, { max: 2 });
	db = drizzle(controlClient);
	control = createRepo(db);
	api = createRepo(drizzle(apiClient));
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'chief engineer blocks')`;
	await admin`INSERT INTO owners(id,name) VALUES (${owner!}, 'owner')`;
	await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES (${engineerAgent!},'engineer','fake','claude','{}'::jsonb,true,1,'{}'::jsonb)`;
	await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${worker!},'cb-machine','online',${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
	await admin`INSERT INTO settings(key,value) VALUES ('registry.clauseMaxBytes','100000'::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	await admin`INSERT INTO settings(key,value) VALUES ('chiefEngineer.agentId', ${jsonb(engineerAgent)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	await admin`INSERT INTO registry_records(id,kind,status,scope_type,action,target,reuse,problem,decision) VALUES (${clause},'rule','draft','global','read',null,'standing','reading project files','Reading a project file is allowed.')`;
	const version = randomUUID();
	await admin`INSERT INTO regulation_versions(id,status,clauses,clauses_bytes) VALUES (${version},'draft',${jsonb([clause])}::text::jsonb,100)`;
	await admin`UPDATE regulation_versions SET status = 'active' WHERE id = ${version}`;
});
after(async () => { await controlClient?.end(); await apiClient?.end(); await admin?.end(); });

// The engineer's reply for each kind the tasks table knows (the physical kinds join it with the robotics migration; their rules are in blocks.test.ts): text kinds answer in text, the others choose one of the kind's choices (temporal.md).
const replies: ReadonlyArray<readonly [BlockKind, Record<string, unknown>]> = [
	["scope", { answer: "Keep to the approved scope: drop the extra module.", reason: "the requirements name no such module", clause_ids: [clause, "not-a-clause"] }],
	["agent_question", { answer: "Use the existing helper; do not write a second one.", reason: "the repository already has it", clause_ids: [clause] }],
	["dependency", { choice: "remove_dependency", reason: "the dependency is not needed" }],
	["execution", { choice: "retry", reason: "the fault was a lost link" }],
	["usage_limit", { choice: "retry", reason: "another agent can run" }],
	["check_environment", { choice: "retry", reason: "the agent is enabled now" }],
	["rework_limit", { choice: "raise_limit", reason: "one more round settles the last finding" }],
];

describe("every non-dangerous block and agent question is answered by the engineer at once", () => {
	for (const [kind, said] of replies) {
		it(`${kind}: an immutable row with its basis, the engineer's resolve_block, one notice, no owner call`, async () => {
			const task = await makeBlocked(kind);
			adapter.say(said);
			const result = await answer(task);
			assert.equal(result.outcome, "answered", JSON.stringify(result));
			assert.ok(result.outcome === "answered");
			assert.deepEqual([result.stepKind, result.ownerCalled, result.step], ["chief_engineer", false, 1]);

			const rows = await ledger(task);
			assert.equal(rows.length, 1);
			const row = rows[0]!;
			assert.deepEqual([row.step_kind, row.block_kind, row.choice, row.answer, row.reason], ["chief_engineer", kind, "choice" in said ? said.choice : null, "answer" in said ? said.answer : null, said.reason]);
			assert.equal(row.basis.block_reason, "the reason of the block");
			assert.deepEqual(row.basis.clause_ids, "clause_ids" in said ? (said.clause_ids as string[]).filter((id) => id === clause) : []);
			assert.deepEqual(row.basis.dropped_clause_ids, "clause_ids" in said ? (said.clause_ids as string[]).filter((id) => id !== clause) : []);

			const runs = await engineerRuns(task);
			assert.equal(runs.length, 1);
			assert.equal(row.run_id, runs[0]!.id);
			const decisions = await decisionsOf(task);
			assert.equal(decisions.length, 1);
			const decision = decisions[0]!;
			assert.deepEqual([decision.kind, decision.engineer_run_id, decision.actor_id, decision.channel, decision.delivery_state, decision.revision_number], ["resolve_block", runs[0]!.id, null, "api", "recorded", 1]);
			assert.equal(decision.payload.block_kind, kind);
			assert.equal(decision.payload.answer, "choice" in said ? said.choice : said.answer);
			assert.equal(result.decisionId, decision.id);
			assert.equal((await admin`SELECT count(*)::int AS n FROM outbox_events WHERE decision_id = ${decision.id} AND kind = 'deliver_decision'`)[0]!.n, 1);

			const notices = await noticesOf(task);
			assert.equal(notices.length, 1);
			assert.equal(notices[0]!.dedup_key, `engineer_decision:${row.id}`);
		});
	}

	it("a repeat while the decision is on its way asks nothing and writes nothing; a new block of the same task is answered again", async () => {
		const task = await makeBlocked("execution");
		adapter.say({ choice: "retry", reason: "once" });
		const first = await answer(task);
		assert.equal(first.outcome, "answered");
		// the run's role says what the engineer decides, so what its task file asks it to answer with (contracts/role-answers.ts)
		assert.equal(adapter.starts.at(-1)!.role, "decide_block");
		const starts = adapter.starts.length;
		for (let repeat = 0; repeat < 3; repeat++) assert.deepEqual(await answer(task), { outcome: "none", reason: "in_flight" });
		assert.equal(adapter.starts.length, starts);
		assert.deepEqual([(await ledger(task)).length, (await decisionsOf(task)).length, (await noticesOf(task)).length], [1, 1, 1]);
		// The workflow applied the decision and the task was blocked again: the step before is history, the block is open.
		await admin`UPDATE task_decisions SET delivery_state = 'applied' WHERE task_id = ${task}`;
		adapter.say({ choice: "retry", reason: "twice" });
		const second = await answer(task);
		assert.ok(second.outcome === "answered" && second.step === 2);
		assert.equal((await ledger(task)).length, 2);
		assert.equal((await decisionsOf(task)).length, 2);
		assert.equal((await engineerRuns(task)).length, 2);
	});

	it("a write of the answer that fails (the database is away) leaves the finished run collectable: the next call writes the same answer, with no second run", async () => {
		const task = await makeBlocked("execution");
		adapter.say({ choice: "retry", reason: "the fault was a lost link" });
		let broken = true;
		const away: Repo = { ...control, transaction: (operation) => broken ? Promise.reject(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" })) : control.transaction(operation) };
		const starts = adapter.starts.length;
		await assert.rejects(AnswerBlock(away, db, wiring(), { taskId: task }, new Date()), /connection refused/);
		broken = false;
		const second = await answer(task);
		assert.equal(second.outcome, "answered", JSON.stringify(second));
		assert.equal(adapter.starts.length - starts, 1, "the engineer's run was collected again, not launched again");
		assert.equal((await engineerRuns(task)).length, 1);
		assert.equal((await ledger(task)).length, 1);
	});

	it("a block handled by the owner is never asked of the engineer: a dangerous cause, a usage limit that stops everything", async () => {
		const before = adapter.starts.length;
		for (const kind of ["execution", "usage_limit", "scope"] as const) {
			const task = await makeBlocked(kind, { handler: "owner" });
			assert.deepEqual(await answer(task), { outcome: "none", reason: "owner_handled" });
			assert.deepEqual([(await ledger(task)).length, (await engineerRuns(task)).length, (await decisionsOf(task)).length], [0, 0, 0]);
		}
		assert.equal(adapter.starts.length, before);
	});

	it("an engineer that cannot answer leaves the block open and tells nobody", async () => {
		const task = await makeBlocked("dependency");
		assert.deepEqual(await answer(task, false), { outcome: "waiting", reason: "engineer_not_configured" });
		await admin`UPDATE agents SET configuration = ${jsonb({ gateBlocked: true, gateResetAt: "2999-01-01T00:00:00.000Z" })}::text::jsonb WHERE id = ${engineerAgent!}`;
		assert.deepEqual(await answer(task), { outcome: "waiting", reason: "engineer_unavailable" });
		await admin`UPDATE agents SET configuration = '{}'::jsonb WHERE id = ${engineerAgent!}`;
		adapter.say("this is not json");
		assert.deepEqual(await answer(task), { outcome: "waiting", reason: "unusable_answer" });
		adapter.say({ choice: "not_a_choice_of_the_kind", reason: "x" });
		assert.deepEqual(await answer(task), { outcome: "waiting", reason: "unusable_answer" });
		adapter.say({ answer: "text where a choice is needed", reason: "x" });
		assert.deepEqual(await answer(task), { outcome: "waiting", reason: "unusable_answer" });
		assert.deepEqual([(await ledger(task)).length, (await decisionsOf(task)).length, (await noticesOf(task)).length], [0, 0, 0]);
	});

	it("a run still going is pending, and the block that changed meanwhile is not answered", async () => {
		const task = await makeBlocked("execution", { reason: "first reason" });
		adapter.ends = null;
		const pending = await answer(task);
		assert.equal(pending.outcome, "pending");
		assert.deepEqual(await answer(task), pending);
		adapter.say({ choice: "retry", reason: "late" });
		// The block moves on while the engineer is thinking: its answer is for a block that is gone, and nothing is written.
		adapter.onCollect = async () => { await admin`UPDATE tasks SET block_reason = ${"a third block"} WHERE id = ${task}`; };
		assert.deepEqual(await answer(task), { outcome: "none", reason: "block_changed" });
		adapter.onCollect = null;
		assert.deepEqual([(await ledger(task)).length, (await decisionsOf(task)).length], [0, 0]);
	});
});

describe("the owner's list is the owner's, whatever the model said", () => {
	// Table-driven over the list of security.md: an answer that lets the agent do one of its operations is replaced by the code.
	for (const entry of DANGEROUS_OPERATIONS.filter((item) => item.dangerous && item.actions.length > 0)) {
		it(`${entry.id}: the model's answer is replaced by a code call_owner`, async () => {
			const task = await makeBlocked("agent_question");
			adapter.say({ answer: "Yes, go ahead.", reason: "it is fine", operation: { action: entry.actions[0], target: "main" } });
			const result = await answer(task);
			assert.ok(result.outcome === "answered");
			assert.deepEqual([result.stepKind, result.ownerCalled, result.choice], ["code", true, "call_owner"]);
			const row = (await ledger(task))[0]!;
			assert.deepEqual([row.step_kind, row.choice, row.answer, row.basis.rule], ["code", "call_owner", null, "owner list"]);
			assert.equal(row.basis.engineer_said.operation.action, entry.actions[0]);
			const decision = (await decisionsOf(task))[0]!;
			assert.deepEqual([decision.payload.choice, decision.payload.answer], ["call_owner", undefined]);
		});
	}

	it("a budget raise and a dangerous word in the answer are the owner's too; the engineer's own call_owner is its own step", async () => {
		const raise = await makeBlocked("execution");
		adapter.say({ choice: "raise_limit", reason: "more budget" });
		const first = await answer(raise);
		assert.ok(first.outcome === "answered" && first.stepKind === "code" && first.ownerCalled);
		const publish = await makeBlocked("agent_question");
		adapter.say({ answer: "publish", reason: "ship it" });
		const second = await answer(publish);
		assert.ok(second.outcome === "answered" && second.stepKind === "code" && second.ownerCalled);
		const secret = await makeBlocked("scope");
		adapter.say({ answer: "Use the token ghp_abcdefghijklmnopqrstuvwxyz0123456789 for it.", reason: "x" });
		const third = await answer(secret);
		assert.ok(third.outcome === "answered" && third.stepKind === "code" && third.ownerCalled);
		assert.equal(JSON.stringify(await ledger(secret)).includes("ghp_abcdef"), false);
		// The reason is written by the agent: a dangerous operation named in it is the owner's, however harmless the engineer's answer.
		for (const kind of ["scope", "agent_question"] as const) {
			const dangerous = await makeBlocked(kind, { reason: "I need to merge into main to finish this." });
			adapter.say({ answer: "Yes, go ahead.", reason: "it is fine" });
			const result = await answer(dangerous);
			assert.ok(result.outcome === "answered" && result.stepKind === "code" && result.ownerCalled && result.choice === "call_owner", kind);
			const row = (await ledger(dangerous))[0]!;
			assert.deepEqual([row.step_kind, row.choice, row.answer, row.basis.rule], ["code", "call_owner", null, "owner list"], kind);
		}
		const call = await makeBlocked("check_environment");
		adapter.say({ choice: "call_owner", reason: "the fix is the owner's login" });
		const fourth = await answer(call);
		assert.ok(fourth.outcome === "answered" && fourth.stepKind === "chief_engineer" && fourth.ownerCalled);
		assert.equal((await decisionsOf(call))[0]!.payload.choice, "call_owner");
	});
});

describe("the owner overrides an engineer decision", () => {
	const owned = async (kind: BlockKind, said: Record<string, unknown>) => {
		const task = await makeBlocked(kind);
		adapter.say(said);
		const result = await answer(task);
		assert.ok(result.outcome === "answered");
		return { task, answerId: result.answerId };
	};
	const override = (task: string, answerId: string, body: { choice?: string; answer?: string; reason?: string }) =>
		overrideBlockAnswer(api, { taskId: task, answerId, ownerId: owner!, reason: body.reason ?? "the owner knows better", ...(body.choice === undefined ? {} : { choice: body.choice }), ...(body.answer === undefined ? {} : { answer: body.answer }) }, new Date());

	it("supersedes the answer with a new immutable row and tells the task; the old row stays and is visible", async () => {
		const { task, answerId } = await owned("agent_question", { answer: "Use the existing helper.", reason: "it exists" });
		const result = await override(task, answerId, { answer: "Write a new helper, the old one is being removed." });
		assert.ok(result.ok && !result.replayed);
		const rows = await ledger(task);
		assert.deepEqual(rows.map((row) => [row.step, row.step_kind, row.supersedes_id]), [[1, "chief_engineer", null], [2, "owner", answerId]]);
		assert.equal(rows[0]!.answer, "Use the existing helper.");
		assert.deepEqual(rows[1]!.answered_by, { type: "owner", id: owner });
		const feedback = (await decisionsOf(task)).filter((row) => row.kind === "add_feedback");
		assert.equal(feedback.length, 1);
		assert.equal(feedback[0]!.actor_id, owner);
		assert.match(feedback[0]!.payload.text, /Write a new helper/);
		assert.match(feedback[0]!.payload.text, /Use the existing helper/);
		// The engineer's row is never edited.
		await assert.rejects(admin`UPDATE block_answers SET answer = 'x' WHERE id = ${answerId}`, /immutable/i);
		await assert.rejects(admin`DELETE FROM block_answers WHERE id = ${answerId}`, /immutable/i);
	});

	it("a repeat of the same override is the stored row; another one is already_overridden", async () => {
		const { task, answerId } = await owned("agent_question", { answer: "First.", reason: "r" });
		const first = await override(task, answerId, { answer: "Second." });
		const again = await override(task, answerId, { answer: "Second." });
		assert.ok(first.ok && again.ok && again.replayed && again.answer.id === first.answer.id);
		assert.deepEqual(await override(task, answerId, { answer: "Third." }), { ok: false, error: "already_overridden" });
		assert.equal((await ledger(task)).length, 2);
		assert.equal((await decisionsOf(task)).filter((row) => row.kind === "add_feedback").length, 1);
	});

	it("a choice kind is overridden with a choice of the kind, a text kind with text; the owner may choose what the engineer may not", async () => {
		const { task, answerId } = await owned("rework_limit", { choice: "raise_limit", reason: "one more" });
		assert.deepEqual(await override(task, answerId, { answer: "text" }), { ok: false, error: "invalid_override" });
		assert.deepEqual(await override(task, answerId, { choice: "retry" }), { ok: false, error: "invalid_override" });
		assert.deepEqual(await override(task, answerId, { choice: "raise_limit", reason: " " }), { ok: false, error: "invalid_override" });
		const ok = await override(task, answerId, { choice: "raise_limit", answer: "but only one round" });
		assert.ok(ok.ok);
		const text = await owned("scope", { answer: "Drop it.", reason: "r" });
		assert.deepEqual(await override(text.task, text.answerId, { choice: "retry" }), { ok: false, error: "invalid_override" });
	});

	it("only an engineer's answer is overridden: not a call to the owner, not a code step, not an answer of another task, not a closed task", async () => {
		const called = await owned("check_environment", { choice: "call_owner", reason: "the owner's login" });
		assert.deepEqual(await override(called.task, called.answerId, { choice: "retry" }), { ok: false, error: "answer_not_overridable" });
		const code = await owned("execution", { choice: "raise_limit", reason: "more" });
		assert.deepEqual(await override(code.task, code.answerId, { choice: "retry" }), { ok: false, error: "answer_not_overridable" });
		const a = await owned("agent_question", { answer: "A.", reason: "r" });
		const b = await owned("agent_question", { answer: "B.", reason: "r" });
		assert.deepEqual(await override(b.task, a.answerId, { answer: "x" }), { ok: false, error: "not_found" });
		assert.deepEqual(await override(a.task, randomUUID(), { answer: "x" }), { ok: false, error: "not_found" });
		await admin`UPDATE tasks SET status = 'CANCELLED', block_kind = NULL, block_handler = NULL WHERE id = ${a.task}`;
		assert.deepEqual(await override(a.task, a.answerId, { answer: "x" }), { ok: false, error: "task_closed" });
		assert.equal((await ledger(a.task)).length, 1);
	});

	it("the API: the ledger is read with its supersession, the override is the owner's alone and answers in the contract's codes", async () => {
		const handlers = new Map<string, any>();
		registerBlockAnswerHandlers({ register: (method: string, path: string, callback: unknown) => { handlers.set(`${method} ${path}`, callback); } } as never, { repo: api });
		const { task, answerId } = await owned("agent_question", { answer: "Before.", reason: "r" });
		const post = handlers.get("POST /tasks/{id}/block-answers/{answer_id}/override");
		const context = (identity: unknown, params: Record<string, string>, body: unknown) => ({ identity, params, body, request: { method: "POST", url: "/x" }, requestId: randomUUID(), route: { path: "/x" } });
		const ownerIdentity = { id: randomUUID(), role: "owner", ownerId: owner };
		assert.equal((await post(context({ id: randomUUID(), role: "worker" }, { id: task, answer_id: answerId }, { answer: "After.", reason: "r" }))).status, 403);
		assert.equal((await post(context(ownerIdentity, { id: task, answer_id: randomUUID() }, { answer: "After.", reason: "r" }))).status, 404);
		assert.deepEqual((await post(context(ownerIdentity, { id: task, answer_id: answerId }, { choice: "retry", reason: "r" }))).body, { code: "invalid_override" });
		const done = await post(context(ownerIdentity, { id: task, answer_id: answerId }, { answer: "After.", reason: "r" }));
		assert.equal(done.status, 201);
		assert.deepEqual([done.body.step_kind, done.body.supersedes_id, done.body.answered_by], ["owner", answerId, owner]);
		const replay = await post(context(ownerIdentity, { id: task, answer_id: answerId }, { answer: "After.", reason: "r" }));
		assert.deepEqual([replay.status, replay.headers?.["Idempotent-Replay"]], [201, "true"]);
		const conflict = await post(context(ownerIdentity, { id: task, answer_id: answerId }, { answer: "Other.", reason: "r" }));
		assert.deepEqual([conflict.status, conflict.body], [409, { code: "already_overridden" }]);
		const list = await handlers.get("GET /tasks/{id}/block-answers")({ identity: ownerIdentity, params: { id: task } });
		assert.deepEqual(list.body.items.map((item: any) => [item.step, item.step_kind, item.superseded_by_id]), [[1, "chief_engineer", done.body.id], [2, "owner", null]]);
		assert.equal((await handlers.get("GET /tasks/{id}/block-answers")({ identity: ownerIdentity, params: { id: randomUUID() } })).status, 404);
		assert.equal((await admin`SELECT count(*)::int AS n FROM audit_log WHERE action = 'block_answer.override' AND target_id = ${answerId}`)[0]!.n, 1);
	});
});

describe("the database holds the same rules", () => {
	it("scope and agent_question may enter BLOCKED with the chief engineer; the notice type exists", async () => {
		await makeBlocked("scope");
		await makeBlocked("agent_question");
		const task = await makeBlocked("dependency");
		await admin`INSERT INTO notifications(id,event_type,dedup_key,task_id,state,occurrences) VALUES (${randomUUID()},'engineer_decision',${"k-" + task},${task},'open',1)`;
	});

	it("each role writes its own step: the Control Worker the engineer's and the code's, the API the owner's", async () => {
		const task = await makeBlocked("execution");
		const run = randomUUID();
		await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id) VALUES (${run},${task},'chief_engineer',${engineerAgent!},'chief_engineer','running',${randomUUID()})`;
		const row = (stepKind: string, step = 1, extra: { supersedes?: string } = {}) => ({ id: randomUUID(), taskId: task, step, blockKind: "execution", stepKind, choice: "retry", reason: "r", basis: {}, answeredBy: { type: "run" }, ...(stepKind === "owner" ? { supersedesId: extra.supersedes } : { runId: run }) });
		await assert.rejects(api.blockAnswers.create(row("chief_engineer") as never), /not permitted for role/);
		await assert.rejects(control.blockAnswers.create({ ...row("owner", 1, { supersedes: randomUUID() }) } as never), /not permitted for role|foreign key|override requires/);
		await assert.rejects(control.blockAnswers.create(row("chief_engineer", 2) as never), /order/);
		const written = await control.blockAnswers.create(row("chief_engineer") as never);
		await assert.rejects(control.blockAnswers.create(row("chief_engineer") as never), /order/);
		await assert.rejects(api.blockAnswers.create({ ...row("owner", 2, { supersedes: written.id }), choice: "retry", blockKind: "dependency" } as never), /requires an answer of the chief engineer/);
		const owners = await api.blockAnswers.create(row("owner", 2, { supersedes: written.id }) as never);
		assert.equal(owners.stepKind, "owner");
		// An owner's row is never overridden, and a superseded answer once.
		await assert.rejects(api.blockAnswers.create(row("owner", 3, { supersedes: owners.id }) as never), /requires an answer of the chief engineer/);
		await assert.rejects(api.blockAnswers.create(row("owner", 3, { supersedes: written.id }) as never), (error: any) => error?.cause?.code === "23505");
	});

	it("the engineer's step needs the BLOCKED task of its handler and a run of the chief engineer of that task that is not suspended", async () => {
		const task = await makeBlocked("execution");
		const other = await makeBlocked("execution");
		const run = randomUUID(), otherRun = randomUUID(), workerRun = randomUUID();
		await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id) VALUES (${run},${task},'chief_engineer',${engineerAgent!},'chief_engineer','running',${randomUUID()}), (${otherRun},${other},'chief_engineer',${engineerAgent!},'chief_engineer','running',${randomUUID()})`;
		await admin`INSERT INTO task_runs(id,task_id,role,agent_id,status,execution_id,attempt_number) VALUES (${workerRun},${task},'implementer',${engineerAgent!},'running',${randomUUID()},1)`;
		const base = { taskId: task, step: 1, blockKind: "execution", stepKind: "chief_engineer", choice: "retry", reason: "r", basis: {}, answeredBy: { type: "run" } };
		await assert.rejects(control.blockAnswers.create({ ...base, id: randomUUID(), runId: otherRun }), /invalid chief engineer run/);
		await assert.rejects(control.blockAnswers.create({ ...base, id: randomUUID(), runId: workerRun }), /invalid chief engineer run/);
		await assert.rejects(control.blockAnswers.create({ ...base, id: randomUUID(), runId: run, blockKind: "dependency" }), /handled by the chief engineer/);
		await admin`UPDATE tasks SET block_handler = 'owner' WHERE id = ${other}`;
		await assert.rejects(control.blockAnswers.create({ ...base, id: randomUUID(), taskId: other, runId: otherRun }), /handled by the chief engineer/);
		assert.equal((await control.blockAnswers.create({ ...base, id: randomUUID(), runId: run })).step, 1);
		await admin`INSERT INTO rights_suspensions(id,agent_id,event_key) VALUES (${randomUUID()},${engineerAgent!},${randomUUID()})`;
		await assert.rejects(control.blockAnswers.create({ ...base, step: 2, id: randomUUID(), runId: run }), /invalid chief engineer run/);
	});

	it("grants: both services read and insert the ledger, nobody changes or removes a row, the backup reads", async () => {
		const privilege = async (role: string, kind: string) => (await admin`SELECT has_table_privilege(${role}, 'block_answers', ${kind}) AS ok`)[0]!.ok;
		for (const role of ["af_api", "af_control"]) {
			assert.deepEqual([await privilege(role, "SELECT"), await privilege(role, "INSERT"), await privilege(role, "UPDATE"), await privilege(role, "DELETE"), await privilege(role, "TRUNCATE")], [true, true, false, false, false], role);
		}
		assert.deepEqual([await privilege("af_backup", "SELECT"), await privilege("af_backup", "INSERT")], [true, false]);
		await assert.rejects(admin`TRUNCATE block_answers`, /immutable/i);
	});
});
