// The rule of temporal.md "Retry limit": a delivery whose outcome is unknown (deadline, transport failure, unreachable receiver) is released with a
// capped backoff and never counted toward relay.maxAttempts; only a definite answer of the receiver counts. Time is injected: no real waits.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { R_C_ATTEMPTS } from "../control/activity-catalog.ts";
import { MACHINE_ORDER_ATTEMPTS } from "../control/machine-orders.ts";
import { DEFAULT_RETRY_MAX_SECONDS, DEFAULT_RETRY_SECONDS, createOutboxRelay, retryDelaySeconds, transientNoticeLimit, type RelayTimers } from "../control/outbox-relay.ts";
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
		// Ten transient rounds with maxAttempts 3 pass the limit of the long streak (3 x 3 = 9 tries): the one notice of that, never `retry_limit_exceeded` of the row's own limit.
		assert.deepEqual(store.notifications.map((n) => n.dedupKey), ["outbox-transient:r1"], "only the one notice of the long streak, no failed row");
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

// A transient failure is never counted, so an owner decision survives any outage. The other side of it: a row whose failure is deterministic (a server
// error code that reads as "no answer") or whose machine is gone for good would retry for ever with nobody told. The class: an unbounded retry with no signal.
describe("a long unbroken streak of transient failures is told to the owner once, and an order to a gone machine ends", () => {
	const setup = (settings: Record<string, unknown> = {}) => {
		const store = fakeStore({ "relay.maxAttempts": 2, ...settings });
		const log: string[] = [];
		return { store, log, logger: (message: string) => { log.push(message); } };
	};
	const failing = (name: string): Error => named(name, { code: 14 });
	const fail = async (round: () => Promise<unknown>, store: ReturnType<typeof fakeStore>) => { await round(); store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000); };

	it("the limit is derived from relay.maxAttempts (a multiple of the tries a counted failure gets), not a number of its own", () => {
		assert.equal(transientNoticeLimit({ maxAttempts: 8 }), 24);
		assert.equal(transientNoticeLimit({ maxAttempts: 2 }), 6);
	});

	it("a row that fails with no answer on every try: one notice at the limit (dedup per row), the retries go on, and a delivery that works ends it", async () => {
		const { store } = setup();
		const temporal = fakeTemporal();
		store.addTask("t1", "RUNNING");
		store.addDecision("d1", "t1", "approve", "recorded");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		const relay = createOutboxRelay({ repo: store.repo, workflows: temporal.client, owner: "relay-a", timers });
		const limit = transientNoticeLimit({ maxAttempts: 2 });
		for (let round = 1; round <= limit - 1; round += 1) {
			temporal.failures.push(named("ServiceError", { code: 2 }));
			await fail(() => relay.pressOnce(), store);
		}
		assert.equal(store.notifications.length, 0, "not yet: the streak is shorter than the limit");
		for (let round = limit; round <= limit + 4; round += 1) {
			temporal.failures.push(named("ServiceError", { code: 2 }));
			assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["released"], "the retries go on");
			store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000);
		}
		assert.deepEqual(store.notifications.map((n) => [n.eventType, n.dedupKey, n.taskId]), [["retry_limit_exceeded", "outbox-transient:r1", "t1"]], "told once, however long it goes on");
		assert.equal(store.rows.get("r1")!.attempts, 0, "still never counted");
		assert.equal(store.rows.get("r1")!.state, "pending");
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["sent"]);
	});

	it("a break in the streak starts it again: failures that are separated by a delivery that worked do not add up", async () => {
		const { store } = setup();
		const temporal = fakeTemporal();
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		const relay = createOutboxRelay({ repo: store.repo, workflows: temporal.client, owner: "relay-a", timers });
		const limit = transientNoticeLimit({ maxAttempts: 2 });
		for (let round = 1; round < limit; round += 1) { temporal.failures.push(named("ServiceError", { code: 14 })); await fail(() => relay.pressOnce(), store); }
		temporal.failures.push(new Error("a definite refusal"));
		await fail(() => relay.pressOnce(), store);
		for (let round = 1; round < limit; round += 1) { temporal.failures.push(named("ServiceError", { code: 14 })); await fail(() => relay.pressOnce(), store); }
		assert.equal(store.notifications.length, 0, "two streaks, each below the limit");
	});

	it("a stop order whose machine is gone ends open (sent) at the limit with no notice of its own; the sent sweep then tells the owner once at relay.maxAttempts, and the heartbeat still carries the stop", async () => {
		const { store } = setup();
		store.workerStatus.set("w1", "offline");
		store.executionWorker.set("e1", "w1");
		store.addRow("x", "stop_run", { taskId: null, payload: { execution_id: "e1", run_id: "run1" } });
		const timeout = () => { throw new StepTimeoutError("machine order", 30); };
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, effects: { stopRun: async () => timeout(), cleanup: async () => timeout() }, owner: "relay-a", timers });
		const limit = transientNoticeLimit({ maxAttempts: 2 });
		for (let round = 1; round < limit; round += 1) { assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["released"], `round ${round}`); store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000); }
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["sent"], "the order ends where the spec leaves an unreachable machine's stop: open");
		assert.equal(store.rows.get("x")!.state, "sent");
		assert.equal(store.notifications.length, 0);
		for (let look = 0; look < 3 && store.rows.get("x")!.state === "sent"; look += 1) { store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000); await relay.pressOnce(); }
		assert.equal(store.rows.get("x")!.state, "failed", "never confirmed: the sweep's own limit ends the row ...");
		assert.deepEqual(store.notifications.map((n) => n.dedupKey), ["outbox-failed:x"], "... with the one notice of a stuck delivery");
	});

	it("a cleanup order ends the same way when every machine that holds a worktree of the task is gone, and not while one of them answers", async () => {
		const { store } = setup();
		store.workerStatus.set("w1", "offline");
		store.workerStatus.set("w2", "online");
		store.trees.set("t1", [{ id: "a", worktreePath: "/a", workerId: "w1" }, { id: "b", worktreePath: "/b", workerId: "w2" }]);
		store.trees.set("t2", [{ id: "c", worktreePath: "/c", workerId: "w1" }]);
		store.unanswered.set("t1", 2);
		store.unanswered.set("t2", 1);
		store.addRow("c1", "cleanup", { taskId: "t1", payload: { task_id: "t1" } });
		store.addRow("c2", "cleanup", { taskId: "t2", payload: { task_id: "t2" } });
		const timeout = () => { throw new StepTimeoutError("machine order", 30); };
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, effects: { stopRun: async () => timeout(), cleanup: async () => timeout() }, owner: "relay-a", timers });
		const limit = transientNoticeLimit({ maxAttempts: 2 });
		for (let round = 1; round <= limit; round += 1) { await relay.pressOnce(); store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000); }
		assert.equal(store.rows.get("c2")!.state, "sent", "its only machine is gone");
		assert.equal(store.rows.get("c1")!.state, "pending", "one machine answers: the order is still retried");
		assert.deepEqual(store.notifications.map((n) => n.dedupKey), ["outbox-transient:c1"], "and its long streak is told to the owner");
	});

	it("an order whose machine cannot be read, or that has none on record, is never ended on a guess", async () => {
		const { store } = setup();
		store.addRow("x", "stop_run", { payload: { execution_id: "unknown", run_id: "run1" } });
		const timeout = () => { throw new StepTimeoutError("machine order", 30); };
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, effects: { stopRun: async () => timeout(), cleanup: async () => timeout() }, owner: "relay-a", timers });
		for (let round = 1; round <= transientNoticeLimit({ maxAttempts: 2 }) + 2; round += 1) { await relay.pressOnce(); store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000); }
		assert.equal(store.rows.get("x")!.state, "pending");
		assert.deepEqual(store.notifications.map((n) => n.dedupKey), ["outbox-transient:x"]);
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
