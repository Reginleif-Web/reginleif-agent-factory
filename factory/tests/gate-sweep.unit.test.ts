// The gate sweep loop (control/gate-sweep.ts): a pass per interval, a failed pass does not end the loop, the abort ends it. The lifting itself
// (which gates, which keys stay, the wake rows) is tests/wake-causes.test.ts on a real database; here the repository and the timers are fakes,
// so no test waits on a clock.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createGateSweep, GATE_SWEEP_SECONDS } from "../control/gate-sweep.ts";
import type { RelayTimers } from "../control/outbox-relay.ts";

/** Timers whose `sleep` records the wait and returns at once; `onSleep` can end the run (abort) after a number of waits. */
const fakeTimers = (onSleep: (waits: number[]) => void): { timers: RelayTimers; waits: number[] } => {
	const waits: number[] = [];
	return {
		waits,
		timers: { every: () => () => undefined, sleep: async (ms) => { waits.push(ms); onSleep(waits); } },
	};
};

describe("the gate sweep loop", () => {
	test("a pass per interval until aborted; the interval defaults to the chosen constant", async () => {
		const abort = new AbortController();
		const passes: number[] = [];
		const { timers, waits } = fakeTimers((w) => { if (w.length === 3) abort.abort(); });
		const sweep = createGateSweep({ repo: { agents: { settleExpiredGates: async () => { passes.push(passes.length); return 0; } } }, timers, log: () => undefined });
		await sweep.run(abort.signal);
		assert.equal(passes.length, 3);
		assert.deepEqual(waits, [GATE_SWEEP_SECONDS * 1000, GATE_SWEEP_SECONDS * 1000, GATE_SWEEP_SECONDS * 1000]);
	});

	test("a pass that fails is reported and the next one still runs", async () => {
		const abort = new AbortController();
		const logged: string[] = [];
		let calls = 0;
		const { timers } = fakeTimers((w) => { if (w.length === 2) abort.abort(); });
		const sweep = createGateSweep({
			repo: { agents: { settleExpiredGates: async () => { calls += 1; if (calls === 1) throw new Error("database down"); return 2; } } },
			timers, intervalSeconds: 5, log: (message) => { logged.push(message); },
		});
		await sweep.run(abort.signal);
		assert.equal(calls, 2);
		assert.match(logged[0]!, /a pass failed.*database down/);
		assert.match(logged[1]!, /lifted 2 usage-limit gate/);
	});

	test("an abort before the first pass runs nothing", async () => {
		const abort = new AbortController();
		abort.abort();
		let calls = 0;
		const sweep = createGateSweep({ repo: { agents: { settleExpiredGates: async () => { calls += 1; return 0; } } }, timers: fakeTimers(() => undefined).timers });
		await sweep.run(abort.signal);
		assert.equal(calls, 0);
	});
});
