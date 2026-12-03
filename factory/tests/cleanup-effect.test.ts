// A `cleanup` outbox order reaches the worker's CleanupWorkspace (database.md "Cleanup on command", temporal.md "Orders of the outbox"):
// the relay's effect names the task's worktrees from PostgreSQL and runs the activity on the machine that holds each one, through
// Temporal. Real PostgreSQL (one disposable database per file), the real Temporal test server, the real activities of the worker over
// the world of worker-helpers (its Git records every cleanup it is asked for).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { createCleanupEffect } from "../control/cleanup-effect.ts";
import { createMachineOrders } from "../control/machine-orders.ts";
import { machineQueue } from "../contracts/machine-queue.ts";
import { createOutboxRelay, type RelayRepo, type RelayTimers } from "../control/outbox-relay.ts";
import { CONTRACT_VERSION, MACHINE_CONTRACTS } from "../contracts/machine-activities.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { asTemporalFailure, createMachineActivities } from "../worker/activities/index.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { fakeTemporal } from "./outbox-relay-fakes.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { controlBundle, stubSettings } from "./temporal/task-stub.ts";
import { briefOf, makeWorld, REPO_URL } from "./worker-helpers.ts";

const V = CONTRACT_VERSION;
const bench = databaseBench(import.meta.url);
const MACHINE = "m1";
const noTimers: RelayTimers = { every: () => () => undefined, sleep: async () => undefined };

describe("a cleanup order reaches CleanupWorkspace", () => {
	let tmp: TestWorkflowEnvironment;
	let admin: ReturnType<typeof connectBench>;
	let controlSql: ReturnType<typeof postgres>;
	let control: Repo;
	let bundle: Awaited<ReturnType<typeof controlBundle>>;
	const workerId = randomUUID();

	before(async () => {
		const handle = await bench;
		await migrate({ url: handle.migratorUrl });
		admin = connectBench(handle.migratorUrl);
		controlSql = postgres(handle.controlUrl, { max: 2 });
		control = createRepo(drizzle(controlSql));
		const settings: Record<string, unknown> = { ...stubSettings(), "act.CleanupWorkspace.S": 3600, "act.CleanupWorkspace.Q": 3600 };
		for (const [key, value] of Object.entries(settings)) await admin`INSERT INTO settings(key,value) VALUES (${key}, ${jsonb(value)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
		await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${workerId}, ${MACHINE}, 'online', ${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
		tmp = await startTimeSkipping();
		bundle = await controlBundle();
	});
	after(async () => {
		await controlSql?.end();
		await admin?.end();
		await tmp?.teardown();
	});

	it("the order runs CleanupWorkspace once per worktree, ends done, marks the worktree cleaned, and a redelivery runs nothing again", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const machine = world.machine();
		const acts = createMachineActivities(machine.deps);
		const executionId = randomUUID();
		world.api.briefs.set(executionId, briefOf(executionId));
		const prepared = (await acts.PrepareWorkspace({ contractVersion: V, executionId, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
		const cleanupCalls: string[] = [];
		const cleanupEvents = (): number => world.git.events.filter((event) => event === `git:cleanup:${prepared.worktreePath}`).length;

		const taskId = randomUUID();
		const workspaceId = randomUUID();
		const orderId = randomUUID();
		await admin`INSERT INTO tasks (id, depth, status) VALUES (${taskId}, 0, 'ACCEPTED')`;
		await admin`INSERT INTO workspaces (id, task_id, worker_id, repository, worktree_path, state) VALUES (${workspaceId}, ${taskId}, ${workerId}, ${REPO_URL}, ${prepared.worktreePath}, 'done')`;
		await admin`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload) VALUES (${orderId}, 'cleanup', ${taskId}, 'pending', 0, ${jsonb({ task_id: taskId, force: false })}::text::jsonb)`;

		const relay = createOutboxRelay({
			repo: control as unknown as RelayRepo, workflows: fakeTemporal().client, owner: "relay-cleanup", timers: noTimers,
			effects: { stopRun: async () => undefined, cleanup: createCleanupEffect({ tasks: control.tasks, orders: createMachineOrders(tmp.client, control.settings) }) },
		});
		const machineWorker = await Worker.create({
			connection: tmp.nativeConnection, taskQueue: machineQueue(workerId),
			activities: { CleanupWorkspace: async (input: { worktreePath: string }) => { cleanupCalls.push(input.worktreePath); try { return await acts.CleanupWorkspace(input); } catch (error) { throw asTemporalFailure(error); } } },
		});
		const controlWorker = await Worker.create({ connection: tmp.nativeConnection, taskQueue: "control", workflowBundle: bundle, activities: {}, enableNonLocalActivities: false });
		const stateOf = async (): Promise<string> => (await admin`SELECT state FROM workspaces WHERE id = ${workspaceId}`)[0]!.state as string;
		const orderState = async (): Promise<string> => (await admin`SELECT state FROM outbox_events WHERE id = ${orderId}`)[0]!.state as string;

		await controlWorker.runUntil(machineWorker.runUntil((async () => {
			const first = await relay.pressOnce();
			assert.deepEqual(first.rows.map((row) => row.outcome), ["sent"], "the handler returning is not the answer: the row ends sent");
			assert.equal(first.confirmed, 1, "and the sweep closes it at once, because the worktree's answer is on record");
			assert.equal(await orderState(), "done");
			assert.equal(await stateOf(), "cleaned");
			assert.deepEqual(cleanupCalls, [prepared.worktreePath], "CleanupWorkspace ran once, with the worktree of the task");
			assert.equal(cleanupEvents(), 1);

			// A redelivery of the same order (a lease taken over, say) while the worktree is not yet marked: the workflow of the order is joined, the activity does not run again.
			await admin`UPDATE outbox_events SET state = 'pending', attempts = 0, done_at = NULL WHERE id = ${orderId}`;
			await admin`UPDATE workspaces SET state = 'done', cleaned_at = NULL WHERE id = ${workspaceId}`;
			const again = await relay.pressOnce();
			assert.deepEqual(again.rows.map((row) => row.outcome), ["sent"]);
			assert.equal(await orderState(), "done");
			assert.deepEqual(cleanupCalls, [prepared.worktreePath], "the repeated order ran the activity no second time");
			assert.equal(cleanupEvents(), 1);
			assert.equal(await stateOf(), "cleaned");

			// A worktree already cleaned is not asked for at all.
			await admin`UPDATE outbox_events SET state = 'pending', attempts = 0, done_at = NULL WHERE id = ${orderId}`;
			await relay.pressOnce();
			assert.deepEqual(cleanupCalls, [prepared.worktreePath]);
		})()));
	});

	it("a cleanup order of a task with no worktree on record ends done and sends nothing", { timeout: 60_000 }, async () => {
		const taskId = randomUUID();
		const orderId = randomUUID();
		await admin`INSERT INTO tasks (id, depth, status) VALUES (${taskId}, 0, 'ACCEPTED')`;
		await admin`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload) VALUES (${orderId}, 'cleanup', ${taskId}, 'pending', 0, ${jsonb({ task_id: taskId, force: false })}::text::jsonb)`;
		let sent = 0;
		const relay = createOutboxRelay({
			repo: control as unknown as RelayRepo, workflows: fakeTemporal().client, owner: "relay-cleanup-empty", timers: noTimers,
			effects: { stopRun: async () => undefined, cleanup: createCleanupEffect({ tasks: control.tasks, orders: { cleanupWorkspace: async () => { sent += 1; return { status: "removed" as const }; } } }) },
		});
		assert.deepEqual((await relay.pressOnce()).rows.map((row) => row.outcome), ["sent"]);
		assert.equal((await admin`SELECT state FROM outbox_events WHERE id = ${orderId}`)[0]!.state, "done", "nothing is left unanswered, so the sweep closes it");
		assert.equal(sent, 0);
	});

	it("a machine that does not answer fails the order for a retry, never done", { timeout: 60_000 }, async () => {
		const taskId = randomUUID();
		const workspaceId = randomUUID();
		const orderId = randomUUID();
		await admin`INSERT INTO tasks (id, depth, status) VALUES (${taskId}, 0, 'ACCEPTED')`;
		await admin`INSERT INTO workspaces (id, task_id, worker_id, worktree_path, state) VALUES (${workspaceId}, ${taskId}, ${workerId}, '/not/answered', 'done')`;
		await admin`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload) VALUES (${orderId}, 'cleanup', ${taskId}, 'pending', 0, ${jsonb({ task_id: taskId, force: false })}::text::jsonb)`;
		const relay = createOutboxRelay({
			repo: control as unknown as RelayRepo, workflows: fakeTemporal().client, owner: "relay-cleanup-down", timers: noTimers,
			effects: { stopRun: async () => undefined, cleanup: createCleanupEffect({ tasks: control.tasks, orders: { cleanupWorkspace: async () => { throw new Error("the machine did not answer"); } } }) },
		});
		assert.deepEqual((await relay.pressOnce()).rows.map((row) => row.outcome), ["released"]);
		assert.equal((await admin`SELECT state FROM workspaces WHERE id = ${workspaceId}`)[0]!.state, "done", "the worktree is not marked");
	});

	it("the dry run lists exactly the worktrees the order asks about, a kept one included, and the kept one stays", { timeout: 60_000 }, async () => {
		const taskId = randomUUID();
		const orderId = randomUUID();
		const rows = [
			{ id: randomUUID(), path: "/trees/plain", state: "done" },
			{ id: randomUUID(), path: "/trees/unpublished", state: "kept" }, // kept by an earlier order: it is asked again, never forced
			{ id: randomUUID(), path: "/trees/already", state: "cleaned" },
			{ id: randomUUID(), path: null, state: "done" },
		];
		await admin`INSERT INTO tasks (id, depth, status) VALUES (${taskId}, 0, 'ACCEPTED')`;
		for (const [index, row] of rows.entries()) {
			await admin`INSERT INTO workspaces (id, task_id, worker_id, worktree_path, state, created_at) VALUES (${row.id}, ${taskId}, ${workerId}, ${row.path}, ${row.state}, now() + ${index} * interval '1 second')`;
		}
		await admin`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload) VALUES (${orderId}, 'cleanup', ${taskId}, 'pending', 0, ${jsonb({ task_id: taskId })}::text::jsonb)`;

		const planned = (await control.tasks.cleanupItems(taskId)).map((item) => item.ref);
		const asked: string[] = [];
		const relay = createOutboxRelay({
			repo: control as unknown as RelayRepo, workflows: fakeTemporal().client, owner: "relay-cleanup-dry", timers: noTimers,
			effects: {
				stopRun: async () => undefined,
				cleanup: createCleanupEffect({ tasks: control.tasks, orders: { cleanupWorkspace: async (_machine, _order, key, path) => { asked.push(key); return { status: path === "/trees/unpublished" ? "kept" as const : "removed" as const }; } } }),
			},
		});
		assert.deepEqual((await relay.pressOnce()).rows.map((row) => row.outcome), ["sent"]);
		assert.equal((await admin`SELECT state FROM outbox_events WHERE id = ${orderId}`)[0]!.state, "done", "a kept worktree is the machine's answer: the order closes");
		assert.deepEqual(planned, [rows[0]!.id, rows[1]!.id], "the plan names the worktrees with a path that are not cleaned");
		assert.deepEqual(asked, planned, "the order asked the worker about exactly the planned worktrees, in the same order");
		const stateOf = async (id: string): Promise<string> => (await admin`SELECT state FROM workspaces WHERE id = ${id}`)[0]!.state as string;
		assert.equal(await stateOf(rows[0]!.id), "cleaned");
		assert.equal(await stateOf(rows[1]!.id), "kept", "a worktree the worker keeps stays on record, never forced");
		assert.deepEqual((await control.tasks.cleanupItems(taskId)).map((item) => item.ref), [rows[1]!.id], "a kept one is still on the plan: a later order asks again");
	});

	it("the contract of CleanupWorkspace has no force: a force field is refused, the plan has no other word", () => {
		const input = MACHINE_CONTRACTS.CleanupWorkspace.input;
		assert.equal(input.safeParse({ contractVersion: V, worktreePath: "/work/exec-1" }).success, true);
		for (const extra of [{ force: true }, { force: false }, { forced: true }, { discardUnpublished: true }]) {
			assert.equal(input.safeParse({ contractVersion: V, worktreePath: "/work/exec-1", ...extra }).success, false, JSON.stringify(extra));
		}
		assert.equal(MACHINE_CONTRACTS.CleanupWorkspace.output.safeParse({ status: "removed", reason: "unpublishedChanges" }).success, true, "the worker's answer for kept work is unchanged");
	});
});
