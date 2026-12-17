// The rule of temporal.md "Retry limit": a delivery whose outcome is unknown (deadline, transport failure, unreachable receiver) is released with a
// capped backoff and never counted toward relay.maxAttempts; only a definite answer of the receiver counts. Time is injected: no real waits.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { R_C_ATTEMPTS } from "../control/activity-catalog.ts";
import { MACHINE_ORDER_ATTEMPTS } from "../control/machine-orders.ts";
import { DEFAULT_RETRY_MAX_SECONDS, DEFAULT_RETRY_SECONDS, createOutboxRelay, retryDelaySeconds, type RelayTimers } from "../control/outbox-relay.ts";
import { StepTimeoutError } from "../control/step-deadline.ts";
import { isTransientFailure } from "../control/transient-failure.ts";
import { ATTEMPTS } from "../measure/rules.ts";
import { fakeStore, fakeTemporal } from "./outbox-relay-fakes.ts";

const timers: RelayTimers = { every: () => () => undefined, sleep: async () => undefined };
const named = (name: string, fields: Record<string, unknown> = {}): Error => Object.assign(new Error(name), { name }, fields);

describe("what counts as transient", () => {
	it("deadline, no-answer gRPC codes, socket and database connection errors, a Temporal timeout (also wrapped) are transient", () => {
		for (const error of [
			new StepTimeoutError("outbox relay sendDecision", 60),
			named("ServiceError", { code: 14 }), named("ServiceError", { code: 4 }),
			named("Error", { code: "ECONNREFUSED" }), named("Error", { code: "CONNECTION_CLOSED" }), named("Error", { code: "08006" }),
			Object.assign(new Error("drizzle"), { cause: named("Error", { code: "57P01" }) }),
			named("WorkflowFailedError", { cause: named("ActivityFailure", { cause: named("TimeoutFailure") }) }),
		]) assert.equal(isTransientFailure(error), true, String(error.message));
	});

	it("a definite answer is not: a refused Update, a missing workflow, a not-found gRPC code, a plain error, a constraint violation", () => {
		for (const error of [
			named("WorkflowUpdateFailedError", { cause: named("ApplicationFailure") }), named("WorkflowNotFoundError"), named("ServiceError", { code: 5 }),
			new Error("no stopRun handler configured"), named("Error", { code: "23505" }), null, undefined,
		]) assert.equal(isTransientFailure(error), false, String((error as Error | null)?.message));
	});
});

describe("transient failures of the relay are never counted", () => {
	const setup = (settings: Record<string, unknown> = {}) => {
		const store = fakeStore(settings);
		const temporal = fakeTemporal();
		const relay = createOutboxRelay({ repo: store.repo, workflows: temporal.client, owner: "relay-a", timers });
		return { store, temporal, relay };
	};

	it("a decision survives an outage longer than maxAttempts rounds, with the backoff growing to its cap, and is delivered when Temporal is back", async () => {
		const { store, temporal, relay } = setup({ "relay.maxAttempts": 3 });
		store.addTask("t1", "RUNNING");
		store.addDecision("d1", "t1", "approve", "recorded");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		const defaults = { retrySeconds: DEFAULT_RETRY_SECONDS, retryMaxSeconds: DEFAULT_RETRY_MAX_SECONDS };
		for (let round = 1; round <= 10; round += 1) {
			temporal.failures.push(named("ServiceError", { code: 14 }));
			assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["released"], `round ${round}`);
			const row = store.rows.get("r1")!;
			assert.equal(row.state, "pending");
			assert.equal(row.attempts, 0, "the claim is given back");
			const delay = retryDelaySeconds(round, defaults);
			store.advance(delay * 1000 - 1000);
			assert.equal((await relay.pressOnce()).claimed, 0, `round ${round}: not due one second early`);
			store.advance(1000);
		}
		assert.equal(store.notifications.length, 0, "no owner notice for transport trouble");
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["sent"]);
		assert.equal(temporal.updates.size, 1);
	});

	it("a definite failure still counts and ends the row at maxAttempts, whatever transient failures came before", async () => {
		const { store, temporal, relay } = setup({ "relay.maxAttempts": 2 });
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		const outcomes: string[] = [];
		for (const failure of [named("ServiceError", { code: 14 }), named("ServiceError", { code: 14 }), new Error("refused"), new Error("refused")]) {
			temporal.failures.push(failure);
			outcomes.push(...(await relay.pressOnce()).rows.map((r) => r.outcome));
			store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000);
		}
		assert.deepEqual(outcomes, ["released", "released", "released", "failed"]);
		assert.deepEqual(store.notifications.map((n) => n.dedupKey), ["outbox-failed:r1"]);
	});

	it("every kind that calls out is covered: wake, start, Update and an injected effect that times out are released uncounted", async () => {
		const store = fakeStore({ "relay.maxAttempts": 1 });
		store.addTask("t1", "CREATED");
		store.addTask("t2", "RUNNING");
		store.addDecision("d2", "t2", "approve", "recorded");
		store.addRow("w", "wake", { taskId: "t3" });
		store.addRow("s", "start_workflow", { taskId: "t1" });
		store.addRow("d", "deliver_decision", { taskId: "t2", decisionId: "d2" });
		store.addRow("x", "stop_run", { taskId: "t4" });
		store.addRow("c", "cleanup", { taskId: "t5" });
		const timeout = () => { throw new StepTimeoutError("machine order", 30); };
		const client = { startTask: async () => timeout(), sendDecision: async () => timeout(), wake: async () => timeout() };
		const relay = createOutboxRelay({ repo: store.repo, workflows: client as never, effects: { stopRun: async () => timeout(), cleanup: async () => { throw named("WorkflowFailedError", { cause: named("TimeoutFailure") }); } }, owner: "relay-a", timers });
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["released", "released", "released", "released", "released"]);
		assert.equal(store.notifications.length, 0);
		assert.deepEqual([...store.rows.values()].map((r) => r.attempts), [0, 0, 0, 0, 0]);
	});

	it("a decision whose Update was applied but never answered is applied once when the relay sends it again (same Update id)", async () => {
		const store = fakeStore();
		store.addTask("t1", "RUNNING");
		store.addDecision("d1", "t1", "approve", "recorded");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		const temporal = fakeTemporal();
		let lost = true;
		// The workflow applies the Update, then the answer is lost: the caller sees a deadline, not the outcome.
		const client = { ...temporal.client, sendDecision: async (taskId: string, name: string, decisionId: string) => {
			await temporal.client.sendDecision(taskId, name, decisionId);
			if (lost) { lost = false; throw new StepTimeoutError("outbox relay sendDecision", 60); }
			return { ok: true };
		} };
		const relay = createOutboxRelay({ repo: store.repo, workflows: client, owner: "relay-a", timers });
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["released"]);
		store.advance(DEFAULT_RETRY_SECONDS * 1000);
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["sent"]);
		assert.deepEqual(temporal.log, ["update approve d1", "update approve d1"], "sent twice, with the id of the decision");
		assert.equal(temporal.updates.size, 1, "one effect");
	});
});

describe("one source for the attempts of R-C", () => {
	it("the rule's ATTEMPTS and the machine order's bound are the same constant, and neither file restates the number", () => {
		assert.equal(ATTEMPTS, R_C_ATTEMPTS);
		assert.equal(MACHINE_ORDER_ATTEMPTS, R_C_ATTEMPTS);
		for (const file of ["../measure/rules.ts", "../control/machine-orders.ts"]) {
			const source = readFileSync(new URL(file, import.meta.url), "utf8");
			assert.doesNotMatch(source, /\bATTEMPTS\s*=\s*\d/, `${file} must take the count from control/activity-catalog.ts`);
		}
	});
});
