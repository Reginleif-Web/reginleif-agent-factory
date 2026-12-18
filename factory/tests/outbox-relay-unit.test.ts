import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createOutboxRelay, DEFAULT_LEASE_SECONDS, DEFAULT_MAX_ATTEMPTS, DEFAULT_RETRY_MAX_SECONDS, DEFAULT_RETRY_SECONDS, loadRelaySettings, retryDelaySeconds, type RelayTimers } from "../control/outbox-relay.ts";
import { fakeStore, fakeTemporal } from "./outbox-relay-fakes.ts";

// Timers that never wait: `every` records its period and returns a stop function, `sleep` returns at once.
const fakeTimers = () => {
	const periods: number[] = [];
	const ticks: (() => void)[] = [];
	let running = 0;
	const timers: RelayTimers = {
		every: (ms, fn) => { periods.push(ms); ticks.push(fn); running += 1; return () => { running -= 1; }; },
		sleep: async () => undefined,
	};
	return { timers, periods, ticks, running: () => running };
};

const setup = (settings: Record<string, unknown> = {}) => {
	const store = fakeStore(settings);
	const temporal = fakeTemporal();
	const t = fakeTimers();
	const calls: string[] = [];
	const effects = { stopRun: async (p: Record<string, unknown>) => { calls.push(`stop ${JSON.stringify(p)}`); }, cleanup: async (p: Record<string, unknown>) => { calls.push(`cleanup ${JSON.stringify(p)}`); } };
	const relay = createOutboxRelay({ repo: store.repo, workflows: temporal.client, effects, owner: "relay-a", timers: t.timers, clock: () => new Date("2030-01-01T00:00:00Z") });
	return { store, temporal, t, calls, relay };
};

describe("outbox relay routing", () => {
	it("starts a workflow for a CREATED task and marks the row sent", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		const result = await relay.pressOnce();
		assert.deepEqual(result.rows.map((r) => r.outcome), ["sent"]);
		assert.deepEqual(temporal.log, ["start t1"]);
		assert.equal(store.rows.get("r1")!.state, "sent");
		assert.equal(store.rows.get("r1")!.leaseOwner, null);
	});

	it("does not start a final task, an already started one, or a task with a run id; the row is closed done", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("final", "ACCEPTED");
		store.addTask("started", "RUNNING");
		store.addTask("withrun", "CREATED", "run-1");
		for (const id of ["final", "started", "withrun"]) store.addRow(`r-${id}`, "start_workflow", { taskId: id });
		const result = await relay.pressOnce();
		assert.deepEqual(result.rows.map((r) => r.outcome), ["done", "done", "done"]);
		assert.deepEqual(temporal.log, []);
	});

	it("fails a start_workflow row whose task is gone", async () => {
		const { store, relay } = setup();
		store.addRow("r1", "start_workflow", { taskId: "ghost" });
		await relay.pressOnce();
		assert.equal(store.rows.get("r1")!.state, "failed");
		assert.equal(store.rows.get("r1")!.lastError, "task_missing");
	});

	it("delivers a decision as an Update carrying only the decision id and marks it delivering", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "RUNNING");
		store.addDecision("d1", "t1", "approve");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		await relay.pressOnce();
		assert.deepEqual(temporal.log, ["update approve d1"]);
		assert.equal(store.decisions.get("d1")!.deliveryState, "delivering");
		assert.equal(store.rows.get("r1")!.state, "sent");
	});

	it("refuses a decision of a closed task with task_closed and does not send it", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "CANCELLED");
		store.addDecision("d1", "t1", "approve");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		await relay.pressOnce();
		assert.deepEqual(temporal.log, []);
		assert.equal(store.decisions.get("d1")!.deliveryState, "refused");
		assert.equal(store.decisions.get("d1")!.refusalReason, "task_closed");
		assert.equal(store.rows.get("r1")!.state, "done");
	});

	it("keeps the applied outcome of a decision delivered again after the task closed", async () => {
		const { store, relay } = setup();
		store.addTask("t1", "ACCEPTED");
		store.addDecision("d1", "t1", "approve", "applied");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		await relay.pressOnce();
		assert.equal(store.decisions.get("d1")!.deliveryState, "applied");
		assert.equal(store.rows.get("r1")!.state, "done");
	});

	// The class "a status write never overwrites a newer status": the relay reads a decision, and the workflow resolves it before the relay's
	// write lands. The fake's `get` is a snapshot; `resolveAfterRead(n)` flips the stored row to applied right after the n-th read.
	const resolveAfterRead = (store: ReturnType<typeof setup>["store"], decisionId: string, nth: number) => {
		const decisions = store.repo.decisions as unknown as { get: (id: string) => Promise<unknown> };
		const original = decisions.get.bind(decisions);
		let reads = 0;
		decisions.get = async (id: string) => {
			const snapshot = await original(id);
			reads += 1;
			if (reads === nth) store.decisions.get(decisionId)!.deliveryState = "applied";
			return snapshot;
		};
	};

	it("does not move a decision the workflow applied since the read back to delivering, and still sends the Update", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "RUNNING");
		store.addDecision("d1", "t1", "approve");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		resolveAfterRead(store, "d1", 1);
		await relay.pressOnce();
		assert.equal(store.decisions.get("d1")!.deliveryState, "applied");
		assert.deepEqual(temporal.log, ["update approve d1"]);
		// The sweep of the same round sees the applied decision and closes the sent row (temporal.md "Sent and done").
		assert.equal(store.rows.get("r1")!.state, "done");
	});

	it("does not refuse a decision the workflow applied since the read when the task closed", async () => {
		const { store, relay } = setup();
		store.addTask("t1", "CANCELLED");
		store.addDecision("d1", "t1", "approve");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		resolveAfterRead(store, "d1", 2); // the 1st read is deliverDecision's, the 2nd refuseClosed's: the write follows it
		await relay.pressOnce();
		assert.deepEqual({ state: store.decisions.get("d1")!.deliveryState, reason: store.decisions.get("d1")!.refusalReason }, { state: "applied", reason: null });
		assert.equal(store.rows.get("r1")!.state, "done");
	});

	it("never sends a physical_decision as an Update", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "RUNNING");
		store.addDecision("d1", "t1", "physical_decision");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		await relay.pressOnce();
		assert.deepEqual(temporal.log, []);
		assert.equal(store.rows.get("r1")!.state, "failed");
	});

	it("wakes a workflow with a Signal, and closes the row when there is no workflow to wake", async () => {
		const { store, temporal, relay } = setup();
		store.addRow("w1", "wake", { taskId: "t1" });
		store.addRow("w2", "wake", { taskId: "t2" });
		await relay.pressOnce();
		assert.equal(store.rows.get("w1")!.state, "done"); // a Signal has no state PostgreSQL could confirm: final once sent
		temporal.failures.push(Object.assign(new Error("none"), { name: "WorkflowNotFoundError" }));
		store.addRow("w3", "wake", { taskId: "t3" });
		await relay.pressOnce();
		assert.equal(store.rows.get("w3")!.state, "done");
	});

	it("calls the injected stop_run and cleanup handlers with the payload and the task id", async () => {
		const { store, calls, relay } = setup();
		store.addRow("s1", "stop_run", { taskId: "t1", payload: { runId: "x" } });
		store.addRow("c1", "cleanup", { taskId: "t2", payload: { path: "p" } });
		await relay.pressOnce();
		assert.deepEqual(calls, ['stop {"runId":"x","taskId":"t1"}', 'cleanup {"path":"p","taskId":"t2"}']);
		// The handlers returning is not the machine's answer: the stop stays `sent` with no confirmation row, the cleanup closes in the
		// sweep of the same round because no worktree of its task is left unanswered.
		assert.equal(store.rows.get("s1")!.state, "sent");
		assert.equal(store.rows.get("c1")!.state, "done");
	});

	it("closes a notify row as done once its notice is raised, fails a notify row without an order, and fails an unknown kind", async () => {
		const { store, temporal, relay } = setup();
		store.addRow("n1", "notify", { payload: { event: "stop_all", dedup_key: "stop_all:a1" } });
		store.addRow("n2", "notify", {});
		store.addRow("u1", "mystery", {});
		await relay.pressOnce();
		assert.equal(store.rows.get("n1")!.state, "done");
		assert.equal(store.rows.get("n2")!.state, "failed", "a notify row that names no notice is never closed silently");
		assert.equal(store.rows.get("u1")!.state, "failed");
		assert.deepEqual(temporal.log, []);
	});

	it("delivers the rows of different tasks of one round in seq order", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t2", "CREATED");
		store.addRow("a", "wake", { taskId: "t1" });
		store.addRow("b", "start_workflow", { taskId: "t2" });
		store.addRow("c", "wake", { taskId: "t3" });
		await relay.pressOnce();
		assert.deepEqual(temporal.log, ["wake t1", "start t2", "wake t3"]);
	});
});

describe("outbox relay failure and lease", () => {
	it("releases a row whose delivery threw: it stays pending, leaves the lease and waits the retry delay", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		temporal.failures.push(new Error("temporal down"));
		const first = await relay.pressOnce();
		assert.deepEqual(first.rows.map((r) => r.outcome), ["released"]);
		const row = store.rows.get("r1")!;
		assert.equal(row.state, "pending");
		assert.equal(row.leaseOwner, null);
		assert.match(row.lastError ?? "", /temporal down/);
		assert.equal(row.attempts, 1);
		// Not due before the retry delay, due after it.
		assert.equal((await relay.pressOnce()).claimed, 0);
		store.advance(DEFAULT_RETRY_SECONDS * 1000);
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["sent"]);
		// Two claims, plus the sweep's first look at the row sent in that round (an unconfirmed look counts as an attempt).
		assert.equal(row.attempts, 3);
	});

	it("releases a stop_run row when no handler is configured", async () => {
		const store = fakeStore();
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, owner: "a", timers: fakeTimers().timers });
		store.addRow("s1", "stop_run", { taskId: "t1" });
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["released"]);
		assert.match(store.rows.get("s1")!.lastError ?? "", /no stopRun handler/);
	});

	it("reports lost when the lease was taken over before the mark, and writes nothing", async () => {
		const { store, relay } = setup();
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		// Another relay took the row over while this one was delivering.
		store.hooks.beforeMarkSent = () => { store.rows.get("r1")!.leaseOwner = "relay-b"; };
		const result = await relay.pressOnce();
		assert.deepEqual(result.rows.map((r) => r.outcome), ["lost"]);
		assert.equal(store.rows.get("r1")!.state, "pending");
		assert.equal(store.rows.get("r1")!.leaseOwner, "relay-b");
	});

	it("extends the lease three times per lease length while a delivery runs, and stops the heartbeat after it", async () => {
		const { store, t, relay } = setup();
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		await relay.pressOnce();
		assert.deepEqual(t.periods, [(DEFAULT_LEASE_SECONDS * 1000) / 3]);
		assert.equal(t.running(), 0);
		t.ticks[0]!();
		// The heartbeat of a finished delivery no longer owns the row, so it extends nothing.
		await Promise.resolve();
		assert.deepEqual(store.extended, []);
	});

	it("a heartbeat tick during the delivery extends the lease of the row in hand", async () => {
		const store = fakeStore();
		const t = fakeTimers();
		store.addRow("r1", "wake", { taskId: "t1" });
		const temporal = fakeTemporal();
		const slow = { ...temporal.client, wake: async () => { t.ticks[0]!(); await Promise.resolve(); } };
		const relay = createOutboxRelay({ repo: store.repo, workflows: slow, owner: "relay-a", timers: t.timers });
		await relay.pressOnce();
		assert.deepEqual(store.extended, ["r1"]);
	});

	it("takes the lease, retry and limit values from settings and refuses a bad value", async () => {
		assert.deepEqual(await loadRelaySettings(fakeStore({ "relay.leaseSeconds": 5, "relay.retrySeconds": 2, "relay.maxAttempts": 3, "relay.retryMaxSeconds": 9 }).repo.settings),
			{ leaseSeconds: 5, retrySeconds: 2, maxAttempts: 3, retryMaxSeconds: 9 });
		assert.deepEqual(await loadRelaySettings(fakeStore().repo.settings),
			{ leaseSeconds: DEFAULT_LEASE_SECONDS, retrySeconds: DEFAULT_RETRY_SECONDS, maxAttempts: DEFAULT_MAX_ATTEMPTS, retryMaxSeconds: DEFAULT_RETRY_MAX_SECONDS });
		await assert.rejects(loadRelaySettings(fakeStore({ "relay.leaseSeconds": 0 }).repo.settings), /relay\.leaseSeconds/);
		await assert.rejects(loadRelaySettings(fakeStore({ "relay.retrySeconds": 1.5 }).repo.settings), /relay\.retrySeconds/);
		await assert.rejects(loadRelaySettings(fakeStore({ "relay.maxAttempts": 0 }).repo.settings), /relay\.maxAttempts/);
		await assert.rejects(loadRelaySettings(fakeStore({ "relay.retryMaxSeconds": "x" }).repo.settings), /relay\.retryMaxSeconds/);
	});

	it("run() loops rounds until aborted and sleeps only when a round found nothing", async () => {
		const store = fakeStore();
		const sleeps: number[] = [];
		const controller = new AbortController();
		const timers: RelayTimers = { every: () => () => undefined, sleep: async (ms) => { sleeps.push(ms); store.addRow(`late${sleeps.length}`, "notify", { payload: { event: "stop_all", dedup_key: `late${sleeps.length}` } }); if (sleeps.length === 2) controller.abort(); } };
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, owner: "a", timers });
		store.addRow("first", "notify", { payload: { event: "stop_all", dedup_key: "first" } });
		await relay.run(controller.signal, 250);
		assert.deepEqual(sleeps, [250, 250]);
		assert.equal(store.rows.get("first")!.state, "done");
		assert.equal(store.rows.get("late1")!.state, "done");
	});

	it("run() does not start on an invalid relay setting and delivers nothing", async () => {
		const store = fakeStore({ "relay.maxAttempts": 0 });
		store.addRow("first", "notify", {});
		const controller = new AbortController();
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, owner: "a", timers: { every: () => () => undefined, sleep: async () => { controller.abort(); } }, log: () => undefined });
		await assert.rejects(relay.run(controller.signal, 250), /does not start.*relay\.maxAttempts/);
		assert.equal(store.rows.get("first")!.state, "pending");
	});

	it("run() logs a round that fails after the start, once per message, and says when delivery is back", async () => {
		const settings: Record<string, unknown> = {};
		const store = fakeStore(settings);
		const logged: { message: string; error: unknown }[] = [];
		const controller = new AbortController();
		let sleeps = 0;
		const timers: RelayTimers = { every: () => () => undefined, sleep: async () => {
			sleeps += 1;
			if (sleeps === 1) settings["relay.retrySeconds"] = -1; // the owner saved a bad value while the relay runs
			if (sleeps === 4) delete settings["relay.retrySeconds"];
			if (sleeps === 5) controller.abort();
		} };
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, owner: "a", timers, log: (message, error) => { logged.push({ message, error }); } });
		await relay.run(controller.signal, 250);
		// Rounds 2, 3 and 4 failed with one message: one line, then one line for the recovery.
		assert.equal(logged.length, 2);
		assert.match(logged[0]!.message, /a round failed.*relay\.retrySeconds/);
		assert.ok(logged[0]!.error instanceof Error);
		assert.match(logged[1]!.message, /delivering again/);
		assert.equal(logged[1]!.error, null);
	});
});

describe("per-task delivery order", () => {
	it("a second relay takes no later row of a task while an earlier one is leased, and then delivers in insertion order", async () => {
		const store = fakeStore();
		const temporal = fakeTemporal();
		store.addTask("t1", "RUNNING");
		store.addTask("t2", "RUNNING");
		for (const [id, task] of [["d1", "t1"], ["d2", "t1"], ["x1", "t2"], ["d3", "t1"]] as const) {
			store.addDecision(id, task, "approve");
			store.addRow(`r-${id}`, "deliver_decision", { taskId: task, decisionId: id });
		}
		const relayB = createOutboxRelay({ repo: store.repo, workflows: temporal.client, owner: "relay-b", timers: fakeTimers().timers });
		let seenByB: string[] = [];
		// Relay A is inside the Update of the first row of t1; relay B presses now, with the interleaved row of t2 behind it.
		const slow = { ...temporal.client, sendDecision: async (taskId: string, name: string, decisionId: string) => {
			if (decisionId === "d1") seenByB = (await relayB.pressOnce()).rows.map((r) => r.id);
			return temporal.client.sendDecision(taskId, name, decisionId);
		} };
		const relayA = createOutboxRelay({ repo: store.repo, workflows: slow, owner: "relay-a", timers: fakeTimers().timers });
		await relayA.pressOnce();
		// A holds d1 (t1) and x1 (t2); d2 and d3 are behind d1, so B finds nothing to take.
		assert.deepEqual(seenByB, [], "B must not take d2 or d3 of t1 while d1 is leased");
		await relayB.pressOnce();
		await relayA.pressOnce();
		await relayB.pressOnce();
		const t1 = temporal.log.filter((line) => /update approve d[123]/.test(line));
		assert.deepEqual(t1, ["update approve d1", "update approve d2", "update approve d3"]);
	});

	it("claims one row per task per round, so a later row never overtakes an earlier one inside the round", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "CREATED");
		store.addRow("a", "wake", { taskId: "t1" });
		store.addRow("b", "start_workflow", { taskId: "t1" });
		store.addRow("c", "wake", { taskId: "t1" });
		assert.equal((await relay.pressOnce()).claimed, 1);
		assert.equal((await relay.pressOnce()).claimed, 1);
		assert.equal((await relay.pressOnce()).claimed, 1);
		assert.deepEqual(temporal.log, ["wake t1", "start t1", "wake t1"]);
	});

	it("an earlier row waiting for its retry delay holds the later rows of its task back", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "CREATED");
		store.addRow("a", "start_workflow", { taskId: "t1" });
		store.addRow("b", "wake", { taskId: "t1" });
		temporal.failures.push(new Error("temporal down"));
		await relay.pressOnce();
		assert.equal((await relay.pressOnce()).claimed, 0);
		assert.deepEqual(temporal.log, ["start t1"]);
		store.advance(DEFAULT_RETRY_SECONDS * 1000);
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.id), ["a"]);
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.id), ["b"]);
	});
});

describe("retry limit", () => {
	it("backoff doubles from the base delay up to the cap, and follows the settings", () => {
		const defaults = { retrySeconds: DEFAULT_RETRY_SECONDS, retryMaxSeconds: DEFAULT_RETRY_MAX_SECONDS };
		assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => retryDelaySeconds(n, defaults)), [30, 60, 120, 240, 480, 600, 600, 600]);
		assert.deepEqual([1, 2, 3, 4, 5].map((n) => retryDelaySeconds(n, { retrySeconds: 2, retryMaxSeconds: 9 })), [2, 4, 8, 9, 9]);
	});

	it("a released row waits the grown delay: not due one second early, due on time", async () => {
		const { store, temporal, relay } = setup({ "relay.maxAttempts": 10 });
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		for (let attempt = 1; attempt <= 4; attempt += 1) {
			temporal.failures.push(new Error("temporal down"));
			const delay = retryDelaySeconds(attempt, { retrySeconds: DEFAULT_RETRY_SECONDS, retryMaxSeconds: DEFAULT_RETRY_MAX_SECONDS });
			assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["released"]);
			store.advance(delay * 1000 - 1000);
			assert.equal((await relay.pressOnce()).claimed, 0, `attempt ${attempt}: one second early`);
			store.advance(1000);
		}
		assert.equal(store.rows.get("r1")!.attempts, 4);
	});

	it("the last allowed attempt ends the row failed with one notification, and the later rows of the task stay blocked", async () => {
		const { store, temporal, relay } = setup({ "relay.maxAttempts": 3 });
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		store.addRow("r2", "wake", { taskId: "t1" });
		const outcomes: string[] = [];
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			temporal.failures.push(new Error("temporal down"));
			outcomes.push(...(await relay.pressOnce()).rows.map((r) => r.outcome));
			store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000);
		}
		assert.deepEqual(outcomes, ["released", "released", "failed"]);
		assert.equal(store.rows.get("r1")!.state, "failed");
		assert.match(store.rows.get("r1")!.lastError ?? "", /temporal down/);
		assert.deepEqual(store.notifications.map((n) => [n.eventType, n.dedupKey, n.taskId, n.state]), [["retry_limit_exceeded", "outbox-failed:r1", "t1", "open"]]);
		// Any number of later rounds, however late: r2 is never taken, nothing more is raised.
		for (let round = 0; round < 3; round += 1) { assert.equal((await relay.pressOnce()).claimed, 0); store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000); }
		assert.equal(store.rows.get("r2")!.state, "pending");
		assert.equal(store.notifications.length, 1);
		assert.deepEqual(temporal.log, ["start t1", "start t1", "start t1"]);
	});

	it("a permanent failure (a verdict, not a throw) tells the owner too, and blocks the later rows of its task", async () => {
		const { store, relay } = setup();
		store.addRow("u1", "mystery", { taskId: "t1" });
		store.addRow("w1", "wake", { taskId: "t1" });
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["failed"]);
		assert.equal(store.notifications.length, 1);
		assert.equal(store.notifications[0]!.dedupKey, "outbox-failed:u1");
		assert.equal((await relay.pressOnce()).claimed, 0);
	});

	it("an open notification of the same row (a crash between the notification and the mark) is not raised twice, and the row still fails", async () => {
		const { store, relay } = setup();
		store.notifications.push({ id: "n0", eventType: "retry_limit_exceeded", dedupKey: "outbox-failed:u1", taskId: null, state: "open", occurrences: 1 });
		store.addRow("u1", "mystery", {});
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["failed"]);
		assert.equal(store.notifications.length, 1);
	});

	it("when the owner cannot be told, the row is released instead of failed unseen", async () => {
		const { store, relay } = setup();
		Object.assign(store.repo.notifications, { create: async () => { throw new Error("database down"); } });
		store.addRow("u1", "mystery", {});
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["released"]);
		assert.equal(store.rows.get("u1")!.state, "pending");
		assert.match(store.rows.get("u1")!.lastError ?? "", /database down/);
	});
});

describe("sent and done", () => {
	it("a start_workflow row stays sent until the task shows its run, is not delivered again meanwhile, then closes done", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		const first = await relay.pressOnce();
		assert.deepEqual([first.rows[0]!.outcome, first.confirmed], ["sent", 0]);
		store.advance(DEFAULT_RETRY_SECONDS * 1000);
		assert.deepEqual([(await relay.pressOnce()).confirmed, store.rows.get("r1")!.state], [0, "sent"]);
		assert.deepEqual(temporal.log, ["start t1"]);
		Object.assign(store.tasks.get("t1")!, { status: "RUNNING", workflowRunId: "run-1" });
		store.advance(DEFAULT_RETRY_SECONDS * 2 * 1000); // the looks back off like deliveries: the second wait is twice the base
		assert.deepEqual([(await relay.pressOnce()).confirmed, store.rows.get("r1")!.state], [1, "done"]);
		assert.deepEqual(temporal.log, ["start t1"]);
	});

	it("a deliver_decision row closes done once the decision is applied or refused", async () => {
		const { store, relay } = setup();
		store.addTask("t1", "RUNNING");
		store.addTask("t2", "RUNNING");
		store.addDecision("d1", "t1", "approve");
		store.addDecision("d2", "t2", "approve");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		store.addRow("r2", "deliver_decision", { taskId: "t2", decisionId: "d2" });
		await relay.pressOnce();
		assert.deepEqual([store.rows.get("r1")!.state, store.rows.get("r2")!.state], ["sent", "sent"]);
		store.decisions.get("d1")!.deliveryState = "applied";
		store.decisions.get("d2")!.deliveryState = "refused";
		store.advance(DEFAULT_RETRY_SECONDS * 1000);
		assert.equal((await relay.pressOnce()).confirmed, 2);
		assert.deepEqual([store.rows.get("r1")!.state, store.rows.get("r2")!.state], ["done", "done"]);
	});

	// temporal.md "Sent and done": the looks at a sent row are bounded by relay.maxAttempts, counted together with the claim that
	// sent it. Each unconfirmed look waits the grown retry delay; the last one ends the row failed and raises one notice.
	it("a sent deliver_decision whose effect never shows ends failed with one notice, after maxAttempts looks", async () => {
		const { store, temporal, relay } = setup({ "relay.maxAttempts": 4 });
		store.addTask("t1", "RUNNING");
		store.addDecision("d1", "t1", "approve");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		await relay.pressOnce(); // claim 1: the Update is sent
		assert.equal(store.rows.get("r1")!.state, "sent");
		const states: string[] = [];
		for (let look = 1; look <= 12; look += 1) {
			store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000);
			await relay.pressOnce();
			states.push(store.rows.get("r1")!.state);
		}
		assert.equal(store.rows.get("r1")!.state, "failed");
		assert.deepEqual(states.slice(0, 2), ["sent", "sent"], "the first looks still wait");
		assert.match(store.rows.get("r1")!.lastError ?? "", /effect not visible/);
		assert.deepEqual(store.notifications.map((n) => [n.eventType, n.dedupKey, n.taskId]), [["retry_limit_exceeded", "outbox-failed:r1", "t1"]]);
		assert.deepEqual(temporal.log, ["update approve d1"], "a sent row is never delivered again");
	});

	it("a sent start_workflow whose effect never shows is bounded the same way, and a notice that cannot be written keeps it sent", async () => {
		const { store, relay } = setup({ "relay.maxAttempts": 2 });
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		await relay.pressOnce();
		const create = store.repo.notifications.create;
		Object.assign(store.repo.notifications, { create: async () => { throw new Error("database down"); } });
		store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000);
		await relay.pressOnce();
		assert.equal(store.rows.get("r1")!.state, "sent", "the owner cannot be told yet: the row is looked at again, not failed unseen");
		Object.assign(store.repo.notifications, { create });
		store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000);
		await relay.pressOnce();
		assert.equal(store.rows.get("r1")!.state, "failed");
		assert.equal(store.notifications.length, 1);
	});

	it("a sent row whose effect shows in time is closed done and raises nothing", async () => {
		const { store, relay } = setup({ "relay.maxAttempts": 4 });
		store.addTask("t1", "RUNNING");
		store.addDecision("d1", "t1", "approve");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		await relay.pressOnce();
		store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000);
		await relay.pressOnce();
		store.decisions.get("d1")!.deliveryState = "applied";
		store.advance(DEFAULT_RETRY_MAX_SECONDS * 1000);
		await relay.pressOnce();
		assert.equal(store.rows.get("r1")!.state, "done");
		assert.equal(store.notifications.length, 0);
	});

	it("a sent row does not hold the later rows of its task back", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		store.addRow("r2", "wake", { taskId: "t1" });
		await relay.pressOnce();
		await relay.pressOnce();
		assert.deepEqual(temporal.log, ["start t1", "wake t1"]);
	});
});

describe("relay-press-once", () => {
	it("the same decision delivered twice has one effect, and a relay lost after the Update re-delivers into the same effect", async () => {
		const { store, temporal, relay } = setup();
		store.addTask("t1", "RUNNING");
		store.addDecision("d1", "t1", "approve");
		store.addRow("r1", "deliver_decision", { taskId: "t1", decisionId: "d1" });
		// The relay crashes after the Update, before mark-sent: its lease is taken over by the mark hook, then expires.
		store.hooks.beforeMarkSent = () => { store.rows.get("r1")!.leaseOwner = "dead"; };
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["lost"]);
		store.hooks.beforeMarkSent = undefined;
		store.expireLease("r1");
		const again = createOutboxRelay({ repo: store.repo, workflows: temporal.client, owner: "relay-b", timers: fakeTimers().timers });
		assert.deepEqual((await again.pressOnce()).rows.map((r) => r.outcome), ["sent"]);
		assert.deepEqual(temporal.log, ["update approve d1", "update approve d1"]);
		assert.equal(temporal.updates.size, 1);
		assert.equal(store.decisions.get("d1")!.deliveryState, "delivering");
		assert.equal(store.rows.get("r1")!.state, "sent");
	});
});

// The class behind the deadline: a call to Temporal has none of its own, so one that never returns would hold the relay on its row (the heartbeat even
// keeps the lease) and every later row with it. Each call ends after one lease; the row is released like any failed delivery and the round goes on.
describe("outbox relay deadline of a Temporal call", () => {
	const fakeDeadlines = () => {
		const asked: number[] = [];
		const pending = new Set<() => void>();
		const deadlines = { after: (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
			asked.push(ms);
			pending.add(resolve);
			signal.addEventListener("abort", () => { pending.delete(resolve); resolve(); }, { once: true });
		}) };
		return { deadlines, asked, fire: () => { for (const resolve of [...pending]) resolve(); pending.clear(); } };
	};

	it("a Signal that never returns is released at one lease and the next row of the round is delivered", async () => {
		const store = fakeStore({ "relay.leaseSeconds": 45 });
		store.addRow("r1", "wake", { taskId: "t1" });
		store.addRow("r2", "wake", { taskId: "t2" });
		const clock = fakeDeadlines();
		const woken: string[] = [];
		const client = { ...fakeTemporal().client, wake: async (taskId: string) => {
			woken.push(taskId);
			if (taskId === "t1") { queueMicrotask(clock.fire); return new Promise<void>(() => undefined); }
		} };
		const relay = createOutboxRelay({ repo: store.repo, workflows: client, owner: "relay-a", timers: fakeTimers().timers, deadlines: clock.deadlines });
		const result = await relay.pressOnce();
		assert.deepEqual(result.rows.map((r) => r.outcome), ["released", "done"]);
		assert.deepEqual(woken, ["t1", "t2"], "the round went past the stuck call");
		assert.deepEqual(clock.asked, [45_000, 45_000], "the deadline is relay.leaseSeconds");
		assert.match(store.rows.get("r1")!.lastError ?? "", /did not return within 45 s/);
		assert.equal(store.rows.get("r1")!.state, "pending", "the row is tried again after the retry delay");
		assert.equal(store.rows.get("r2")!.state, "done");
	});

	it("every Temporal call of a delivery has it: the start and the Update too, and a timeout is released without counting, even with relay.maxAttempts 1", async () => {
		const store = fakeStore({ "relay.leaseSeconds": 10, "relay.maxAttempts": 1 });
		store.addTask("t1", "CREATED");
		store.addRow("r1", "start_workflow", { taskId: "t1" });
		store.addTask("t2", "RUNNING");
		store.addDecision("d1", "t2", "approve", "recorded");
		store.addRow("r2", "deliver_decision", { taskId: "t2", decisionId: "d1" });
		const clock = fakeDeadlines();
		const client = {
			...fakeTemporal().client,
			startTask: async () => { queueMicrotask(clock.fire); return new Promise<never>(() => undefined); },
			sendDecision: async () => { queueMicrotask(clock.fire); return new Promise<never>(() => undefined); },
		};
		const relay = createOutboxRelay({ repo: store.repo, workflows: client, owner: "relay-a", timers: fakeTimers().timers, deadlines: clock.deadlines });
		const result = await relay.pressOnce();
		assert.deepEqual(result.rows.map((r) => r.outcome), ["released", "released"]);
		assert.match(store.rows.get("r1")!.lastError ?? "", /startTask did not return within 10 s/);
		assert.match(store.rows.get("r2")!.lastError ?? "", /sendDecision did not return within 10 s/);
		assert.equal(store.notifications.length, 0);
		assert.deepEqual([store.rows.get("r1")!.attempts, store.rows.get("r2")!.attempts], [0, 0], "the claims are given back");
	});

	it("a call that returns in time is not touched", async () => {
		const store = fakeStore();
		store.addRow("r1", "wake", { taskId: "t1" });
		const clock = fakeDeadlines();
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, owner: "relay-a", timers: fakeTimers().timers, deadlines: clock.deadlines });
		assert.deepEqual((await relay.pressOnce()).rows.map((r) => r.outcome), ["done"]);
		assert.deepEqual(clock.asked, [DEFAULT_LEASE_SECONDS * 1000]);
	});
});
