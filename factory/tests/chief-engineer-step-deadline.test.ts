import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { StartInput } from "../adapters/api.ts";
import { createEngineerSteps, type EngineerStepGuard } from "../control/activities/index.ts";
import type { AskChiefEngineerWiring } from "../control/activities/engineer-run.ts";
import type { DeadlineTimer } from "../control/step-deadline.ts";
import { canonicalJson, requestHash } from "../api/second-press.ts";
import type { BlockKind } from "../contracts/states.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";

// The deadline of the chief engineer's two loop steps (control/step-deadline.ts, control/activities/index.ts `createEngineerSteps`): the real database
// and the real steps, an adapter whose start or status read never returns, and a fake timer and clock the test moves, so nothing waits for real. A call
// that hangs is cut off at its S and the work waits; a later pass at the same work starts no second call while the hung one runs (at most one call per
// key in flight); passes that keep finding it hung for the whole C end the engineer's run as failed, the way an engineer's failure ends it (the work
// stays open, nobody is told, the next call makes a new attempt).
const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>;
let control: Repo, db: ReturnType<typeof drizzle>;
const [project, engineerAgent, requesterAgent, requesterRun, requestTask, owner, clause] = Array.from({ length: 7 }, () => randomUUID());

/** An engineer that hangs where the test says: the start of the run, or a read of its status. Records what it was told to stop. */
class HungAdapter extends FakeEngineerAdapter {
	hang: "none" | "start" | "status" = "none";
	readonly cancelled: string[] = [];
	private reached = 0;
	private waiting: { readonly count: number; readonly resolve: () => void }[] = [];
	private releases: (() => void)[] = [];
	/** Resolves once `count` calls of the hung operation have begun. */
	async untilReached(count: number): Promise<void> {
		if (this.reached >= count) return;
		await new Promise<void>((resolve) => { this.waiting.push({ count, resolve }); });
	}
	/** The hung status reads answer as the fake would (the call that was cut off comes back late). */
	reachedCount(): number { return this.reached; }
	release(): void { for (const release of this.releases.splice(0)) release(); }
	private arrive(): void {
		this.reached += 1;
		for (const w of this.waiting) if (this.reached >= w.count) w.resolve();
	}
	override async start(input: StartInput) {
		if (this.hang === "start") { this.arrive(); return new Promise<never>(() => undefined); }
		return super.start(input);
	}
	override async getStatus(executionId: string) {
		if (this.hang === "status") { this.arrive(); return new Promise<Awaited<ReturnType<FakeEngineerAdapter["getStatus"]>>>((resolve) => { this.releases.push(() => { void super.getStatus(executionId).then(resolve); }); }); }
		return super.getStatus(executionId);
	}
	override async cancel(executionId: string): Promise<never> { this.cancelled.push(executionId); return undefined as never; }
}

const adapter = new HungAdapter();
const wiring = (): AskChiefEngineerWiring => ({ adapter, model: "fake-model", maxSeconds: 60, scratchDir: (id) => `scratch/${id}` });

// A timer the test fires and a clock it moves: the deadline of S = 20 s and the window of C = 60 s, as the report derives them for AnswerBlock.
const clockOf = () => {
	let nowMs = 5_000_000;
	const pending = new Set<() => void>();
	const timer: DeadlineTimer = { after: (_ms, signal) => new Promise<void>((resolve) => {
		pending.add(resolve);
		signal.addEventListener("abort", () => { pending.delete(resolve); resolve(); }, { once: true });
	}) };
	return { timer, now: () => nowMs, advance: (seconds: number) => { nowMs += seconds * 1000; }, expire: (seconds: number) => { nowMs += seconds * 1000; for (const resolve of [...pending]) resolve(); pending.clear(); } };
};
const guardOf = (clock: ReturnType<typeof clockOf>): EngineerStepGuard => ({
	bounds: { AnswerBlock: { seconds: 20, windowSeconds: 60 }, AskChiefEngineer: { seconds: 12, windowSeconds: 36 } },
	timer: clock.timer, now: clock.now, log: () => undefined,
});

const makeBlocked = async (kind: BlockKind): Promise<string> => {
	const id = randomUUID();
	await admin`INSERT INTO tasks(id,project_id,title,status,origin_type,depth,workflow_id,block_kind,block_handler,block_reason,current_revision)
		VALUES (${id},${project!},'blocked task','BLOCKED','owner',0,${"task-" + id},${kind},'chief_engineer','the reason of the block',1)`;
	return id;
};
let counter = 0;
const makeRequest = async (): Promise<string> => {
	const id = randomUUID();
	await admin`INSERT INTO right_requests(id,task_id,run_id,participant,action,target,conditions,reason,tried,request_hash,handling_task_id)
		VALUES (${id},${requestTask!},${requesterRun!},'builder','read','doc',null,'need it','nothing',${requestHash(canonicalJson({ n: ++counter }))},${requestTask!})`;
	return id;
};
const runsOf = async (taskId: string) => [...await admin`SELECT status, execution_id, error_code FROM task_runs WHERE task_id = ${taskId} AND role = 'chief_engineer' ORDER BY created_at`];
const noticesOf = async (taskId: string) => [...await admin`SELECT event_type FROM notifications WHERE task_id = ${taskId}`];

/** One call of a step that hangs where `adapter.hang` says: the call is let run to its hang, the clock moves by S, the deadline fires. */
const hungCall = async <R>(clock: ReturnType<typeof clockOf>, call: () => Promise<R>, seconds: number): Promise<R> => {
	const reached = adapter.untilReached(hungCalls + 1);
	const result = call();
	// A call that returns before it reached the hang (the engineer unavailable, a refusal) would wait here for ever: it is the test's failure instead.
	let hung = false;
	await Promise.race([reached.then(() => { hung = true; }), result.then((early) => { if (!hung) throw new Error(`the call returned before the hang: ${JSON.stringify(early)}`); })]);
	hungCalls += 1;
	clock.expire(seconds);
	return result;
};
let hungCalls = 0;
/** The loop's next pass at work whose call is still hung: the clock moves by the pass, and no second call reaches the adapter. */
const passWhileHung = async <R>(clock: ReturnType<typeof clockOf>, call: () => Promise<R>, seconds: number): Promise<R> => {
	clock.advance(seconds);
	const result = await call();
	assert.equal(adapter.reachedCount(), hungCalls, "the pass started no second call of the same work");
	return result;
};

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 4 });
	db = drizzle(controlClient);
	control = createRepo(db);
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'chief engineer deadline')`;
	await admin`INSERT INTO owners(id,name) VALUES (${owner!}, 'owner')`;
	await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES
		(${requesterAgent!},'requester','fake','fake','{}'::jsonb,true,1,'{}'::jsonb), (${engineerAgent!},'engineer','fake','claude','{}'::jsonb,true,1,'{}'::jsonb)`;
	await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${randomUUID()},'sd-machine','online',${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
	await admin`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id) VALUES (${requestTask!},${project!},'RUNNING','owner',0,${"task-" + requestTask})`;
	await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id,attempt_number) VALUES (${requesterRun!},${requestTask!},'implementer',${requesterAgent!},'builder','running',${randomUUID()},1)`;
	await admin`INSERT INTO settings(key,value) VALUES ('registry.clauseMaxBytes','100000'::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	await admin`INSERT INTO settings(key,value) VALUES ('chiefEngineer.agentId', ${jsonb(engineerAgent)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	await admin`INSERT INTO registry_records(id,kind,status,scope_type,action,target,reuse,problem,decision) VALUES (${clause!},'rule','draft','global','read',null,'standing','reading project files','Reading a project file is allowed.')`;
	const version = randomUUID();
	await admin`INSERT INTO regulation_versions(id,status,clauses,clauses_bytes) VALUES (${version},'draft',${jsonb([clause])}::text::jsonb,100)`;
	await admin`UPDATE regulation_versions SET status = 'active' WHERE id = ${version}`;
});
after(async () => { await controlClient?.end(); await admin?.end(); });

describe("the chief engineer's steps have a deadline", () => {
	it("AnswerBlock: a start that hangs is cut off at S and not called twice; passes spanning C end the run as failed, and the next call starts a new attempt that answers", async () => {
		const clock = clockOf();
		const steps = createEngineerSteps(control, db, wiring(), guardOf(clock));
		const taskId = await makeBlocked("execution");
		adapter.hang = "start";
		const call = () => steps.AnswerBlock({ taskId });

		assert.deepEqual(await hungCall(clock, call, 20), { outcome: "waiting", reason: "step_timeout" });
		const first = await runsOf(taskId);
		assert.deepEqual(first.map((row) => row.status), ["starting"], "the run of the hung start is waiting to be started again");
		assert.deepEqual(await passWhileHung(clock, call, 20), { outcome: "waiting", reason: "step_timeout" });
		assert.deepEqual((await runsOf(taskId)).map((row) => row.execution_id), [first[0]!.execution_id], "no second run");
		assert.equal(adapter.cancelled.length, 0, "two passes end nothing");

		assert.deepEqual(await passWhileHung(clock, call, 20), { outcome: "waiting", reason: "step_timeout" });
		const ended = await runsOf(taskId);
		assert.deepEqual(ended.map((row) => [row.status, row.error_code]), [["failed", "step_timeout"]], "a call that hung for the whole C ends the run as an engineer's failure does");
		assert.deepEqual(adapter.cancelled, [first[0]!.execution_id], "the run the hung call may have started is told to stop");
		assert.deepEqual(await noticesOf(taskId), [], "nobody is told (G13)");
		assert.equal((await control.tasks.get(taskId))?.status, "BLOCKED", "the block stays open");

		adapter.hang = "none";
		const afresh = await call();
		assert.equal(afresh.outcome, "pending");
		const runs = await runsOf(taskId);
		assert.deepEqual(runs.map((row) => row.status), ["failed", "running"]);
		assert.notEqual(runs[1]!.execution_id, runs[0]!.execution_id, "a new attempt, a new execution id");

		adapter.say({ choice: "retry", reason: "the fault was a lost link" });
		const answered = await call();
		assert.equal(answered.outcome, "answered");
	});

	it("AnswerBlock: a status read that hangs ends the same way", async () => {
		const clock = clockOf();
		const steps = createEngineerSteps(control, db, wiring(), guardOf(clock));
		const taskId = await makeBlocked("dependency");
		adapter.ends = null;
		adapter.hang = "status";
		const call = () => steps.AnswerBlock({ taskId });
		assert.deepEqual(await hungCall(clock, call, 20), { outcome: "waiting", reason: "step_timeout" });
		for (let i = 0; i < 2; i++) assert.deepEqual(await passWhileHung(clock, call, 20), { outcome: "waiting", reason: "step_timeout" });
		assert.deepEqual((await runsOf(taskId)).map((row) => [row.status, row.error_code]), [["failed", "step_timeout"]]);
		adapter.hang = "none";
		assert.equal((await call()).outcome, "pending");
	});

	it("AnswerBlock: a hung call that comes back before C keeps the run: only unbroken hanging ends it", async () => {
		const clock = clockOf();
		const steps = createEngineerSteps(control, db, wiring(), guardOf(clock));
		const taskId = await makeBlocked("execution");
		adapter.ends = null;
		adapter.hang = "status";
		const call = () => steps.AnswerBlock({ taskId });
		await hungCall(clock, call, 20);
		await passWhileHung(clock, call, 20);
		adapter.hang = "none";
		adapter.release();
		// The late call finishes its own work (it records the run as running) and only then frees its key.
		while ((await runsOf(taskId)).at(-1)?.status !== "running") await new Promise((resolve) => setImmediate(resolve));
		for (let tick = 0; tick < 5; tick++) await new Promise((resolve) => setImmediate(resolve));
		assert.equal((await call()).outcome, "pending", "the status read answered: the run is going");
		adapter.hang = "status";
		await hungCall(clock, call, 20);
		await passWhileHung(clock, call, 20);
		assert.deepEqual((await runsOf(taskId)).map((row) => row.status), ["running"], "four hung passes in all, never spanning C in a row: the run was not ended");
		adapter.hang = "none";
		adapter.release();
	});

	it("AskChiefEngineer: the same deadline, with its own S and C", async () => {
		const clock = clockOf();
		const steps = createEngineerSteps(control, db, wiring(), guardOf(clock));
		const requestId = await makeRequest();
		adapter.hang = "start";
		const call = () => steps.AskChiefEngineer({ requestId });
		assert.deepEqual(await hungCall(clock, call, 12), { outcome: "waiting", reason: "step_timeout" });
		assert.deepEqual(await passWhileHung(clock, call, 12), { outcome: "waiting", reason: "step_timeout" });
		const told = adapter.cancelled.length;
		assert.deepEqual(await passWhileHung(clock, call, 12), { outcome: "waiting", reason: "step_timeout" });
		assert.equal(adapter.cancelled.length, told + 1, "the pass that spans C 36 s: the run is ended and told to stop");
		const rows = [...await admin`SELECT status, error_code FROM task_runs WHERE task_id = ${requestTask!} AND role = 'chief_engineer'`];
		assert.ok(rows.some((row) => row.status === "failed" && row.error_code === "step_timeout"));
		adapter.hang = "none";
		assert.equal((await call()).outcome, "pending");
	});
});
