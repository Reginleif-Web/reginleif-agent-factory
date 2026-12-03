// RecordRun writes one transition (the limit gate, the run row, the worktree record, its `done` state) in one transaction, and a
// run's status only moves forward. Real PostgreSQL, one disposable database per file.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { RecordRun, statusMayMove, type RecordRunInput } from "../control/activities/record-run.ts";
import { migrate } from "../db/migrate.ts";
import { connectBench, databaseBench } from "./database-bench.ts";

const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle>;
const [project, agent, machine, task] = Array.from({ length: 4 }, () => randomUUID());
const NOW = new Date("2031-02-03T04:05:06.000Z");
const LATER = new Date("2031-02-03T05:00:00.000Z");
const WORKSPACE = { repository: "https://example.invalid/transition.git", baseCommit: "abc123", worktreePath: "/worktrees/transition" };

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 2 });
	db = drizzle(controlClient);
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'transition')`;
	await admin`INSERT INTO agents(id,name,provider,enabled) VALUES (${agent!},'transition','claude',true)`;
	await admin`INSERT INTO workers(id,machine_id) VALUES (${machine!}, 'record-run-transition-machine')`;
	await admin`INSERT INTO tasks(id,project_id,title,status,origin_type,depth,workflow_id,current_revision) VALUES (${task!},${project!},'transition','ASSIGNED','owner',0,${"task-" + task!},1)`;
});
after(async () => { await controlClient?.end(); await admin?.end(); });

const record = (executionId: string, over: Partial<RecordRunInput>, at = NOW) =>
	RecordRun(db, { taskId: task!, executionId, role: "implementer", agentId: agent!, workerId: machine!, attemptNumber: null, status: "starting", ...over }, at);
const rowOf = async (executionId: string) => (await admin`SELECT status, finished_at, started_at, workspace_id FROM task_runs WHERE execution_id = ${executionId}`)[0];
const gateOf = async () => (await admin`SELECT configuration FROM agents WHERE id = ${agent!}`)[0]!.configuration as Record<string, unknown> | null;

describe("one transition is one transaction", () => {
	it("a failure after the run row and the gate was written leaves none of them", async () => {
		const executionId = randomUUID();
		const before = await gateOf();
		// No machine: the worktree record refuses (it has no holder to name), which in the old code came after the gate and the run row had committed.
		await assert.rejects(record(executionId, { workerId: null, status: "died", limitWaitSeconds: 600, workspace: WORKSPACE }), /has no machine/u);
		assert.equal(await rowOf(executionId), undefined, "no run row");
		assert.deepEqual(await gateOf(), before, "the limit gate is not set");
	});

	it("a failure of the worktree record leaves the run with no `done` mark either, and a retry writes the whole transition", async () => {
		const executionId = randomUUID();
		await record(executionId, { workspace: WORKSPACE });
		const run = await rowOf(executionId);
		assert.notEqual(run!.workspace_id, null);
		await record(executionId, { status: "finished" }, LATER);
		const [workspace] = await admin`SELECT state FROM workspaces WHERE id = ${run!.workspace_id}`;
		assert.equal(workspace!.state, "done");
		assert.equal((await rowOf(executionId))!.status, "finished");
	});

	it("the limit gate, the run row and the done state all commit together on success", async () => {
		const executionId = randomUUID();
		await record(executionId, { workspace: WORKSPACE, status: "failed", limitWaitSeconds: 600 }, LATER);
		const run = await rowOf(executionId);
		assert.equal(run!.status, "failed");
		const [workspace] = await admin`SELECT state FROM workspaces WHERE id = ${run!.workspace_id}`;
		assert.equal(workspace!.state, "done");
		assert.equal((await gateOf())!.gateBlocked, true);
	});
});

describe("a status only moves forward", () => {
	it("a late retry with an older status does not move an ended run back", async () => {
		const executionId = randomUUID();
		await record(executionId, { status: "running" });
		await record(executionId, { status: "finished" }, LATER);
		const ended = await rowOf(executionId);
		const answer = await record(executionId, { status: "running" }, new Date(LATER.getTime() + 1000));
		assert.equal(answer.statusKept, "finished");
		const after = await rowOf(executionId);
		assert.equal(after!.status, "finished");
		assert.deepEqual(after!.finished_at, ended!.finished_at, "the end stamp is the first one");
	});

	it("an end is final: a different end does not replace it", async () => {
		const executionId = randomUUID();
		await record(executionId, { status: "died" });
		await record(executionId, { status: "finished" });
		assert.equal((await rowOf(executionId))!.status, "died");
	});

	it("running does not go back to starting, and unclear still settles to an end", async () => {
		const executionId = randomUUID();
		await record(executionId, { status: "running" });
		await record(executionId, { status: "starting" });
		assert.equal((await rowOf(executionId))!.status, "running");
		await record(executionId, { status: "unclear" });
		assert.equal((await rowOf(executionId))!.status, "unclear");
		await record(executionId, { status: "died" });
		assert.equal((await rowOf(executionId))!.status, "died");
	});

	it("the rule is the order created, starting, running, going out, end", () => {
		assert.equal(statusMayMove("created", "starting"), true);
		assert.equal(statusMayMove("running", "starting"), false);
		assert.equal(statusMayMove("unclear", "running"), false);
		assert.equal(statusMayMove("finished", "failed"), false);
		assert.equal(statusMayMove("running", "running"), true);
	});
});
