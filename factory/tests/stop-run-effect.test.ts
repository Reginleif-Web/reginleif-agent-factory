// The control component's side of a `stop_run` order (control/stop-run-effect.ts): the order is answered only by the worker's
// confirmation row; a worker that does not answer within `stop.orderSeconds` of the order is bypassed through the runner's
// stop-request file, but only for a run on the control host's own machine; a run of another machine keeps its order open (the relay
// ends the row `sent`, never `done`) for that machine's heartbeat; a bypass that cannot be written leaves the order open for another
// try. Injected clock.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createOutboxRelay, type RelayTimers } from "../control/outbox-relay.ts";
import { createStopRunEffect, folderBypass, loadStopOrderSeconds, type StopOrderRef } from "../control/stop-run-effect.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import { fakeStore, fakeTemporal } from "./outbox-relay-fakes.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const settingsOf = (values: Record<string, unknown>) => fakeStore(values).repo.settings;
const ORDER = { run_id: "run-1", execution_id: "11111111-1111-4111-8111-111111111111" };
const REMOTE = "22222222-2222-4222-8222-222222222222";
const noConfirm = async (): Promise<void> => { throw new Error("no confirmation is expected here"); };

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
		const effect = createStopRunEffect({ settings: settingsOf({ "stop.orderSeconds": 30 }), confirmed: async () => ++looks >= 3, bypass: async (id) => { bypasses.push(id); return true; }, confirm: noConfirm, ...clock, pollMs: 1000 });
		await effect(ORDER, { id: "order-1", createdAt: new Date(clock.now()) });
		assert.equal(looks, 3);
		assert.deepEqual(bypasses, []);
	});

	it("bypasses the worker of a run on this machine when it has not answered within stop.orderSeconds of the order, and records the confirmation", async () => {
		const clock = clockOf();
		const bypasses: string[] = [];
		const confirmations: [StopOrderRef, string | undefined][] = [];
		const effect = createStopRunEffect({
			settings: settingsOf({ "stop.orderSeconds": 10 }), confirmed: async () => false, bypass: async (id) => { bypasses.push(id); return true; },
			confirm: async (order, path) => void confirmations.push([order, path]), ...clock, pollMs: 1000,
		});
		await effect(ORDER, { id: "order-1", createdAt: new Date(clock.now()) });
		assert.deepEqual(bypasses, [ORDER.execution_id]);
		assert.deepEqual(confirmations, [[{ orderId: "order-1", runId: "run-1", executionId: ORDER.execution_id }, "bypass"]]);
		assert.equal(clock.now(), 1_000_000 + 10_000, "after exactly the limit, never before");
	});

	it("counts the wait from the order's creation: an old order is bypassed at once", async () => {
		const clock = clockOf();
		const bypasses: string[] = [];
		const effect = createStopRunEffect({ settings: settingsOf({ "stop.orderSeconds": 10 }), confirmed: async () => false, bypass: async (id) => { bypasses.push(id); return true; }, confirm: async () => undefined, ...clock });
		await effect(ORDER, { id: "order-1", createdAt: new Date(clock.now() - 60_000) });
		assert.deepEqual(bypasses, [ORDER.execution_id]);
		assert.equal(clock.now(), 1_000_000, "no wait");
	});

	it("a run on another machine is not bypassed and not confirmed: the effect returns and the order stays open", async () => {
		const clock = clockOf();
		let asked = 0;
		const effect = createStopRunEffect({ settings: settingsOf({ "stop.orderSeconds": 10 }), confirmed: async () => false, bypass: async () => { asked += 1; return false; }, confirm: noConfirm, ...clock, pollMs: 1000 });
		await effect(ORDER, { id: "order-1", createdAt: new Date(clock.now() - 60_000) });
		assert.equal(asked, 1);
	});

	it("a bypass that cannot be written is the order's failure, so the relay tries it again", async () => {
		const clock = clockOf();
		const effect = createStopRunEffect({ settings: settingsOf({ "stop.orderSeconds": 1 }), confirmed: async () => false, bypass: async () => { throw new Error("the folder is not writable"); }, confirm: noConfirm, ...clock });
		await assert.rejects(effect(ORDER, { id: "order-1", createdAt: new Date(clock.now() - 5000) }), /not writable/);
	});

	it("refuses an order without an execution and a missing or invalid stop.orderSeconds, never guessing", async () => {
		const clock = clockOf();
		const effect = createStopRunEffect({ settings: settingsOf({ "stop.orderSeconds": 5 }), confirmed: async () => true, bypass: async () => true, confirm: noConfirm, ...clock });
		await assert.rejects(effect({ run_id: "r" }, { id: "o", createdAt: null }), /execution id/);
		for (const value of [undefined, 0, -3, "ten"]) await assert.rejects(loadStopOrderSeconds(settingsOf(value === undefined ? {} : { "stop.orderSeconds": value })), /stop\.orderSeconds/);
		assert.equal(await loadStopOrderSeconds(settingsOf({ "stop.orderSeconds": 7 })), 7);
	});

	it("the Temporal way: StopExecution is sent once, its confirmation is recorded and closes the order before the worker's heartbeat or any bypass", async () => {
		const clock = clockOf();
		const sent: string[] = [];
		const recorded: string[] = [];
		const bypasses: string[] = [];
		const effect = createStopRunEffect({
			settings: settingsOf({ "stop.orderSeconds": 600 }), confirmed: async (id) => recorded.includes(id), bypass: async (id) => { bypasses.push(id); return true; },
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
			dispatch: async () => { throw new Error("Temporal is down"); }, confirm: noConfirm, onDispatchError: (error) => void errors.push(error), ...clock, pollMs: 1000,
		});
		await failing(ORDER, { id: "order-1", createdAt: new Date(clock.now()) });
		assert.equal(errors.length, 1);
		assert.match((errors[0] as Error).message, /Temporal is down/);

		const unknown = createStopRunEffect({
			settings: settingsOf({ "stop.orderSeconds": 5 }), confirmed: async () => false, bypass: async () => false,
			dispatch: async () => undefined, confirm: noConfirm, onDispatchError: (error) => void errors.push(error), ...clock,
		});
		await unknown(ORDER, { id: "order-2", createdAt: new Date(clock.now()) });
		assert.equal(errors.length, 1, "no error for a run without a machine");
	});

	it("an unconfirmed answer of the activity records nothing from Temporal: the heartbeat way and the bypass decide", async () => {
		const clock = clockOf();
		const recorded: [string, string | undefined][] = [];
		const bypasses: string[] = [];
		const effect = createStopRunEffect({
			settings: settingsOf({ "stop.orderSeconds": 10 }), confirmed: async (id) => recorded.some(([order]) => order === id), bypass: async (id) => { bypasses.push(id); return true; },
			dispatch: async () => ({ confirmed: false }), confirm: async (order, path) => void recorded.push([order.orderId, path]), ...clock,
		});
		await effect(ORDER, { id: "order-1", createdAt: new Date(clock.now()) });
		assert.deepEqual(recorded, [["order-1", "bypass"]], "only the bypass wrote a confirmation");
		assert.deepEqual(bypasses, [ORDER.execution_id]);
	});

	/** A relay over the effect, as the Control Worker wires it: the confirmation row is what the sweep looks for. */
	const relayOf = (clock: ReturnType<typeof clockOf>, host: { local: Set<string> }, extra: { confirmedAlready?: string[] } = {}) => {
		const store = fakeStore({ "stop.orderSeconds": 5 });
		for (const id of extra.confirmedAlready ?? []) store.confirmedStops.add(id);
		const bypasses: string[] = [];
		const effects = {
			stopRun: createStopRunEffect({
				settings: store.repo.settings, confirmed: async (orderId) => store.confirmedStops.has(orderId),
				bypass: async (id) => { if (!host.local.has(id)) return false; bypasses.push(id); return true; },
				confirm: async (order) => void store.confirmedStops.add(order.orderId), ...clock,
			}),
			cleanup: async () => undefined,
		};
		const timers: RelayTimers = { every: () => () => undefined, sleep: async () => undefined };
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, effects, owner: "relay-a", timers, clock: () => new Date(clock.now()) });
		return { store, relay, bypasses };
	};

	it("the relay closes a confirmed order and a locally bypassed one `done`, and leaves the order of a remote run `sent`", async () => {
		const clock = clockOf();
		const { store, relay, bypasses } = relayOf(clock, { local: new Set([ORDER.execution_id]) }, { confirmedAlready: ["s-confirmed"] });
		store.addRow("s-confirmed", "stop_run", { taskId: "t1", payload: ORDER });
		store.addRow("s-local", "stop_run", { taskId: "t2", payload: ORDER });
		store.addRow("s-remote", "stop_run", { taskId: "t3", payload: { ...ORDER, execution_id: REMOTE } });
		const round = await relay.pressOnce();
		assert.deepEqual(round.rows.map((row) => row.outcome), ["sent", "sent", "sent"], "a handler returning is never `done` for a remote-confirmed kind");
		assert.equal(store.rows.get("s-confirmed")!.state, "done");
		assert.equal(store.rows.get("s-local")!.state, "done", "the local bypass recorded its confirmation row");
		assert.equal(store.rows.get("s-remote")!.state, "sent", "the machine that holds the run has not answered");
		assert.deepEqual(bypasses, [ORDER.execution_id], "only the local run is bypassed");
	});

	it("an offline machine's order stays open through the retries, and closes when its confirmation finally arrives", async () => {
		const clock = clockOf();
		const { store, relay, bypasses } = relayOf(clock, { local: new Set() });
		store.addRow("s-remote", "stop_run", { taskId: "t1", payload: { ...ORDER, execution_id: REMOTE } });
		await relay.pressOnce();
		for (let look = 0; look < 3; look += 1) { store.advance(3_600_000); await relay.pressOnce(); }
		const row = store.rows.get("s-remote")!;
		assert.equal(row.state, "sent", "still open after several looks");
		assert.deepEqual(bypasses, []);
		assert.ok(row.attempts > 1, "each unconfirmed look is counted, so the retry limit and its notice still apply");
		store.confirmedStops.add("s-remote"); // the machine is back: its heartbeat confirms the order
		store.advance(3_600_000);
		await relay.pressOnce();
		assert.equal(store.rows.get("s-remote")!.state, "done");
	});
});

describe("the bypass of production", () => {
	it("writes the runner's stop-request file in the executions folder for a run of this machine", async (t) => {
		const root = await makeScratch("af-stop-bypass-");
		t.after(() => disposeScratch(root));
		const bypass = folderBypass(root.path, { machineId: "m-host", machineOf: async () => "m-host" });
		assert.equal(await bypass(ORDER.execution_id), true);
		assert.equal(await bypass(ORDER.execution_id), true); // a repeat changes nothing
		const request = await new ExecutionFolder(root.path, ORDER.execution_id).readStopRequest();
		assert.equal(request.kind, "ok");
		assert.equal(request.kind === "ok" ? request.value.reason : "", "stop_run_bypass");
	});

	it("refuses a run of another machine, a run with no machine on record and a host that does not know itself: nothing is written", async (t) => {
		const root = await makeScratch("af-stop-bypass-remote-");
		t.after(() => disposeScratch(root));
		const cases: [string, Parameters<typeof folderBypass>[1]][] = [
			["another machine", { machineId: "m-host", machineOf: async () => "m-other" }],
			["no machine on record", { machineId: "m-host", machineOf: async () => undefined }],
			["the host does not know itself", { machineId: undefined, machineOf: async () => "m-host" }],
		];
		for (const [name, host] of cases) {
			assert.equal(await folderBypass(root.path, host)(ORDER.execution_id), false, name);
			assert.notEqual((await new ExecutionFolder(root.path, ORDER.execution_id).readStopRequest()).kind, "ok", `${name}: no stop request was written`);
		}
	});
});
