// The two ways a `stop_run` order reaches the machine (database.md "Where a right can live", temporal.md "Orders of the outbox"):
// at once as the activity StopExecution on the machine's queue, and on the worker's heartbeat. Real PostgreSQL (one disposable database
// per file), the real Temporal test server, the real StopExecution activity over real runner and agent processes; the heartbeat is
// the worker's own stop-order service over the real SQL of the server's heartbeat answer and confirmation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { createMachineOrders } from "../control/machine-orders.ts";
import { machineQueue } from "../contracts/machine-queue.ts";
import { createStopRunEffect, temporalStop } from "../control/stop-run-effect.ts";
import { CONTRACT_VERSION } from "../contracts/machine-activities.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { systemProcessControl, type ProcessControl } from "../runner/identity.ts";
import { asTemporalFailure, createMachineActivities } from "../worker/activities/index.ts";
import type { StopResultView } from "../worker/client.ts";
import type { Machine } from "../worker/machine.ts";
import { createStopOrderService } from "../worker/stop-orders.ts";
import { stopRun, type StopRunPorts } from "../worker/stop-run.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { eventuallyDead, isAlive, untilFile } from "./runner-wait.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { controlBundle, stubSettings } from "./temporal/task-stub.ts";
import { briefOf, makeWorld, REPO_URL, type World } from "./worker-helpers.ts";

const V = CONTRACT_VERSION;
const bench = databaseBench(import.meta.url);
const MACHINE = "m1";

const countingControl = (): ProcessControl & { readonly kills: number[] } => {
	const kills: number[] = [];
	return { kills, killTree: async (pid) => { kills.push(pid); await systemProcessControl.killTree(pid); } };
};
const portsOf = (machine: Machine): StopRunPorts => ({
	recovery: machine.recovery,
	providerOf: async (executionId) => (await machine.deps.ledger.get(executionId))?.provider ?? null,
	wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

describe("a stop_run order delivered through Temporal and through the heartbeat", () => {
	let tmp: TestWorkflowEnvironment;
	let admin: ReturnType<typeof connectBench>;
	let controlSql: ReturnType<typeof postgres>;
	let apiSql: ReturnType<typeof postgres>;
	let control: Repo;
	let api: Repo;
	let bundle: Awaited<ReturnType<typeof controlBundle>>;
	const workerId = randomUUID();
	const taskId = randomUUID();

	before(async () => {
		const handle = await bench;
		await migrate({ url: handle.migratorUrl });
		admin = connectBench(handle.migratorUrl);
		controlSql = postgres(handle.controlUrl, { max: 2 });
		apiSql = postgres(handle.controlUrl, { max: 2 });
		control = createRepo(drizzle(controlSql));
		api = createRepo(drizzle(apiSql));
		const settings: Record<string, unknown> = { ...stubSettings(), "stop.orderSeconds": 600, "act.StopExecution.S": 3600, "act.StopExecution.Q": 3600, "act.StopExecution.C": 7200 };
		for (const [key, value] of Object.entries(settings)) await admin`INSERT INTO settings(key,value) VALUES (${key}, ${jsonb(value)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
		await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${workerId}, ${MACHINE}, 'online', ${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
		await admin`INSERT INTO tasks (id, depth, status, workflow_run_id) VALUES (${taskId}, 0, 'RUNNING', ${randomUUID()})`;
		tmp = await startTimeSkipping();
		bundle = await controlBundle();
	});
	after(async () => {
		await controlSql?.end();
		await apiSql?.end();
		await admin?.end();
		await tmp?.teardown();
	});

	/** A run with a real process tree on the machine of the world, its server rows, and the order. */
	const seedRun = async (_t: TestContext, world: World, machine: Machine) => {
		const executionId = randomUUID();
		const runId = randomUUID();
		const orderId = randomUUID();
		const agentFile = join(world.root.path, `${executionId}-agent.pid`);
		const childFile = join(world.root.path, `${executionId}-child.pid`);
		const acts = createMachineActivities(machine.deps);
		world.api.briefs.set(executionId, briefOf(executionId));
		world.script(executionId, [{ pid: agentFile }, { child: childFile }, { hang: true }]);
		const prepared = (await acts.PrepareWorkspace({ contractVersion: V, executionId, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
		await acts.StartAgentExecution({ contractVersion: V, executionId, worktreePath: prepared.worktreePath, role: "implement", agentId: "agent-1" });
		const agentPid = Number(await untilFile(agentFile, (text) => text !== ""));
		const childPid = Number(await untilFile(childFile, (text) => text !== ""));
		assert.ok(isAlive(agentPid) && isAlive(childPid));
		await admin`INSERT INTO task_runs (id, task_id, attempt_number, role, worker_id, execution_id, status) VALUES (${runId}, ${taskId}, ${Math.floor(Math.random() * 1e9)}, 'implementer', ${workerId}, ${executionId}, 'running')`;
		await admin`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload) VALUES (${orderId}, 'stop_run', ${taskId}, 'pending', 0, ${jsonb({ run_id: runId, execution_id: executionId })}::text::jsonb)`;
		return { executionId, runId, orderId, agentPid, childPid };
	};
	const auditRows = async (orderId: string): Promise<number> => (await admin`SELECT count(*)::int AS n FROM audit_log WHERE action = 'worker.stop_run' AND target_id = ${orderId}`)[0]!.n as number;
	const rowOf = (orderId: string) => ({ id: orderId, createdAt: new Date() });

	/** The worker's side of Temporal for one machine: the real activities on the queue `machine-<id>`, and the control queue for the workflow. */
	const withTemporal = async <T>(machine: Machine, body: () => Promise<T>): Promise<T> => {
		const acts = createMachineActivities(machine.deps);
		const machineWorker = await Worker.create({
			connection: tmp.nativeConnection, taskQueue: machineQueue(workerId),
			activities: { StopExecution: async (input: unknown) => { try { return await acts.StopExecution(input); } catch (error) { throw asTemporalFailure(error); } } },
		});
		const controlWorker = await Worker.create({ connection: tmp.nativeConnection, taskQueue: "control", workflowBundle: bundle, activities: {}, enableNonLocalActivities: false });
		return controlWorker.runUntil(machineWorker.runUntil(body()));
	};

	/** The server's heartbeat answer and the worker's result, over the real SQL: what the API's heartbeat handler does for stop orders. */
	const heartbeatApi = (confirms: { count: number }) => ({
		heartbeat: async (_worker: string, _runs: readonly string[], results: readonly StopResultView[] = []) => {
			for (const result of results) {
				if (!result.confirmed) continue;
				const order = await api.workers.stopOrder(workerId, result.orderId);
				if (order && await api.workers.confirmStop(order, { path: "heartbeat", workerId, actor: { id: randomUUID(), actorId: null, requestId: null, principal: null } })) confirms.count += 1;
			}
			return { serverTime: new Date(), tokenExpiresAt: null, stopOrders: await api.workers.stopOrders(workerId) };
		},
	});

	it("the Temporal way stops the real process tree at once, with no heartbeat, and records the one confirmation", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const kills = countingControl();
		const machine = world.machine({ control: kills });
		const run = await seedRun(t, world, machine);
		const bypasses: string[] = [];
		const effect = createStopRunEffect({
			settings: control.settings, confirmed: (id) => control.workers.confirmedStop(id), bypass: async (id) => { bypasses.push(id); return true; },
			...temporalStop(control, createMachineOrders(tmp.client, control.settings)), pollMs: 20,
		});
		const started = Date.now();
		await withTemporal(machine, () => effect({ run_id: run.runId, execution_id: run.executionId }, rowOf(run.orderId)));
		assert.ok(Date.now() - started < 60_000, "far inside stop.orderSeconds (600): the heartbeat was never needed");
		assert.deepEqual(bypasses, [], "no bypass: the confirmation came through Temporal");
		assert.ok(await eventuallyDead(run.agentPid) && await eventuallyDead(run.childPid), "the agent and its grandchild are gone");
		assert.equal(await auditRows(run.orderId), 1);
		const details = (await admin`SELECT details FROM audit_log WHERE action = 'worker.stop_run' AND target_id = ${run.orderId}`)[0]!.details as { path: string };
		assert.equal(details.path, "temporal");
	});

	it("with Temporal down, the heartbeat way still stops it and the effect closes on its confirmation", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const machine = world.machine({ control: countingControl() });
		const run = await seedRun(t, world, machine);
		const errors: unknown[] = [];
		const down = { stopExecution: async () => { throw new Error("Temporal is not reachable"); }, cleanupWorkspace: async () => { throw new Error("Temporal is not reachable"); }, sweepExecutionFolders: async () => { throw new Error("Temporal is not reachable"); } };
		const effect = createStopRunEffect({
			settings: control.settings, confirmed: (id) => control.workers.confirmedStop(id), bypass: async () => { throw new Error("must not be bypassed: the worker answers"); },
			...temporalStop(control, down), onDispatchError: (error) => void errors.push(error), pollMs: 20,
		});
		const confirms = { count: 0 };
		const service = createStopOrderService({ api: heartbeatApi(confirms) as never, ports: portsOf(machine), aliveRuns: async () => [], onServerTime: () => undefined, log: () => undefined });
		const running = effect({ run_id: run.runId, execution_id: run.executionId }, rowOf(run.orderId));
		await service.serve(workerId); // the answer lists the order and the worker carries it out
		await service.serve(workerId); // its confirmed result rides on the next heartbeat
		await running;
		assert.equal(errors.length, 1, "the failed Temporal way was reported, not thrown");
		assert.ok(await eventuallyDead(run.agentPid) && await eventuallyDead(run.childPid));
		assert.equal(confirms.count, 1);
		assert.equal(await auditRows(run.orderId), 1);
	});

	it("an order delivered by both ways is one kill and one confirmation", { timeout: 120_000 }, async (t) => {
		// The baseline: how many kills of the worker one order costs when only one way delivers it. Not always one: stop-run.ts writes the stop
		// request first, and the runner's own poll (runner/run.ts, stopPollMs) may end the agent before the worker's kill, which then finds the
		// unit gone. So the law is an upper bound: delivered by both ways, never more worker kills than one way costs.
		const baselineWorld = await makeWorld(t);
		const baselineKills = countingControl();
		const baselineMachine = baselineWorld.machine({ control: baselineKills });
		const baselineRun = await seedRun(t, baselineWorld, baselineMachine);
		await stopRun(portsOf(baselineMachine), baselineRun.executionId);
		const oneWayKills = Math.max(1, baselineKills.kills.length);

		const world = await makeWorld(t);
		const kills = countingControl();
		const machine = world.machine({ control: kills });
		const run = await seedRun(t, world, machine);
		const confirms = { count: 0 };
		const service = createStopOrderService({ api: heartbeatApi(confirms) as never, ports: portsOf(machine), aliveRuns: async () => [], onServerTime: () => undefined, log: () => undefined });
		const effect = createStopRunEffect({
			settings: control.settings, confirmed: (id) => control.workers.confirmedStop(id), bypass: async () => { throw new Error("must not be bypassed"); },
			...temporalStop(control, createMachineOrders(tmp.client, control.settings)), pollMs: 20,
		});
		await withTemporal(machine, async () => {
			// The same moment: the activity of Temporal and the heartbeat's order both reach the worker.
			await Promise.all([effect({ run_id: run.runId, execution_id: run.executionId }, rowOf(run.orderId)), service.serve(workerId)]);
			await service.serve(workerId);
		});
		assert.ok(await eventuallyDead(run.agentPid) && await eventuallyDead(run.childPid));
		assert.ok(kills.kills.length <= oneWayKills, `one kill at most, however many ways delivered the order (got ${kills.kills.length}, one way costs up to ${oneWayKills})`);
		assert.equal(await auditRows(run.orderId), 1, "one confirmation");
		const killsBeforeRepeat = kills.kills.length;

		// A repeat by either way is a no-op: nothing more is killed, nothing more is written.
		await withTemporal(machine, async () => { await effect({ run_id: run.runId, execution_id: run.executionId }, rowOf(run.orderId)); });
		await service.serve(workerId);
		assert.equal(kills.kills.length, killsBeforeRepeat, "a repeat kills nothing more");
		assert.equal(await auditRows(run.orderId), 1);
	});

	it("two confirmations at the same moment leave one audit row", { timeout: 60_000 }, async () => {
		const orderId = randomUUID();
		const order = { orderId, runId: randomUUID(), executionId: randomUUID() };
		const actor = () => ({ id: randomUUID(), actorId: null, requestId: null, principal: null });
		const results = await Promise.all([
			control.workers.confirmStop(order, { path: "temporal", workerId: null, actor: actor() }),
			api.workers.confirmStop(order, { path: "heartbeat", workerId, actor: actor() }),
			control.workers.confirmStop(order, { path: "temporal", workerId: null, actor: actor() }),
			api.workers.confirmStop(order, { path: "heartbeat", workerId, actor: actor() }),
		]);
		assert.equal(results.filter(Boolean).length, 1);
		assert.equal(await auditRows(orderId), 1);
	});
});
