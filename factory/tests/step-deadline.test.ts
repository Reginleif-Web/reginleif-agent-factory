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
const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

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
	const harness = (options: { step: (input: string) => Promise<{ outcome: string; reason?: string }>; abandon?: (input: string) => Promise<void>; windowSeconds?: number }) => {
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
	const hang = async (h: ReturnType<typeof harness>, input: string): Promise<{ outcome: string; reason?: string }> => {
		const call = h.step(input);
		await settle();
		h.advance(12);
		h.clock.fireAll();
		return call;
	};

	it("returns what the step returns when it returns in time", async () => {
		const h = harness({ step: async () => ({ outcome: "none", reason: "not_blocked" }) });
		assert.deepEqual(await h.step("t1"), { outcome: "none", reason: "not_blocked" });
		assert.equal(h.clock.pendingCount(), 0);
	});

	it("a call that hangs returns waiting step_timeout at its S, and the next call asks again", async () => {
		let calls = 0;
		const h = harness({ step: (_input) => (++calls === 1 ? never() : Promise.resolve({ outcome: "answered" })) });
		assert.deepEqual(await hang(h, "t1"), { outcome: "waiting", reason: "step_timeout" });
		assert.equal(h.abandoned.length, 0, "one timeout is no reason to end the run");
		assert.deepEqual(await h.step("t1"), { outcome: "answered" });
		assert.equal(calls, 2, "the same input was called again");
	});

	it("calls that keep timing out for C end the work once, and the next pass starts it afresh", async () => {
		const h = harness({ step: () => never() });
		await hang(h, "t1");
		await hang(h, "t1");
		assert.equal(h.abandoned.length, 0, "two calls of S 12 s do not span C 36 s");
		await hang(h, "t1");
		assert.deepEqual(h.abandoned, ["t1"], "the third call ends the series: the run is ended as failed");
		await hang(h, "t1");
		assert.equal(h.abandoned.length, 1, "a new series starts after the work was ended");
		assert.ok(h.logged.some((line) => /kept timing out for 36 s/.test(line)));
	});

	it("a call that returns in between ends the series, so only unbroken timeouts end the work", async () => {
		let mode: "hang" | "ok" = "hang";
		const h = harness({ step: () => (mode === "hang" ? never() : Promise.resolve({ outcome: "waiting", reason: "run_failed" })) });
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
		const h = harness({ step: () => never(), windowSeconds: 60 });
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
		const h = harness({ step: () => (mode === "hang" ? never() : Promise.reject(new RangeError("no task"))) });
		await hang(h, "t1");
		await hang(h, "t1");
		mode = "fail";
		await assert.rejects(h.step("t1"), RangeError);
		mode = "hang";
		await hang(h, "t1");
		assert.equal(h.abandoned.length, 0);
	});

	it("an abandon that hangs or fails is logged and never stops the loop", async () => {
		const failing = harness({ step: () => never(), abandon: async () => { throw new Error("database away"); } });
		await hang(failing, "t1");
		await hang(failing, "t1");
		assert.deepEqual(await hang(failing, "t1"), { outcome: "waiting", reason: "step_timeout" });
		assert.ok(failing.logged.some((line) => /could not be ended: database away/.test(line)));

		const hung = harness({ step: () => never(), abandon: () => never() });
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
