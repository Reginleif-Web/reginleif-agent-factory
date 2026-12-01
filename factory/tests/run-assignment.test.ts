import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { RecordRun } from "../control/activities/record-run.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, databaseBench } from "./database-bench.ts";

// The machine of a run is the run row's `worker_id` (temporal.md "Run outcome"): RecordRun writes it where the workflow assigns the run,
// once, and the worker's reads (the brief, `GET /tasks/{id}/artifacts` for a worker) take the holder from the row. The workflow's own
// calls (every role passes the machine) are checked in task-offpath.test.ts; the brief in run-brief.test.ts.
const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle>, control: Repo;
const [project, agent, machineA, machineB, task] = Array.from({ length: 5 }, () => randomUUID());
const NOW = new Date("2030-01-01T00:00:00.000Z");

const workerOf = async (executionId: string): Promise<string | null> => (await admin`SELECT worker_id FROM task_runs WHERE execution_id = ${executionId}`)[0]!.worker_id;
const run = (executionId: string, workerId: string | null | undefined, status: "starting" | "finished" = "starting", role: "implementer" | "reviewer" = "implementer") =>
	RecordRun(db, { taskId: task!, executionId, role, agentId: agent!, ...(workerId === undefined ? {} : { workerId }), attemptNumber: null, status }, NOW);

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 2 });
	db = drizzle(controlClient);
	control = createRepo(db);
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'run assignment')`;
	await admin`INSERT INTO agents(id,name,provider,enabled) VALUES (${agent!},'runner','claude',true)`;
	await admin`INSERT INTO workers(id,machine_id) VALUES (${machineA!},'assign-a'), (${machineB!},'assign-b')`;
	await admin`INSERT INTO tasks(id,project_id,title,status,origin_type,depth,workflow_id,current_revision) VALUES (${task!},${project!},'assigned','ASSIGNED','owner',0,${"task-" + task!},1)`;
});
after(async () => { await controlClient?.end(); await admin?.end(); });

describe("RecordRun writes the machine where the run is assigned", () => {
	it("the first call names the machine and the row keeps it through every later call, also one that names another machine", async () => {
		const execution = randomUUID();
		assert.deepEqual(await run(execution, machineA, "starting", "reviewer"), { recorded: true });
		assert.equal(await workerOf(execution), machineA);
		assert.deepEqual(await run(execution, machineA, "finished", "reviewer"), { recorded: false });
		assert.equal(await workerOf(execution), machineA);
		await run(execution, machineB, "finished", "reviewer");
		assert.equal(await workerOf(execution), machineA, "a run is never moved to another machine");
		assert.equal((await admin`SELECT status FROM task_runs WHERE execution_id = ${execution}`)[0]!.status, "finished");
	});

	it("a row recorded with no machine is filled by a later call that names it, and a call with none leaves it empty", async () => {
		const execution = randomUUID();
		await run(execution, undefined);
		assert.equal(await workerOf(execution), null);
		await run(execution, undefined, "finished");
		assert.equal(await workerOf(execution), null);
		await run(execution, machineB, "finished");
		assert.equal(await workerOf(execution), machineB);
	});
});

describe("the worker's artifact route sees the runs the row gives it", () => {
	it("an artifact of a run is the worker's only when the run row names that worker", async () => {
		const own = randomUUID(), foreign = randomUUID(), unassigned = randomUUID();
		for (const [execution, machine] of [[own, machineA], [foreign, machineB], [unassigned, undefined]] as const) await run(execution, machine);
		const artifacts: Record<string, string> = {};
		for (const execution of [own, foreign, unassigned]) {
			const runId = (await admin`SELECT id FROM task_runs WHERE execution_id = ${execution}`)[0]!.id as string;
			const id = randomUUID();
			artifacts[execution] = id;
			await admin`INSERT INTO task_artifacts(id,task_id,run_id,artifact_type,storage_backend,storage_key,upload_state) VALUES (${id},${task!},${runId},'log','fs',${"key-" + id},'confirmed')`;
		}
		const seen = (await control.taskReads.artifacts({ taskId: task!, workerId: machineA!, includeDeleted: false })).map((artifact) => artifact.id);
		assert.deepEqual(seen, [artifacts[own]!], "the worker sees its own run's artifact and neither another worker's nor an unassigned run's");
		assert.equal((await control.taskReads.artifacts({ taskId: task!, includeDeleted: false })).filter((artifact) => Object.values(artifacts).includes(artifact.id)).length, 3, "the owner and the readers see all of them");
	});
});
