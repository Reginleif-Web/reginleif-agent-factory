// The queue for the graphics card (database.md "The graphics card", migration 0032): one open request per task, served by priority (higher first) and then by the time of
// the request, one holder per machine, no preemption; a request or a lease ends with the task's holding states and with the end of the run that took the card over, and
// the end wakes the waiting tasks. Real database, the repo as the control component uses it. Probe categories `gpu-order`, `gpu-head-skip`.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "../db/migrate.ts";
import { GpuHeld } from "../db/repo/gpu-leases.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let migrator: ReturnType<typeof connectBench>;
let control: ReturnType<typeof connectBench>;
let repo: Repo;

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migrator = connectBench(bench.migratorUrl);
	control = connectBench(bench.controlUrl);
	repo = createRepo(drizzle(control));
});
after(async () => {
	await control?.end();
	await migrator?.end();
	await (await benchPromise)?.dispose();
});

const T0 = Date.parse("2030-01-01T00:00:00Z");
const at = (seconds: number): Date => new Date(T0 + seconds * 1000);

const machine = async (): Promise<string> => {
	const id = randomUUID();
	await migrator`INSERT INTO workers (id, name, platform, status) VALUES (${id}, ${`w-${id}`}, 'linux', 'online')`;
	return id;
};
const taskIn = async (status = "ASSIGNED", priority: number | null = 0): Promise<string> => {
	const id = randomUUID();
	await migrator`INSERT INTO tasks (id, depth, status, priority) VALUES (${id}, 0, ${status}, ${priority})`;
	return id;
};
const ask = async (worker: string, task: string, priority: number | null, seconds: number) =>
	repo.gpuLeases.request({ id: randomUUID(), taskId: task, workerId: worker, priority, requestedAt: at(seconds) });
const headOf = async (worker: string): Promise<string | undefined> => (await repo.gpuLeases.head(worker))?.taskId;

describe("the request", () => {
	it("is one per task: asking again returns the open row unchanged", async () => {
		const worker = await machine(), task = await taskIn();
		const first = await ask(worker, task, 5, 0);
		const again = await ask(worker, task, 9, 100);
		assert.equal(again.id, first.id);
		assert.equal(again.priority, 5, "the priority is the one of the first request");
		assert.equal(again.requestedAt.getTime(), at(0).getTime(), "so is its time");
		assert.equal((await migrator`SELECT 1 FROM gpu_leases WHERE task_id = ${task}`).length, 1);
	});

	it("takes a null priority as 0 and keeps the priority it was made with", async () => {
		const worker = await machine(), task = await taskIn("ASSIGNED", 7);
		assert.equal((await ask(worker, task, null, 0)).priority, 0);
		await migrator`UPDATE tasks SET priority = 99 WHERE id = ${task}`;
		assert.equal((await repo.gpuLeases.liveOf(task))!.priority, 0);
	});

	it("is made again after the first ended", async () => {
		const worker = await machine(), task = await taskIn();
		const first = await ask(worker, task, 1, 0);
		assert.equal(await repo.gpuLeases.release(task, "withdrawn"), true);
		assert.equal(await repo.gpuLeases.release(task, "withdrawn"), false, "nothing left to end");
		const second = await ask(worker, task, 1, 5);
		assert.notEqual(second.id, first.id);
	});
});

describe("the order of the queue", () => {
	it("is priority, highest first, then the time of the request, earliest first", async () => {
		const worker = await machine();
		const [low, lowLater, high, highLater, mid] = await Promise.all([taskIn(), taskIn(), taskIn(), taskIn(), taskIn()]);
		// Made in an order that is not the answer: the order comes from the two keys, not from the insert.
		await ask(worker, lowLater, 1, 30);
		await ask(worker, highLater, 10, 20);
		await ask(worker, low, 1, 10);
		await ask(worker, mid, 5, 0);
		await ask(worker, high, 10, 40);
		assert.deepEqual((await repo.gpuLeases.queue(worker)).map((row) => row.taskId), [highLater, high, mid, low, lowLater]);
		assert.equal(await headOf(worker), highLater);
	});

	it("is per machine: another machine's requests never stand before or behind", async () => {
		const [one, two] = [await machine(), await machine()];
		const [a, b] = [await taskIn(), await taskIn()];
		await ask(one, a, 1, 0);
		await ask(two, b, 100, 0);
		assert.equal(await headOf(one), a);
		assert.equal(await headOf(two), b);
	});

	it("leaves the head to the next request when the head is granted, and skips a head that the routing leaves in the queue", async () => {
		const worker = await machine();
		const [first, second, third] = [await taskIn(), await taskIn(), await taskIn()];
		await ask(worker, first, 3, 0);
		await ask(worker, second, 2, 0);
		await ask(worker, third, 1, 0);
		// The head cannot be placed by another filter: the routing grants the next request, and the head keeps its place for the next time.
		assert.ok(await repo.gpuLeases.grant(second));
		assert.deepEqual((await repo.gpuLeases.queue(worker)).map((row) => row.taskId), [first, third]);
		assert.equal((await repo.gpuLeases.heldOn(worker))!.taskId, second);
	});
});

describe("the card of a machine", () => {
	it("has one holder: a second grant is refused by the database, with no preemption", async () => {
		const worker = await machine();
		const [holder, urgent] = [await taskIn(), await taskIn()];
		await ask(worker, holder, 1, 0);
		await ask(worker, urgent, 1000, 1);
		assert.ok(await repo.gpuLeases.grant(holder));
		await assert.rejects(repo.gpuLeases.grant(urgent), GpuHeld);
		assert.equal((await repo.gpuLeases.heldOn(worker))!.taskId, holder, "the urgent task did not take the card");
		assert.equal((await repo.gpuLeases.liveOf(urgent))!.grantedAt, null);
		await assert.rejects(migrator`UPDATE gpu_leases SET granted_at = now() WHERE task_id = ${urgent} AND released_at IS NULL`, /gpu_leases_held_machine/);
	});

	it("is held again on another machine at once, and granting twice is no change", async () => {
		const [one, two] = [await machine(), await machine()];
		const [a, b] = [await taskIn(), await taskIn()];
		await ask(one, a, 0, 0);
		await ask(two, b, 0, 0);
		const granted = await repo.gpuLeases.grant(a);
		assert.ok(granted);
		assert.equal(await repo.gpuLeases.grant(a), null, "already granted");
		assert.ok(await repo.gpuLeases.grant(b));
		assert.equal(await repo.gpuLeases.grant(randomUUID()), null, "no request, no grant");
	});

	it("is free again for the next request when the holder is released", async () => {
		const worker = await machine();
		const [a, b] = [await taskIn(), await taskIn()];
		await ask(worker, a, 1, 0);
		await ask(worker, b, 1, 1);
		await repo.gpuLeases.grant(a);
		await repo.gpuLeases.release(a, "withdrawn");
		assert.equal(await repo.gpuLeases.heldOn(worker), undefined);
		assert.equal(await headOf(worker), b);
		assert.ok(await repo.gpuLeases.grant(b));
	});
});

describe("the end of a request or a lease", () => {
	it("comes with the task leaving the states in which it holds an agent: a waiting request and a held card alike", async () => {
		const worker = await machine();
		const [waiting, holder, kept] = [await taskIn("ASSIGNED"), await taskIn("RUNNING"), await taskIn("ASSIGNED")];
		await ask(worker, holder, 1, 0);
		await repo.gpuLeases.grant(holder);
		await ask(worker, waiting, 1, 1);
		await ask(worker, kept, 1, 2);
		await migrator`UPDATE tasks SET status = 'CANCELLED' WHERE id = ${waiting}`;
		await migrator`UPDATE tasks SET status = 'CANCELLED' WHERE id = ${holder}`;
		const rows = await migrator`SELECT task_id, release_reason FROM gpu_leases WHERE task_id IN ${migrator([waiting, holder, kept])} ORDER BY task_id`;
		assert.deepEqual(Object.fromEntries(rows.map((r) => [r.task_id, r.release_reason])), { [waiting]: "task_left_cancelled", [holder]: "task_left_cancelled", [kept]: null });
		assert.equal(await repo.gpuLeases.heldOn(worker), undefined);
		assert.equal(await headOf(worker), kept, "the task that stayed is now the head");
	});

	it("does not come with a move between holding states", async () => {
		const worker = await machine(), task = await taskIn("ASSIGNED");
		await ask(worker, task, 1, 0);
		await repo.gpuLeases.grant(task);
		await migrator`UPDATE tasks SET status = 'RUNNING' WHERE id = ${task}`;
		await migrator`UPDATE tasks SET status = 'VERIFYING' WHERE id = ${task}`;
		assert.equal((await repo.gpuLeases.heldOn(worker))?.taskId, task);
	});

	it("comes with the deletion of the task", async () => {
		const worker = await machine(), task = await taskIn("ASSIGNED");
		await ask(worker, task, 1, 0);
		await repo.gpuLeases.grant(task);
		await migrator`UPDATE tasks SET status = 'CANCELLED', deleted_at = now() WHERE id = ${task}`;
		assert.equal((await migrator`SELECT release_reason FROM gpu_leases WHERE task_id = ${task}`)[0]!.release_reason, "task_deleted");
	});

	it("comes with the end of the run that took the card over, while the task still waits for its checks", async () => {
		const worker = await machine(), task = await taskIn("RUNNING");
		await ask(worker, task, 1, 0);
		await repo.gpuLeases.grant(task);
		const agent = randomUUID();
		await migrator`INSERT INTO agents (id, provider) VALUES (${agent}, 'comfyui')`;
		const run = randomUUID();
		await migrator`INSERT INTO task_runs (id, task_id, agent_id, role, status, worker_id) VALUES (${run}, ${task}, ${agent}, 'generator', 'running', ${worker})`;
		assert.equal((await repo.gpuLeases.heldOn(worker))?.taskId, task, "a live run keeps the card");
		await migrator`UPDATE tasks SET status = 'VERIFYING' WHERE id = ${task}`;
		assert.equal((await repo.gpuLeases.heldOn(worker))?.taskId, task, "so does the task's move to its checks while the run lives");
		await migrator`UPDATE task_runs SET status = 'unclear' WHERE id = ${run}`;
		assert.equal((await repo.gpuLeases.heldOn(worker))?.taskId, task, "unclear is not an end");
		await migrator`UPDATE task_runs SET status = 'finished' WHERE id = ${run}`;
		assert.equal(await repo.gpuLeases.heldOn(worker), undefined);
		assert.equal((await migrator`SELECT release_reason FROM gpu_leases WHERE task_id = ${task}`)[0]!.release_reason, "run_ended");
	});

	it("leaves a request that is not granted yet when a run of its task ends", async () => {
		const worker = await machine(), task = await taskIn("ASSIGNED");
		await ask(worker, task, 1, 0);
		const agent = randomUUID();
		await migrator`INSERT INTO agents (id, provider) VALUES (${agent}, 'claude')`;
		await migrator`INSERT INTO task_runs (id, task_id, agent_id, role, status, worker_id) VALUES (${randomUUID()}, ${task}, ${agent}, 'planner', 'finished', ${worker})`;
		assert.equal((await repo.gpuLeases.liveOf(task))?.grantedAt, null);
		assert.equal(await headOf(worker), task);
	});
});

describe("the wake of the waiting tasks", () => {
	it("is written when a lease ends: one row for each task that waits for an agent, in any project, and none for the task that ended", async () => {
		const worker = await machine();
		const [holder, waiterOne, waiterTwo, runningElsewhere] = [await taskIn("RUNNING"), await taskIn("ASSIGNED"), await taskIn("PLANNING"), await taskIn("RUNNING")];
		await ask(worker, holder, 1, 0);
		await repo.gpuLeases.grant(holder);
		await repo.gpuLeases.release(holder, "withdrawn");
		const woken = (await migrator`SELECT task_id FROM outbox_events WHERE kind = 'wake' AND payload->>'cause' = 'gpu' AND task_id IN ${migrator([holder, waiterOne, waiterTwo, runningElsewhere])}`).map((r) => r.task_id as string);
		assert.ok(woken.includes(waiterOne) && woken.includes(waiterTwo), "the tasks that wait for an agent are woken");
		assert.ok(!woken.includes(holder) && !woken.includes(runningElsewhere), "the ended lease's own task and tasks that wait for nothing are not");
	});
});

describe("who may write", () => {
	it("is the control role alone: the API role reads and writes nothing here", async () => {
		const bench = await benchPromise;
		const api = connectBench(bench.apiUrl);
		try {
			await assert.rejects(api`SELECT 1 FROM gpu_leases`, /permission denied/);
		} finally {
			await api.end();
		}
		await assert.rejects(control`DELETE FROM gpu_leases`, /permission denied/);
	});
});
