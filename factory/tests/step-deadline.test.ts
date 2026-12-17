import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { boundStep, createTimeoutSeries, isStepTimeout, StepTimeoutError, withDeadline, type DeadlineTimer } from "../control/step-deadline.ts";

// The deadline of one call of a loop step (control/step-deadline.ts). Time is injected: a fake timer that fires when the test says so and a fake
// clock the test moves, so a call that never returns is driven with no real wait.
const fakeTimer = () => {
	const pending = new Set<{ readonly ms: number; readonly fire: () => void }>();
	const asked: number[] = [];
	const timer: DeadlineTimer = {
		after: (ms, signal) => new Promise<void>((resolve) => {
			asked.push(ms);
			const entry = { ms, fire: () => { pending.delete(entry); resolve(); } };
			pending.add(entry);
			signal.addEventListener("abort", () => { pending.delete(entry); resolve(); }, { once: true });
		}),
	};
	return { timer, asked, pendingCount: () => pending.size, fireAll: () => { for (const entry of [...pending]) entry.fire(); } };
};
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
/** A call that honours its signal: it ends (rejects) when the signal aborts, like a request or a spawn that can be cancelled. */
const cancellable = <T>(signal: AbortSignal): Promise<T> => new Promise<T>((_, reject) => { signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }); });
const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe("withDeadline", () => {
	it("passes the value of a call that returns in time and takes its timer down", async () => {
		const clock = fakeTimer();
		assert.equal(await withDeadline(async () => 7, 12, "step", clock.timer), 7);
		assert.deepEqual(clock.asked, [12_000], "the deadline is the seconds given");
		assert.equal(clock.pendingCount(), 0, "no timer is left running");
	});

	it("passes the failure of a call that fails in time, a synchronous throw included", async () => {
		const clock = fakeTimer();
		await assert.rejects(withDeadline(async () => { throw new RangeError("no task"); }, 5, "step", clock.timer), RangeError);
		await assert.rejects(withDeadline(() => { throw new TypeError("sync"); }, 5, "step", clock.timer), TypeError);
		assert.equal(clock.pendingCount(), 0);
	});

	it("rejects with a StepTimeoutError when the call never returns", async () => {
		const clock = fakeTimer();
		const outcome = withDeadline(never, 12, "AnswerBlock", clock.timer);
		await settle();
		clock.fireAll();
		await assert.rejects(outcome, (error: unknown) => isStepTimeout(error) && error.what === "AnswerBlock" && error.seconds === 12 && /did not return within 12 s/.test(error.message));
	});

	it("drops the late result and the late failure of an abandoned call (no unhandled rejection)", async () => {
		const clock = fakeTimer();
		let fail!: (error: Error) => void;
		const late = new Promise<never>((_, reject) => { fail = reject; });
		const outcome = withDeadline(() => late, 3, "step", clock.timer);
		await settle();
		clock.fireAll();
		await assert.rejects(outcome, StepTimeoutError);
		fail(new Error("too late"));
		await settle();
	});
});

describe("the series of timeouts", () => {
	it("runs out its window when a call times out C seconds after the series began, and starts again after clear", () => {
		const series = createTimeoutSeries(36);
		assert.equal(series.hit("t1", 0, 12_000), false);
		assert.equal(series.hit("t1", 12_000, 24_000), false);
		assert.equal(series.hit("t1", 24_000, 36_000), true, "three calls of S 12 s back to back span C 36 s");
		series.clear("t1");
		assert.equal(series.hit("t1", 40_000, 52_000), false, "a new series");
	});

	it("counts each key apart", () => {
		const series = createTimeoutSeries(10);
		series.hit("a", 0, 5_000);
		assert.equal(series.hit("b", 100_000, 105_000), false);
		assert.equal(series.hit("a", 6_000, 11_000), true);
	});
});

describe("boundStep", () => {
	type Result = { outcome: string; reason?: string };
	const harness = (options: { step: (input: string, signal: AbortSignal) => Promise<Result>; abandon?: (input: string) => Promise<void>; windowSeconds?: number }) => {
		const clock = fakeTimer();
		let nowMs = 1_000_000;
		const abandoned: string[] = [];
		const logged: string[] = [];
		const step = boundStep({
			name: "AnswerBlock", bound: { seconds: 12, windowSeconds: options.windowSeconds ?? 36 }, keyOf: (input: string) => input, step: options.step,
			timedOut: () => ({ outcome: "waiting", reason: "step_timeout" }),
			abandon: options.abandon ?? (async (input: string) => { abandoned.push(input); }),
			timer: clock.timer, now: () => nowMs, log: (message) => { logged.push(message); },
		});
		return { step, clock, abandoned, logged, advance: (seconds: number) => { nowMs += seconds * 1000; } };
	};
	// One call that hangs: it is let run, the deadline fires, the clock moves by what the call lasted.
	const hang = async (h: ReturnType<typeof harness>, input: string): Promise<Result> => {
		const call = h.step(input);
		await settle();
		h.advance(12);
		h.clock.fireAll();
		const result = await call;
		await settle();
		return result;
	};
	// The loop's next pass at a key whose earlier call is still running: no timer of its own, the clock has moved by the pass.
	const again = async (h: ReturnType<typeof harness>, input: string, seconds = 12): Promise<Result> => {
		h.advance(seconds);
		const result = await h.step(input);
		await settle();
		return result;
	};

	it("returns what the step returns when it returns in time", async () => {
		const h = harness({ step: async () => ({ outcome: "none", reason: "not_blocked" }) });
		assert.deepEqual(await h.step("t1"), { outcome: "none", reason: "not_blocked" });
		assert.equal(h.clock.pendingCount(), 0);
	});

	it("a call that hangs returns waiting step_timeout at its S, and the next call asks again once that call has stopped", async () => {
		let calls = 0;
		const h = harness({ step: (_input, signal) => (++calls === 1 ? cancellable(signal) : Promise.resolve({ outcome: "answered" })) });
		assert.deepEqual(await hang(h, "t1"), { outcome: "waiting", reason: "step_timeout" });
		assert.equal(h.abandoned.length, 0, "one timeout is no reason to end the run");
		assert.deepEqual(await h.step("t1"), { outcome: "answered" });
		assert.equal(calls, 2, "the same input was called again");
	});

	it("a key whose earlier call is still running gets no second call: the pass returns waiting step_timeout and the other keys are called as usual", async () => {
		let calls = 0;
		const started: string[] = [];
		const h = harness({ step: (input) => { calls += 1; started.push(input); return never(); } });
		assert.deepEqual(await hang(h, "t1"), { outcome: "waiting", reason: "step_timeout" });
		for (let pass = 0; pass < 2; pass++) assert.deepEqual(await again(h, "t1", 1), { outcome: "waiting", reason: "step_timeout" });
		assert.equal(calls, 1, "the hung call is the only one of the key: no second launch of the same work");
		assert.deepEqual(await hang(h, "t2"), { outcome: "waiting", reason: "step_timeout" });
		assert.deepEqual(started, ["t1", "t2"]);
		assert.equal(h.clock.pendingCount(), 0, "a pass that starts no call keeps no timer");
	});

	it("a call that is still within its S is not doubled either (two callers of one key)", async () => {
		let calls = 0;
		const h = harness({ step: () => { calls += 1; return never(); } });
		const first = h.step("t1");
		await settle();
		assert.deepEqual(await h.step("t1"), { outcome: "waiting", reason: "step_timeout" });
		assert.equal(calls, 1);
		h.advance(12);
		h.clock.fireAll();
		assert.deepEqual(await first, { outcome: "waiting", reason: "step_timeout" });
	});

	it("the step gets a signal that is aborted when its call times out, so a call that can stop does; a late result of the stopped call is dropped", async () => {
		const signals: AbortSignal[] = [];
		const h = harness({ step: (_input, signal) => { signals.push(signal); return cancellable(signal); } });
		const call = h.step("t1");
		await settle();
		assert.equal(signals[0]!.aborted, false, "not aborted while the call is within its S");
		h.advance(12);
		h.clock.fireAll();
		assert.deepEqual(await call, { outcome: "waiting", reason: "step_timeout" });
		assert.equal(signals[0]!.aborted, true);
		assert.equal(h.logged.some((line) => /cancelled/.test(line)), false, "the stop of the abandoned call is no failure of the loop");
	});

	it("calls that keep timing out for C end the work once, then release the key: the next pass starts a fresh call and a new series", async () => {
		const signals: AbortSignal[] = [];
		const h = harness({ step: (_input, signal) => { signals.push(signal); return never(); } });
		await hang(h, "t1");
		await again(h, "t1");
		assert.equal(h.abandoned.length, 0, "24 s since the first call do not span C 36 s");
		await again(h, "t1");
		assert.deepEqual(h.abandoned, ["t1"], "the pass that spans C ends the series: the run is ended as failed");
		assert.equal(signals.length, 1, "no second call was started on the way");
		assert.equal(signals[0]!.aborted, true, "the hung call is told to stop when it is let go");
		await hang(h, "t1");
		assert.equal(signals.length, 2, "the key is free again: a fresh call");
		assert.equal(h.abandoned.length, 1, "a new series starts after the work was ended");
		assert.ok(h.logged.some((line) => /kept timing out for 36 s/.test(line)));
	});

	it("a call that returns in between ends the series, so only unbroken timeouts end the work", async () => {
		let mode: "hang" | "ok" = "hang";
		const h = harness({ step: (_input, signal) => (mode === "hang" ? cancellable(signal) : Promise.resolve({ outcome: "waiting", reason: "run_failed" })) });
		await hang(h, "t1");
		await hang(h, "t1");
		mode = "ok";
		await h.step("t1");
		mode = "hang";
		await hang(h, "t1");
		await hang(h, "t1");
		assert.equal(h.abandoned.length, 0);
	});

	it("keeps the series of each task apart", async () => {
		// Calls of the loop come one after another, so the clock moves 12 s with each; C is 60 s here.
		const h = harness({ step: (_input, signal) => cancellable(signal), windowSeconds: 60 });
		await hang(h, "t1");
		await hang(h, "t2");
		await hang(h, "t1");
		await hang(h, "t2");
		assert.equal(h.abandoned.length, 0);
		await hang(h, "t1");
		assert.deepEqual(h.abandoned, ["t1"], "t1 has timed out for 60 s since its first call; t2 only for 48 s");
	});

	it("a failure of the step that is not a timeout passes through and ends the series", async () => {
		let mode: "hang" | "fail" = "hang";
		const h = harness({ step: (_input, signal) => (mode === "hang" ? cancellable(signal) : Promise.reject(new RangeError("no task"))) });
		await hang(h, "t1");
		await hang(h, "t1");
		mode = "fail";
		await assert.rejects(h.step("t1"), RangeError);
		mode = "hang";
		await hang(h, "t1");
		assert.equal(h.abandoned.length, 0);
	});

	it("an abandon that hangs or fails is logged and never stops the loop", async () => {
		const failing = harness({ step: (_input, signal) => cancellable(signal), abandon: async () => { throw new Error("database away"); } });
		await hang(failing, "t1");
		await hang(failing, "t1");
		assert.deepEqual(await hang(failing, "t1"), { outcome: "waiting", reason: "step_timeout" });
		assert.ok(failing.logged.some((line) => /could not be ended: database away/.test(line)));

		const hung = harness({ step: (_input, signal) => cancellable(signal), abandon: () => never() });
		await hang(hung, "t1");
		await hang(hung, "t1");
		const last = hung.step("t1");
		await settle();
		hung.advance(12);
		hung.clock.fireAll();
		await settle();
		hung.clock.fireAll();
		assert.deepEqual(await last, { outcome: "waiting", reason: "step_timeout" });
		assert.ok(hung.logged.some((line) => /abandon did not return within 12 s|could not be ended/.test(line)));
	});
});
