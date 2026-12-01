import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { AnswerBlock, type AnswerBlockResult } from "../control/activities/answer-block.ts";
import type { AskChiefEngineerWiring } from "../control/activities/engineer-run.ts";
import { createBlockAnswerLoop } from "../control/block-answer-loop.ts";
import type { BlockKind } from "../contracts/states.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { DANGEROUS_OPERATIONS } from "../rights/chief-engineer.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";

// The Control Worker's loop over the BLOCKED tasks of the chief engineer (temporal.md, the `AnswerBlock` row; governance.md "Blocks and
// questions"): the loop asks the real local activity about each, round after round, and the activity makes it safe to repeat. The real
// database and the real activity, with a fake that implements the AgentAdapter interface in place of the model (tests/fake-engineer-adapter.ts).
// That the engineer's decision then moves the workflow's task on is task-offpath.test.ts ("the chief engineer answers the block of a running workflow").
const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>;
let control: Repo, db: ReturnType<typeof drizzle>;
const [project, engineerAgent, worker] = Array.from({ length: 3 }, () => randomUUID());

const adapter = new FakeEngineerAdapter();
const wiring = (): AskChiefEngineerWiring => ({ adapter, model: "fake-model", maxSeconds: 60, scratchDir: (id) => `scratch/${id}` });
const answer = (input: { taskId: string }): Promise<AnswerBlockResult> => AnswerBlock(control, db, wiring(), input, new Date());
const loopOf = (extra: { batch?: number; log?: (message: string, error: unknown) => void } = {}) => createBlockAnswerLoop({ repo: control, answer, log: () => undefined, ...extra });

const makeBlocked = async (kind: BlockKind, options: { handler?: "chief_engineer" | "owner" } = {}): Promise<string> => {
	const id = randomUUID();
	await admin`INSERT INTO tasks(id,project_id,title,status,origin_type,depth,workflow_id,block_kind,block_handler,block_reason,current_revision)
		VALUES (${id},${project!},'blocked task','BLOCKED','owner',0,${"task-" + id},${kind},${options.handler ?? "chief_engineer"},'the reason of the block',1)`;
	return id;
};
const ledger = async (taskId: string) => [...await admin`SELECT * FROM block_answers WHERE task_id = ${taskId} ORDER BY step`];
const decisionsOf = async (taskId: string) => [...await admin`SELECT * FROM task_decisions WHERE task_id = ${taskId}`];
const noticesOf = async (taskId: string) => [...await admin`SELECT * FROM notifications WHERE task_id = ${taskId} AND event_type = 'engineer_decision'`];

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 4 });
	db = drizzle(controlClient);
	control = createRepo(db);
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'block answer loop')`;
	await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES (${engineerAgent!},'engineer','fake','claude','{}'::jsonb,true,1,'{}'::jsonb)`;
	await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${worker!},'loop-machine','online',${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
	await admin`INSERT INTO settings(key,value) VALUES ('registry.clauseMaxBytes','100000'::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	await admin`INSERT INTO settings(key,value) VALUES ('chiefEngineer.agentId', ${jsonb(engineerAgent)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
});
after(async () => { await controlClient?.end(); await admin?.end(); });
// Every test starts with no block of the engineer open: a block the test left (answered, its decision never delivered here) goes to the owner.
afterEach(async () => { await admin`UPDATE tasks SET block_handler = 'owner' WHERE status = 'BLOCKED' AND block_handler = 'chief_engineer'`; });

describe("the loop asks the engineer about the BLOCKED tasks of the engineer", () => {
	it("a blocked task is answered by one round; every later round writes and asks nothing more (one block, one answer)", async () => {
		const task = await makeBlocked("execution");
		adapter.say({ choice: "retry", reason: "the fault was a lost link" });
		const loop = loopOf();
		const first = (await loop.pressOnce()).asked.find((entry) => entry.taskId === task);
		assert.ok(first && first.result.outcome === "answered", JSON.stringify(first));
		const starts = adapter.starts.length;
		for (let round = 0; round < 3; round++) {
			const again = (await loop.pressOnce()).asked.find((entry) => entry.taskId === task);
			assert.deepEqual(again?.result, { outcome: "none", reason: "in_flight" });
		}
		assert.equal(adapter.starts.length, starts, "no second run of the engineer");
		const rows = await ledger(task);
		assert.deepEqual([rows.length, rows[0]!.step_kind, rows[0]!.choice], [1, "chief_engineer", "retry"]);
		const decisions = await decisionsOf(task);
		assert.deepEqual([decisions.length, decisions[0]!.kind, decisions[0]!.payload.answer, decisions[0]!.payload.block_kind], [1, "resolve_block", "retry", "execution"]);
		assert.equal((await noticesOf(task)).length, 1);
	});

	it("a dangerous operation goes to the owner, whatever the engineer said; the engineer's decision is the call, not the operation", async () => {
		const task = await makeBlocked("agent_question");
		const entry = DANGEROUS_OPERATIONS.find((item) => item.dangerous && item.actions.length > 0)!;
		adapter.say({ answer: "Yes, go ahead.", reason: "it is fine", operation: { action: entry.actions[0], target: "main" } });
		const result = (await loopOf().pressOnce()).asked.find((item) => item.taskId === task)?.result;
		assert.ok(result?.outcome === "answered");
		assert.deepEqual([result.stepKind, result.ownerCalled, result.choice], ["code", true, "call_owner"]);
		const decision = (await decisionsOf(task))[0]!;
		assert.deepEqual([decision.payload.choice, decision.payload.answer], ["call_owner", undefined]);
	});

	it("a block the owner handles is not asked at all", async () => {
		const task = await makeBlocked("execution", { handler: "owner" });
		adapter.say({ choice: "retry", reason: "never asked" });
		const starts = adapter.starts.length;
		const round = await loopOf().pressOnce();
		assert.ok(!round.asked.some((entry) => entry.taskId === task));
		assert.equal(adapter.starts.length, starts);
		assert.equal((await ledger(task)).length, 0);
	});

	it("an engineer that cannot answer is asked again in the next round and nobody is told", async () => {
		const task = await makeBlocked("dependency");
		await admin`UPDATE agents SET configuration = ${jsonb({ gateBlocked: true, gateResetAt: "2999-01-01T00:00:00.000Z" })}::text::jsonb WHERE id = ${engineerAgent!}`;
		const loop = loopOf();
		assert.deepEqual((await loop.pressOnce()).asked.find((entry) => entry.taskId === task)?.result, { outcome: "waiting", reason: "engineer_unavailable" });
		assert.deepEqual((await loop.pressOnce()).asked.find((entry) => entry.taskId === task)?.result, { outcome: "waiting", reason: "engineer_unavailable" });
		await admin`UPDATE agents SET configuration = '{}'::jsonb WHERE id = ${engineerAgent!}`;
		adapter.say({ choice: "remove_dependency", reason: "not needed" });
		assert.equal((await loop.pressOnce()).asked.find((entry) => entry.taskId === task)?.result.outcome, "answered");
		assert.equal((await ledger(task)).length, 1);
		assert.equal((await noticesOf(task)).length, 1, "the one notice is the decision's, none came from waiting");
	});
});

describe("the loop's own rules", () => {
	it("a full batch continues after its last id in the next round, so no task is starved, and starts over when the list ends", async () => {
		const tasks = [];
		for (let i = 0; i < 5; i++) tasks.push(await makeBlocked("execution"));
		const asked: string[] = [];
		const loop = createBlockAnswerLoop({ repo: control, batch: 2, log: () => undefined, answer: async ({ taskId }) => { asked.push(taskId); return { outcome: "none", reason: "in_flight" }; } });
		const rounds = [];
		for (let i = 0; i < 4; i++) rounds.push((await loop.pressOnce()).asked.map((entry) => entry.taskId));
		const sorted = [...tasks].sort();
		assert.deepEqual(rounds, [sorted.slice(0, 2), sorted.slice(2, 4), sorted.slice(4), sorted.slice(0, 2)]);
	});

	it("a task whose step fails is reported and the others are still asked; the failure is asked again next round", async () => {
		const tasks = [await makeBlocked("execution"), await makeBlocked("execution"), await makeBlocked("execution")].sort();
		const logged: string[] = [];
		const asked: string[] = [];
		const loop = createBlockAnswerLoop({
			repo: control, log: (message) => logged.push(message),
			answer: async ({ taskId }) => { asked.push(taskId); if (taskId === tasks[1]) throw new Error("the database blinked"); return { outcome: "none", reason: "in_flight" }; },
		});
		const round = await loop.pressOnce();
		assert.deepEqual(asked, tasks);
		assert.deepEqual(round.asked.map((entry) => entry.result.outcome), ["none", "failed", "none"]);
		assert.equal(logged.length, 1);
		assert.match(logged[0]!, new RegExp(tasks[1]!));
		await loop.pressOnce();
		assert.equal(asked.filter((id) => id === tasks[1]).length, 2);
	});

	it("run goes round after round until it is aborted, waiting between rounds, and asks again after a step that threw", async () => {
		const task = await makeBlocked("execution");
		const controller = new AbortController();
		let calls = 0, sleeps = 0;
		const loop = createBlockAnswerLoop({
			repo: control, log: () => undefined,
			timers: { every: () => () => undefined, sleep: async () => { sleeps += 1; if (sleeps === 3) controller.abort(); } },
			answer: async ({ taskId }) => { if (taskId !== task) return { outcome: "none", reason: "in_flight" }; calls += 1; if (calls === 1) throw new Error("first round fails"); return { outcome: "none", reason: "in_flight" }; },
		});
		await loop.run(controller.signal, 1);
		assert.equal(sleeps, 3);
		assert.equal(calls, 3, "asked again in every round, also after the failed one");
	});

	it("a round that cannot list the tasks (the database is away) is reported once per message and tried again", async () => {
		const controller = new AbortController();
		let lists = 0, sleeps = 0;
		const logged: string[] = [];
		const loop = createBlockAnswerLoop({
			repo: { tasks: { blockedForEngineer: async () => { lists += 1; if (lists <= 2) throw new Error("connection refused"); return []; } } },
			log: (message) => logged.push(message), answer: async () => ({ outcome: "none", reason: "not_blocked" }),
			timers: { every: () => () => undefined, sleep: async () => { sleeps += 1; if (sleeps === 3) controller.abort(); } },
		});
		await loop.run(controller.signal, 1);
		assert.equal(lists, 3);
		assert.equal(logged.filter((message) => message.includes("a round failed")).length, 1, "the same problem is reported once");
		assert.equal(logged.filter((message) => message.includes("asking again")).length, 1, "and the recovery once");
	});
});
