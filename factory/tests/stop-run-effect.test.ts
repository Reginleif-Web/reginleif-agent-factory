// The control component's side of a `stop_run` order (control/stop-run-effect.ts): the order closes when the worker's
// confirmation is on record; a worker that does not answer within `stop.orderSeconds` of the order is bypassed on the machine by
// the runner's stop-request file; a bypass that cannot be written leaves the order open for another try. Injected clock.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createOutboxRelay, type RelayTimers } from "../control/outbox-relay.ts";
import { createStopRunEffect, folderBypass, loadStopOrderSeconds } from "../control/stop-run-effect.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import { fakeStore, fakeTemporal } from "./outbox-relay-fakes.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const settingsOf = (values: Record<string, unknown>) => fakeStore(values).repo.settings;
const ORDER = { run_id: "run-1", execution_id: "11111111-1111-4111-8111-111111111111" };

/** A clock that only moves when the effect sleeps: no real wait anywhere. */
const clockOf = (start = 1_000_000) => {
	let now = start;
	return { now: () => now, sleep: async (ms: number) => { now += ms; }, advance: (ms: number) => { now += ms; } };
};

describe("stop_run effect of the control component", () => {
	it("returns once the worker's confirmation is on record, without a bypass", async () => {
		const clock = clockOf();
		const bypasses: string[] = [];
		let looks = 0;
		const effect = createStopRunEffect({ settings: settingsOf({ "stop.orderSeconds": 30 }), confirmed: async () => ++looks >= 3, bypass: async (id) => void bypasses.push(id), ...clock, pollMs: 1000 });
		await effect(ORDER, { id: "order-1", createdAt: new Date(clock.now()) });
		assert.equal(looks, 3);
		assert.deepEqual(bypasses, []);
	});

	it("bypasses the worker on the machine when it has not answered within stop.orderSeconds of the order", async () => {
		const clock = clockOf();
		const bypasses: string[] = [];
		const effect = createStopRunEffect({ settings: settingsOf({ "stop.orderSeconds": 10 }), confirmed: async () => false, bypass: async (id) => void bypasses.push(id), ...clock, pollMs: 1000 });
		await effect(ORDER, { id: "order-1", createdAt: new Date(clock.now()) });
		assert.deepEqual(bypasses, [ORDER.execution_id]);
		assert.equal(clock.now(), 1_000_000 + 10_000, "after exactly the limit, never before");
	});

	it("counts the wait from the order's creation: an old order is bypassed at once", async () => {
		const clock = clockOf();
		const bypasses: string[] = [];
		const effect = createStopRunEffect({ settings: settingsOf({ "stop.orderSeconds": 10 }), confirmed: async () => false, bypass: async (id) => void bypasses.push(id), ...clock });
		await effect(ORDER, { id: "order-1", createdAt: new Date(clock.now() - 60_000) });
		assert.deepEqual(bypasses, [ORDER.execution_id]);
		assert.equal(clock.now(), 1_000_000, "no wait");
	});

	it("a bypass that cannot be written is the order's failure, so the relay tries it again", async () => {
		const clock = clockOf();
		const effect = createStopRunEffect({ settings: settingsOf({ "stop.orderSeconds": 1 }), confirmed: async () => false, bypass: async () => { throw new Error("the folder is not writable"); }, ...clock });
		await assert.rejects(effect(ORDER, { id: "order-1", createdAt: new Date(clock.now() - 5000) }), /not writable/);
	});

	it("refuses an order without an execution and a missing or invalid stop.orderSeconds, never guessing", async () => {
		const clock = clockOf();
		const effect = createStopRunEffect({ settings: settingsOf({ "stop.orderSeconds": 5 }), confirmed: async () => true, bypass: async () => undefined, ...clock });
		await assert.rejects(effect({ run_id: "r" }, { id: "o", createdAt: null }), /execution id/);
		for (const value of [undefined, 0, -3, "ten"]) await assert.rejects(loadStopOrderSeconds(settingsOf(value === undefined ? {} : { "stop.orderSeconds": value })), /stop\.orderSeconds/);
		assert.equal(await loadStopOrderSeconds(settingsOf({ "stop.orderSeconds": 7 })), 7);
	});

	it("the relay hands the effect its row: the order closes done on a confirmation and on a bypass", async () => {
		const clock = clockOf();
		const store = fakeStore({ "stop.orderSeconds": 5 });
		const confirmedOrders = new Set<string>(["s-confirmed"]);
		const bypasses: string[] = [];
		const effects = {
			stopRun: createStopRunEffect({ settings: store.repo.settings, confirmed: async (orderId) => confirmedOrders.has(orderId), bypass: async (id) => void bypasses.push(id), ...clock }),
			cleanup: async () => undefined,
		};
		const timers: RelayTimers = { every: () => () => undefined, sleep: async () => undefined };
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, effects, owner: "relay-a", timers, clock: () => new Date(clock.now()) });
		store.addRow("s-confirmed", "stop_run", { taskId: "t1", payload: ORDER });
		store.addRow("s-silent", "stop_run", { taskId: "t2", payload: { ...ORDER, execution_id: "22222222-2222-4222-8222-222222222222" } });
		await relay.pressOnce();
		assert.equal(store.rows.get("s-confirmed")!.state, "done");
		assert.equal(store.rows.get("s-silent")!.state, "done");
		assert.deepEqual(bypasses, ["22222222-2222-4222-8222-222222222222"], "only the order nobody confirmed is bypassed");
	});

	it("the Temporal way: StopExecution is sent once, its confirmation is recorded and closes the order before the worker's heartbeat or any bypass", async () => {
		const clock = clockOf();
		const sent: string[] = [];
		const recorded: string[] = [];
		const bypasses: string[] = [];
		const effect = createStopRunEffect({
			settings: settingsOf({ "stop.orderSeconds": 600 }), confirmed: async (id) => recorded.includes(id), bypass: async (id) => void bypasses.push(id),
			dispatch: async (order) => { sent.push(order.orderId); return { confirmed: true }; }, confirm: async (order) => void recorded.push(order.orderId), ...clock,
		});
		await effect(ORDER, { id: "order-1", createdAt: new Date(clock.now()) });
		assert.deepEqual(sent, ["order-1"]);
		assert.deepEqual(recorded, ["order-1"]);
		assert.deepEqual(bypasses, []);
		assert.ok(clock.now() - 1_000_000 < 600_000, "closed long before stop.orderSeconds");
	});

	it("a Temporal way that fails is reported and leaves the heartbeat way; a machine with no known queue sends nothing", async () => {
		const clock = clockOf();
		const errors: unknown[] = [];
		let looks = 0;
		const failing = createStopRunEffect({
			settings: settingsOf({ "stop.orderSeconds": 600 }), confirmed: async () => ++looks >= 4, bypass: async () => { throw new Error("no bypass: the heartbeat answers"); },
			dispatch: async () => { throw new Error("Temporal is down"); }, confirm: async () => { throw new Error("never reached"); }, onDispatchError: (error) => void errors.push(error), ...clock, pollMs: 1000,
		});
		await failing(ORDER, { id: "order-1", createdAt: new Date(clock.now()) });
		assert.equal(errors.length, 1);
		assert.match((errors[0] as Error).message, /Temporal is down/);

		const unknown = createStopRunEffect({
			settings: settingsOf({ "stop.orderSeconds": 5 }), confirmed: async () => false, bypass: async () => undefined,
			dispatch: async () => undefined, confirm: async () => { throw new Error("nothing to confirm"); }, onDispatchError: (error) => void errors.push(error), ...clock,
		});
		await unknown(ORDER, { id: "order-2", createdAt: new Date(clock.now()) });
		assert.equal(errors.length, 1, "no error for a run without a machine");
	});

	it("an unconfirmed answer of the activity records nothing: the heartbeat way and the bypass decide", async () => {
		const clock = clockOf();
		const recorded: string[] = [];
		const bypasses: string[] = [];
		const effect = createStopRunEffect({
			settings: settingsOf({ "stop.orderSeconds": 10 }), confirmed: async (id) => recorded.includes(id), bypass: async (id) => void bypasses.push(id),
			dispatch: async () => ({ confirmed: false }), confirm: async (order) => void recorded.push(order.orderId), ...clock,
		});
		await effect(ORDER, { id: "order-1", createdAt: new Date(clock.now()) });
		assert.deepEqual(recorded, []);
		assert.deepEqual(bypasses, [ORDER.execution_id]);
	});

	it("the bypass of production writes the runner's stop-request file in the executions folder", async (t) => {
		const root = await makeScratch("af-stop-bypass-");
		t.after(() => disposeScratch(root));
		await folderBypass(root.path)(ORDER.execution_id);
		await folderBypass(root.path)(ORDER.execution_id); // a repeat changes nothing
		const request = await new ExecutionFolder(root.path, ORDER.execution_id).readStopRequest();
		assert.equal(request.kind, "ok");
		assert.equal(request.kind === "ok" ? request.value.reason : "", "stop_run_bypass");
	});
});
