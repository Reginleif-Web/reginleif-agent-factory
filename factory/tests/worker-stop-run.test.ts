// The executor's side of `stop_run` (database.md "Where a right can live", personnel.md "Critical events"): the run's process
// tree is killed by its identity and the end is verified; a repeated order is a no-op; a recycled pid is never killed; a kill that
// did not take is never confirmed; pending orders are carried out before anything is served, and the results ride on the next
// heartbeat. Real processes: the runner, the stand-in agent and its grandchild; no provider program and no server.
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { CONTRACT_VERSION } from "../contracts/machine-activities.ts";
import { writeFileAtomic } from "../deploy/owned-write.ts";
import { identityOf, systemProcessControl, systemProcessTable, type ProcessControl, type ProcessTable } from "../runner/identity.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import type { StopOrderView, StopResultView } from "../worker/client.ts";
import { runExecutor, type LogFields } from "../worker/executor.ts";
import type { Machine } from "../worker/machine.ts";
import { createStopOrderService } from "../worker/stop-orders.ts";
import { carryOutStopOrder, stopRun, type StopRunPorts } from "../worker/stop-run.ts";
import { briefOf, makeWorld, REPO_URL, type World } from "./worker-helpers.ts";
import { FAKE_AGENT } from "./runner-harness.ts";
import { eventuallyDead, isAlive, untilFile } from "./runner-wait.ts";

const V = CONTRACT_VERSION;
const realWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A control that counts the kills it is asked for and does them (or, with `works: false`, only counts). */
const countingControl = (works = true): ProcessControl & { readonly kills: number[] } => {
	const kills: number[] = [];
	return { kills, killTree: async (pid) => { kills.push(pid); if (works) await systemProcessControl.killTree(pid); } };
};

const portsOf = (machine: Machine, wait: StopRunPorts["wait"] = realWait): StopRunPorts => ({
	recovery: machine.recovery,
	providerOf: async (executionId) => (await machine.deps.ledger.get(executionId))?.provider ?? null,
	wait,
});

const startAgent = async (world: World, machine: Machine, executionId: string, steps: unknown[]): Promise<void> => {
	const acts = createMachineActivities(machine.deps);
	world.api.briefs.set(executionId, briefOf(executionId));
	world.script(executionId, steps);
	const prepared = (await acts.PrepareWorkspace({ contractVersion: V, executionId, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
	await acts.StartAgentExecution({ contractVersion: V, executionId, worktreePath: prepared.worktreePath, role: "implement", agentId: "agent-1" });
	await untilFile(machine.deps.open(executionId).folder.unitPath, (text) => text.endsWith("}"));
};

/** A process that is not part of any run: the stand-in agent that hangs until killed. Ended by its pid when the test ends. */
const stranger = (t: TestContext): ChildProcess => {
	const child = spawn(process.execPath, [FAKE_AGENT, '[{"hang":true}]'], { stdio: "ignore", windowsHide: true });
	t.after(() => { if (child.pid !== undefined && isAlive(child.pid)) child.kill(); });
	return child;
};

describe("stop_run on the machine", () => {
	test("kills the whole process tree of a real run by identity, confirms, and a repeated order is a no-op", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const control = countingControl();
		const machine = world.machine({ control });
		const id = "exec-stop-tree";
		const agentFile = join(world.root.path, "agent.pid");
		const childFile = join(world.root.path, "child.pid");
		await startAgent(world, machine, id, [{ pid: agentFile }, { child: childFile }, { hang: true }]);
		const agentPid = Number(await untilFile(agentFile, (text) => text !== ""));
		const childPid = Number(await untilFile(childFile, (text) => text !== ""));
		assert.ok(isAlive(agentPid) && isAlive(childPid));

		const first = await stopRun(portsOf(machine), id);
		assert.equal(first.confirmed, true, first.reason);
		assert.equal(first.killed, true);
		assert.ok(await eventuallyDead(agentPid), "the agent is gone");
		assert.ok(await eventuallyDead(childPid), "its grandchild is gone with it");
		assert.equal((await machine.deps.open(id).folder.readExit()).kind, "ok", "the runner wrote the end of the run");
		// How many kills the order needed is not promised: it writes the stop request first, and the runner's own poll may end the agent
		// before the worker's kill looks the unit up (a slow process table under load), which then finds the unit gone. That case is
		// pinned below; the kill by identity of a tree no runner ends is pinned in the test after it. Here the law is the end of the tree.
		const killsAfterFirst = control.kills.length;

		const again = await stopRun(portsOf(machine), id);
		assert.equal(again.confirmed, true, "the repeated order is answered the same way");
		assert.equal(again.killed, false);
		assert.equal(control.kills.length, killsAfterFirst, "and kills nothing");
	});

	// Under heavy load a process-table lookup (powershell on Windows) takes seconds, and the runner, which polls the stop request the
	// order writes first, ends its agent within that time. The order still ended a live run, so `killed` is judged at the order.
	test("an order that finds a live run reports killed even when the runner honours the stop request before the kill", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const control = countingControl();
		const machine = world.machine({ control });
		const id = "exec-stop-slow-table";
		const agentFile = join(world.root.path, "agent.pid");
		await startAgent(world, machine, id, [{ pid: agentFile }, { hang: true }]);
		const agentPid = Number(await untilFile(agentFile, (text) => text !== ""));
		const folder = machine.deps.open(id).folder;
		const slowTable: ProcessTable = {
			creationTime: async (pid) => {
				// A lookup that starts once the stop request is on file returns only after the runner has ended its agent.
				if ((await folder.readStopRequest()).kind === "ok") await eventuallyDead(agentPid);
				return systemProcessTable.creationTime(pid);
			},
		};
		const outcome = await stopRun({ ...portsOf(machine), recovery: { ...machine.recovery, table: slowTable } }, id);
		assert.equal(outcome.confirmed, true, outcome.reason);
		assert.equal(outcome.killed, true);
		assert.deepEqual(control.kills, [], "the runner ended the agent first, so the kill found the unit gone and killed nothing");
	});

	// The runner polls the stop request, so a run it hosts may or may not need the kill. A tree no runner watches (a stand-in agent with a
	// grandchild, its identity recorded in the folder) is ended by the kill alone, whatever the load.
	test("kills the whole process tree of a unit no runner ends, by its identity", { timeout: 60_000 }, async (t) => {
		const world = await makeWorld(t);
		const control = countingControl();
		const machine = world.machine({ control });
		const id = "exec-stop-tree-kill";
		const childFile = join(world.root.path, "child.pid");
		const agent = spawn(process.execPath, [FAKE_AGENT, JSON.stringify([{ child: childFile }, { hang: true }])], { stdio: "ignore", windowsHide: true });
		t.after(() => { if (agent.pid !== undefined && isAlive(agent.pid)) agent.kill(); });
		const agentPid = agent.pid!;
		const childPid = Number(await untilFile(childFile, (text) => text !== ""));
		const leader = await identityOf(systemProcessTable, agentPid);
		assert.ok(leader !== null && isAlive(childPid));
		const folder = machine.deps.open(id).folder;
		await folder.ensureDir();
		await writeFileAtomic(folder.markerPath, JSON.stringify({ executionId: id, pid: agentPid, createdAt: leader.createdAt, startedAt: leader.createdAt }));
		await writeFileAtomic(folder.unitPath, JSON.stringify({ executionId: id, kind: "job", leader, preparedAt: leader.createdAt }));

		const outcome = await stopRun(portsOf(machine), id);
		assert.equal(outcome.confirmed, true, outcome.reason);
		assert.equal(outcome.killed, true);
		assert.deepEqual(control.kills, [agentPid], "the unit leader was killed by its identity");
		assert.ok(await eventuallyDead(agentPid), "the agent is gone");
		assert.ok(await eventuallyDead(childPid), "its grandchild is gone with it");
	});

	// `unitIsLive` answers false on any doubt, and under load a process-table read is cut off as unreadable (identity.ts,
	// TABLE_READ_TIMEOUT_MS). A live unit whose first reads are unreadable is still a live unit: the order that ends it reports the kill.
	test("an order whose first look at a live unit is unreadable still reports killed, when the runner ends the agent before the kill", { timeout: 60_000 }, async (t) => {
		const world = await makeWorld(t);
		const control = countingControl(false);
		const machine = world.machine({ control });
		const id = "exec-stop-unreadable-first";
		const folder = machine.deps.open(id).folder;
		await folder.ensureDir();
		const leader = { pid: 4343, createdAt: "t1" };
		await writeFileAtomic(folder.markerPath, JSON.stringify({ executionId: id, ...leader, startedAt: "t1" }));
		await writeFileAtomic(folder.unitPath, JSON.stringify({ executionId: id, kind: "job", leader, preparedAt: "t1" }));
		let unreadableReads = 0;
		const table: ProcessTable = {
			creationTime: async () => {
				// Once the stop request is on file the runner has ended the agent; before it the first reads time out, then the unit is alive.
				if ((await folder.readStopRequest()).kind === "ok") return { kind: "gone" };
				if (unreadableReads < 3) { unreadableReads++; return { kind: "unreadable", error: "timed out" }; }
				return { kind: "ok", createdAt: "t1" };
			},
		};
		const waits: number[] = [];
		const ports: StopRunPorts = { ...portsOf(machine, async (ms) => void waits.push(ms)), recovery: { ...machine.recovery, table } };

		const outcome = await stopRun(ports, id);
		assert.equal(outcome.confirmed, true, outcome.reason);
		assert.equal(outcome.killed, true, "the unit was alive when the order came");
		assert.deepEqual(control.kills, [], "the runner had ended it, so nothing was killed");
		assert.equal(waits.length, 3, "the unreadable reads were asked again through the injected wait, not a real one");
	});

	test("a pid that now belongs to another process is never killed", { timeout: 60_000 }, async (t) => {
		const world = await makeWorld(t);
		const control = countingControl();
		const machine = world.machine({ control });
		const other = stranger(t);
		const otherPid = other.pid!;
		const id = "exec-stop-recycled";
		const folder = machine.deps.open(id).folder;
		await folder.ensureDir();
		// The folder says: a runner and a unit leader with this pid and a creation time that is not the process's own (the pid was reused).
		await writeFileAtomic(folder.markerPath, JSON.stringify({ executionId: id, pid: otherPid, createdAt: "1999-01-01T00:00:00.000Z", startedAt: "1999-01-01T00:00:00.000Z" }));
		await writeFileAtomic(folder.unitPath, JSON.stringify({ executionId: id, kind: "job", leader: { pid: otherPid, createdAt: "1999-01-01T00:00:00.000Z" }, preparedAt: "1999-01-01T00:00:00.000Z" }));

		const outcome = await stopRun(portsOf(machine), id);
		assert.equal(outcome.confirmed, true, outcome.reason);
		assert.equal(outcome.killed, false);
		assert.deepEqual(control.kills, [], "nothing was asked to be killed");
		assert.equal(isAlive(otherPid), true, "the stranger that holds the reused pid is untouched");
	});

	test("a kill that did not take is never confirmed", { timeout: 60_000 }, async (t) => {
		const world = await makeWorld(t);
		const control = countingControl(false);
		// A process table in which the leader is alive by identity however often it is asked: the kill never takes.
		const table: ProcessTable = { creationTime: async () => ({ kind: "ok", createdAt: "t1" }) };
		const machine = world.machine({ control, table });
		const id = "exec-stop-survives";
		const folder = machine.deps.open(id).folder;
		await folder.ensureDir();
		const leader = { pid: 4242, createdAt: "t1" };
		await writeFileAtomic(folder.markerPath, JSON.stringify({ executionId: id, ...leader, startedAt: "t1" }));
		await writeFileAtomic(folder.unitPath, JSON.stringify({ executionId: id, kind: "job", leader, preparedAt: "t1" }));

		const outcome = await stopRun(portsOf(machine, async () => undefined), id);
		assert.equal(outcome.confirmed, false, "the leader is still alive by identity after the kill");
		assert.match(outcome.reason, /still alive/);
		assert.deepEqual(control.kills, [4242], "the kill was tried by identity");
	});
	test("an order for an execution this machine never saw is confirmed (nothing to stop) and no run may start from it afterwards", { timeout: 60_000 }, async (t) => {
		const world = await makeWorld(t);
		const machine = world.machine({ control: countingControl() });
		const outcome = await stopRun(portsOf(machine), "exec-never-here");
		assert.equal(outcome.confirmed, true);
		assert.equal(outcome.killed, false);
		assert.equal((await machine.deps.open("exec-never-here").folder.readStopRequest()).kind, "ok", "the stop request is on file for a runner that would start late");
	});

	test("a failure of the look is not confirmed and never throws", { timeout: 60_000 }, async (t) => {
		const world = await makeWorld(t);
		const machine = world.machine();
		const broken: StopRunPorts = { ...portsOf(machine), providerOf: async () => { throw new Error("the ledger cannot be read"); } };
		const outcome = await carryOutStopOrder(broken, { orderId: "o", runId: "r", executionId: "exec-x" });
		assert.equal(outcome.confirmed, false);
		assert.match(outcome.reason, /ledger/);
	});
});

describe("stop orders ride on the heartbeat", () => {
	const orderOf = (executionId: string, orderId = "order-1"): StopOrderView => ({ orderId, runId: `run-${orderId}`, executionId });

	test("an order stays on the server's list until its confirmed result comes back; an unconfirmed one is carried out again and not reported", { timeout: 60_000 }, async (t) => {
		const world = await makeWorld(t);
		const machine = world.machine({ control: countingControl() });
		const reported: StopResultView[][] = [];
		let open = [orderOf("exec-a", "order-a")];
		const api = {
			...machine.api,
			heartbeat: async (_worker: string, _runs: readonly string[], results: readonly StopResultView[] = []) => {
				reported.push([...results]);
				open = open.filter((order) => !results.some((result) => result.orderId === order.orderId && result.confirmed));
				return { serverTime: new Date(), tokenExpiresAt: null, stopOrders: open };
			},
		};
		const logs: string[] = [];
		let confirmedNow = false;
		const ports: StopRunPorts = { ...portsOf(machine), providerOf: async () => { if (!confirmedNow) throw new Error("not yet"); return null; } };
		const service = createStopOrderService({ api, ports, aliveRuns: async () => [], onServerTime: () => undefined, log: (event) => void logs.push(event) });

		assert.equal(await service.serve("w"), 1);
		assert.deepEqual(open.map((order) => order.orderId), ["order-a"], "not confirmed: it is still open");
		assert.equal(await service.serve("w"), 1, "carried out again");
		confirmedNow = true;
		assert.equal(await service.serve("w"), 1);
		assert.equal(await service.serve("w"), 0, "its confirmed result went with the last heartbeat and the order is gone");
		assert.deepEqual(reported.map((results) => results.map((result) => result.orderId)), [[], [], [], ["order-a"]]);
		assert.equal(open.length, 0);
		await service.drain("w");
	});

	test("the executor carries out the pending orders before it serves anything, even when the machine is outdated", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-stop-start";
		const agentFile = join(world.root.path, "agent.pid");
		const control = countingControl();
		await startAgent(world, world.machine({ control }), id, [{ pid: agentFile }, { hang: true }]);
		const agentPid = Number(await untilFile(agentFile, (text) => text !== ""));
		assert.ok(isAlive(agentPid));

		let open = [orderOf(id, "order-start")];
		const results: StopResultView[] = [];
		const done = new AbortController();
		world.api.register = async () => ({ workerId: "worker-1", status: "outdated" as never, contractRange: { min: "3", max: "4" } }) as never;
		world.api.heartbeat = (async (_worker: string, _runs: readonly string[], sent: readonly StopResultView[] = []) => {
			results.push(...sent);
			open = open.filter((order) => !sent.some((result) => result.orderId === order.orderId && result.confirmed));
			if (results.length > 0) queueMicrotask(() => done.abort());
			return { serverTime: new Date(), tokenExpiresAt: null, stopOrders: open };
		}) as never;
		const events: [string, LogFields | undefined][] = [];
		await runExecutor(
			{ settings: world.settings, factoryRoot: world.factoryRoot, releaseDir: world.releaseDir, version: "test" },
			{ ...world.ports(), control, abort: done.signal, log: (event, fields) => void events.push([event, fields]) },
		);
		assert.ok(await eventuallyDead(agentPid), "the run was killed");
		assert.deepEqual(results, [{ orderId: "order-start", confirmed: true }]);
		const names = events.map(([event]) => event);
		assert.ok(names.indexOf("stop-order") >= 0 && names.indexOf("stop-order") < names.indexOf("serving"), `order of events: ${names.join(", ")}`);
	});
});
