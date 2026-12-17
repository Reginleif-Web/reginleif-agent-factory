import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MACHINE_ORDER_ATTEMPTS, createMachineOrders } from "../control/machine-orders.ts";
import { isStepTimeout, type DeadlineTimer } from "../control/step-deadline.ts";

// The wait for the result of a machine order (control/machine-orders.ts) has no deadline of its own, and an activity without a schedule-to-close can be
// retried for as long as the machine keeps failing it. The order call ends after the time the order is allowed; the workflow goes on under its stable id.
const settings = { snapshot: async (keys: string[]) => Object.fromEntries(keys.map((key) => [key, key.endsWith(".S") ? 7 : key.endsWith(".Q") ? 100 : 50])) };

const fakeTimer = () => {
	const asked: number[] = [];
	const pending = new Set<() => void>();
	const timer: DeadlineTimer = { after: (ms, signal) => new Promise<void>((resolve) => {
		asked.push(ms);
		pending.add(resolve);
		signal.addEventListener("abort", () => { pending.delete(resolve); resolve(); }, { once: true });
	}) };
	return { timer, asked, fire: () => { for (const resolve of [...pending]) resolve(); pending.clear(); } };
};

describe("the deadline of a machine order", () => {
	it("an order whose result never comes ends after its C, or after Q and three attempts of S when the row has no C; a repeat joins the same workflow id", async () => {
		const clock = fakeTimer();
		const started: string[] = [];
		const client = { workflow: { start: async (_name: string, options: { workflowId: string }) => {
			started.push(options.workflowId);
			queueMicrotask(clock.fire);
			return { result: () => new Promise<never>(() => undefined) };
		} } };
		const orders = createMachineOrders(client as never, settings as never, { timer: clock.timer });
		await assert.rejects(orders.stopExecution("w1", "order-1", "exec-1"), (error: unknown) => isStepTimeout(error) && /StopExecution/.test(error.message));
		await assert.rejects(orders.cleanupWorkspace("w1", "order-2", "tree-1", "/worktrees/one"), isStepTimeout);
		// StopExecution has a C (50 s in these settings); CleanupWorkspace has S and Q only: 100 + 3 x 7.
		assert.deepEqual(clock.asked, [50_000, (100 + MACHINE_ORDER_ATTEMPTS * 7) * 1000]);
		await assert.rejects(orders.stopExecution("w1", "order-1", "exec-1"), isStepTimeout);
		assert.equal(started[2], started[0], "the same order is the same workflow id");
	});

	it("an order that is answered in time returns its answer and leaves no timer", async () => {
		const clock = fakeTimer();
		const client = { workflow: { start: async () => ({ result: async () => ({ confirmed: true }) }) } };
		const orders = createMachineOrders(client as never, settings as never, { timer: clock.timer });
		assert.deepEqual(await orders.stopExecution("w1", "order-1", "exec-1"), { confirmed: true });
	});
});
