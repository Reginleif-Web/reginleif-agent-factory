// A stop order whose result is on another machine stays open until that machine's terminal answer (database.md "Where a right can
// live", temporal.md "Sent and done"): the control host never closes it because its own effect returned. Real PostgreSQL (one
// disposable database per file), the real relay and effect; no Temporal (the order channel is the heartbeat here).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { createOutboxRelay, type RelayRepo, type RelayTimers } from "../control/outbox-relay.ts";
import { createStopRunEffect, folderBypass, stopConfirmation } from "../control/stop-run-effect.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { fakeTemporal } from "./outbox-relay-fakes.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const bench = databaseBench(import.meta.url);
const HOST = "m-host";
const noTimers: RelayTimers = { every: () => () => undefined, sleep: async () => undefined };

describe("a stop order of a run on another machine stays open", () => {
	let admin: ReturnType<typeof connectBench>;
	let controlSql: ReturnType<typeof postgres>;
	let control: Repo;
	const remoteWorker = randomUUID();
	const hostWorker = randomUUID();
	const taskId = randomUUID();

	before(async () => {
		const handle = await bench;
		await migrate({ url: handle.migratorUrl });
		admin = connectBench(handle.migratorUrl);
		controlSql = postgres(handle.controlUrl, { max: 2 });
		control = createRepo(drizzle(controlSql));
		await admin`INSERT INTO settings(key,value) VALUES ('stop.orderSeconds', ${jsonb(5)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
		await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${remoteWorker}, 'm-remote', 'online', ${jsonb({})}::text::jsonb)`;
		await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${hostWorker}, ${HOST}, 'online', ${jsonb({})}::text::jsonb)`;
		await admin`INSERT INTO tasks (id, depth, status, workflow_run_id) VALUES (${taskId}, 0, 'RUNNING', ${randomUUID()})`;
	});
	after(async () => {
		await controlSql?.end();
		await admin?.end();
	});

	/** A run of `worker` and an old order for it (older than stop.orderSeconds, so the effect decides at once). */
	const seed = async (worker: string) => {
		const executionId = randomUUID();
		const runId = randomUUID();
		const orderId = randomUUID();
		await admin`INSERT INTO task_runs (id, task_id, attempt_number, role, worker_id, execution_id, status) VALUES (${runId}, ${taskId}, ${Math.floor(Math.random() * 1e9)}, 'implementer', ${worker}, ${executionId}, 'running')`;
		await admin`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload, created_at) VALUES (${orderId}, 'stop_run', NULL, 'pending', 0, ${jsonb({ run_id: runId, execution_id: executionId })}::text::jsonb, now() - interval '1 hour')`;
		return { executionId, runId, orderId };
	};
	const stateOf = async (orderId: string): Promise<string> => (await admin`SELECT state FROM outbox_events WHERE id = ${orderId}`)[0]!.state as string;
	const relayOver = (executionsRoot: string, owner: string) => createOutboxRelay({
		repo: control as unknown as RelayRepo, workflows: fakeTemporal().client, owner, timers: noTimers,
		effects: {
			stopRun: createStopRunEffect({
				settings: control.settings, confirmed: (id) => control.workers.confirmedStop(id), confirm: stopConfirmation(control),
				bypass: folderBypass(executionsRoot, { machineId: HOST, machineOf: (id) => control.workers.machineOfExecution(id) }),
			}),
			cleanup: async () => undefined,
		},
	});
	const listed = async (worker: string): Promise<string[]> => (await control.workers.stopOrders(worker)).map((order) => order.orderId);

	it("an offline machine's order is not bypassed here, stays open, and is handed out at the next heartbeat, after a restart and after the retry limit", async (t) => {
		const root = await makeScratch("af-stop-open-");
		t.after(() => disposeScratch(root));
		const run = await seed(remoteWorker);
		const first = await relayOver(root.path, "relay-1").pressOnce();
		assert.deepEqual(first.rows.filter((row) => row.id === run.orderId).map((row) => row.outcome), ["sent"], "the effect returning is not the answer");
		assert.equal(await stateOf(run.orderId), "sent");
		assert.notEqual((await new ExecutionFolder(root.path, run.executionId).readStopRequest()).kind, "ok", "no stop request in a folder of this host");
		assert.deepEqual(await listed(remoteWorker), [run.orderId], "the machine's next heartbeat gets the order");

		await relayOver(root.path, "relay-2-after-restart").pressOnce(); // a restarted control component
		assert.equal(await stateOf(run.orderId), "sent");
		assert.deepEqual(await listed(remoteWorker), [run.orderId]);
		assert.deepEqual(await listed(hostWorker), [], "an order is handed out to the machine of its run only");

		await admin`UPDATE outbox_events SET state = 'failed', last_error = 'effect not visible after 8 attempts' WHERE id = ${run.orderId}`;
		assert.deepEqual(await listed(remoteWorker), [run.orderId], "the relay gave up and told the owner, yet the order is still handed out until confirmed");

		await admin`UPDATE outbox_events SET state = 'sent', last_error = NULL, next_attempt_at = NULL WHERE id = ${run.orderId}`;
		const order = (await control.workers.stopOrder(remoteWorker, run.orderId))!;
		assert.equal(await control.workers.confirmStop(order, { path: "heartbeat", workerId: remoteWorker, actor: { id: randomUUID(), actorId: null, requestId: null, principal: null } }), true);
		assert.deepEqual(await listed(remoteWorker), [], "the confirmation closes it for the heartbeat");
		await relayOver(root.path, "relay-3").pressOnce();
		assert.equal(await stateOf(run.orderId), "done", "and the sweep closes the row on the recorded answer");
	});

	it("a run of this very machine is bypassed through its folder, the confirmation is recorded, and the order closes", async (t) => {
		const root = await makeScratch("af-stop-local-");
		t.after(() => disposeScratch(root));
		const run = await seed(hostWorker);
		await relayOver(root.path, "relay-local").pressOnce();
		const request = await new ExecutionFolder(root.path, run.executionId).readStopRequest();
		assert.equal(request.kind === "ok" ? request.value.reason : request.kind, "stop_run_bypass");
		const audit = await admin`SELECT details FROM audit_log WHERE action = 'worker.stop_run' AND target_id = ${run.orderId}`;
		assert.equal(audit.length, 1);
		assert.equal((audit[0]!.details as { path: string }).path, "bypass");
		assert.equal(await stateOf(run.orderId), "done");
		assert.deepEqual(await listed(hostWorker), []);
	});
});
