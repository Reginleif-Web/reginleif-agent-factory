import { expect, test } from "bun:test";

import { removeWithRetry, RUNNER_GONE_BOUND_MS } from "./helpers/isolated-home.js";

// A fake clock: sleeping moves the time, nothing waits for real.
const clockOf = () => {
	let time = 0;
	return { now: () => time, sleep: async (ms: number) => { time += ms; } };
};
const failure = (code: string): Error => Object.assign(new Error(code), { code });

test("a removal refused for a moment by a handle that is about to close is retried until it works", async () => {
	const clock = clockOf();
	let calls = 0;
	await removeWithRetry("home", async () => { calls += 1; if (calls < 5) throw failure("EBUSY"); }, clock);
	expect(calls).toBe(5);
});

test("a handle that is never released fails at the bound with its own error", async () => {
	const clock = clockOf();
	await expect(removeWithRetry("home", async () => { throw failure("EBUSY"); }, clock)).rejects.toThrow("EBUSY");
	expect(clock.now()).toBeGreaterThanOrEqual(RUNNER_GONE_BOUND_MS);
});

test("an error that is not a held file is never retried", async () => {
	const clock = clockOf();
	let calls = 0;
	await expect(removeWithRetry("home", async () => { calls += 1; throw failure("EACCES"); }, clock)).rejects.toThrow("EACCES");
	expect(calls).toBe(1);
});
