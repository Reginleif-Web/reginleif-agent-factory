// One name for the queue of a machine. The workflow routes a run's activities to `machine-<worker row id>` (the routing chooses a
// `workers` row), the relay's stop and cleanup orders go to the queue of the run's or the worktree's worker row, and the machine's executor
// serves the queue of the worker row the server registered it as (tests/worker-executor.test.ts pins that side against the API's
// answer). Before they were one rule, the executor listened on `machine-<machine_id>` (the machine's own text name) while the workflow sent
// to `machine-<uuid>`: no machine activity ever reached a real machine. No database, no Temporal: the queue name is computed, not stored.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { allTimeoutKeys, createActivityCatalog } from "../control/activity-catalog.ts";
import { createCleanupEffect } from "../control/cleanup-effect.ts";
import { createMachineOrders } from "../control/machine-orders.ts";
import { temporalStop } from "../control/stop-run-effect.ts";
import { machineGpuQueue, machineQueue } from "../contracts/machine-queue.ts";
import type { MachineOrderInput } from "../workflows/machine-order.ts";

const FACTORY = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER = "5b1e0000-0000-4000-8000-0000000000aa";

/** A Temporal client that records the one order each stop or cleanup starts and answers it as the machine would. */
const fakeOrders = () => {
	const orders: MachineOrderInput[] = [];
	const client = { workflow: { start: async (_name: string, options: { args: [MachineOrderInput] }) => { orders.push(options.args[0]); return { result: async () => ({ confirmed: true, status: "removed" }) }; } } };
	const settings = { snapshot: async (keys: string[]) => Object.fromEntries(keys.map((key) => [key, 1])) };
	return { orders, machineOrders: createMachineOrders(client as never, settings as never) };
};

describe("one queue name per machine, used by the workflow, the relay's orders and the machine", () => {
	const catalog = createActivityCatalog(Object.fromEntries(allTimeoutKeys().map((key) => [key, 1])));

	it("the workflow's queue for a machine activity is the machine queue of the worker row, the GPU one its own", () => {
		assert.equal(catalog.queue("StartAgentExecution", WORKER), machineQueue(WORKER));
		assert.equal(catalog.queue("PrepareWorkspace", WORKER), machineQueue(WORKER));
		assert.equal(catalog.queue("RunGpuJob", WORKER), machineGpuQueue(WORKER));
		assert.notEqual(machineQueue(WORKER), machineGpuQueue(WORKER));
		assert.equal(catalog.queue("SelectAgent", WORKER), undefined, "a server step has no queue");
	});

	it("a stop order of a run goes to the queue the workflow used for that run's machine", async () => {
		const { orders, machineOrders } = fakeOrders();
		const dispatch = temporalStop({ workers: { workerOfExecution: async () => WORKER } } as never, machineOrders).dispatch!;
		await dispatch({ orderId: "order-1", runId: "run-1", executionId: "execution-1" } as never);
		assert.deepEqual(orders.map((order) => [order.activity, order.queue]), [["StopExecution", catalog.queue("StopExecution", WORKER)]]);
		assert.equal(orders[0]!.queue, machineQueue(WORKER));
	});

	it("a cleanup order of a worktree goes to the queue the workflow used for that worktree's machine", async () => {
		const { orders, machineOrders } = fakeOrders();
		const marked: string[] = [];
		const effect = createCleanupEffect({
			tasks: { cleanupWorktrees: async () => [{ id: "tree-1", worktreePath: "/worktrees/one", workerId: WORKER }], markWorktree: async (id: string) => { marked.push(id); } },
			orders: machineOrders,
		});
		await effect({ task_id: "task-1" }, { id: "order-2" } as never);
		assert.deepEqual(orders.map((order) => [order.activity, order.queue]), [["CleanupWorkspace", catalog.queue("CleanupWorkspace", WORKER)]]);
		assert.deepEqual(marked, ["tree-1"]);
	});

	it("no production file builds a machine queue name of its own", () => {
		const walk = (directory: string, found: string[] = []): string[] => {
			for (const name of readdirSync(directory)) {
				if (name === "node_modules" || name === "tests" || name === ".tmp" || name === "meta") continue;
				const path = join(directory, name);
				if (statSync(path).isDirectory()) walk(path, found);
				else if (path.endsWith(".ts")) found.push(path);
			}
			return found;
		};
		const own = relative(FACTORY, join(FACTORY, "contracts", "machine-queue.ts")).replaceAll("\\", "/");
		const offenders = walk(FACTORY).filter((file) => relative(FACTORY, file).replaceAll("\\", "/") !== own)
			.filter((file) => /["'`]machine-\$\{/.test(readFileSync(file, "utf8"))).map((file) => relative(FACTORY, file).replaceAll("\\", "/"));
		assert.deepEqual(offenders, [], "a queue name is built only by contracts/machine-queue.ts");
	});
});
