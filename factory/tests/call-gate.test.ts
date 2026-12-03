// The call gate bounds how many calls run at once (deploy/call-gate.ts), without timers: each call is held open by a promise the test settles.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCallGate } from "../deploy/call-gate.ts";
import { VERIFY_MAX_PARALLEL_EXECS } from "../deploy/verify-init.ts";
import { PEAK_LIVE_PER_FILE } from "./suite-limits.ts";

type Held = { started: boolean; finish: (value: number) => void; fail: (error: Error) => void; done: Promise<number> };

const holdAll = (gate: ReturnType<typeof createCallGate>, count: number, counters: { running: number; peak: number }): Held[] =>
	Array.from({ length: count }, () => {
		const held = { started: false } as Held;
		held.done = gate(() => new Promise<number>((resolve, reject) => {
			held.started = true;
			counters.running += 1;
			counters.peak = Math.max(counters.peak, counters.running);
			held.finish = (value) => { counters.running -= 1; resolve(value); };
			held.fail = (error) => { counters.running -= 1; reject(error); };
		}));
		return held;
	});

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("createCallGate", () => {
	it("never runs more than the limit at once, starts the waiting calls in the order they asked, and returns each result", async () => {
		const counters = { running: 0, peak: 0 };
		const held = holdAll(createCallGate(3), 8, counters);
		await turn();
		assert.deepEqual(held.map((call) => call.started), [true, true, true, false, false, false, false, false]);
		held[1]!.finish(11);
		await turn();
		assert.deepEqual(held.map((call) => call.started), [true, true, true, true, false, false, false, false], "the first waiter takes the freed slot");
		const finished = new Set<number>([1]);
		while (finished.size < held.length) {
			await turn();
			held.forEach((call, index) => { if (call.started && !finished.has(index)) { finished.add(index); call.finish(index); } });
		}
		assert.equal(counters.peak, 3);
		assert.deepEqual(await Promise.all(held.map((call) => call.done)), [0, 11, 2, 3, 4, 5, 6, 7]);
	});

	it("frees the slot when a call fails, and passes the failure on", async () => {
		const counters = { running: 0, peak: 0 };
		const held = holdAll(createCallGate(1), 2, counters);
		await turn();
		assert.equal(held[1]!.started, false);
		held[0]!.fail(new Error("first failed"));
		await assert.rejects(held[0]!.done, /first failed/u);
		await turn();
		assert.equal(held[1]!.started, true, "the next call runs after a failure");
		held[1]!.finish(5);
		assert.equal(await held[1]!.done, 5);
	});

	it("refuses a limit that is not a positive integer", () => {
		for (const limit of [0, -1, 1.5, Number.NaN]) assert.throws(() => createCallGate(limit), RangeError);
	});
});

describe("verify-init's own bound", () => {
	it("leaves room under the run guard's per-file peak for the file's own process and other starts", () => {
		assert.ok(VERIFY_MAX_PARALLEL_EXECS < PEAK_LIVE_PER_FILE);
	});
});
