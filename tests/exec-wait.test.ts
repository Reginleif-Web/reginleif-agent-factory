import { expect, test } from "bun:test";

import { describeWait, type RunObservation, waitForRunText } from "./helpers/exec-wait.js";

// A fake clock: sleeping moves the time, nothing waits for real.
const clockOf = () => {
	let time = 0;
	return { now: () => time, sleep: async (ms: number) => { time += ms; } };
};

const running = (text: string): RunObservation => ({ state: "running", text, end: undefined });

test("a start slower than the old fixed bound is waited for while the run is running", async () => {
	const clock = clockOf();
	const outcome = await waitForRunText({ ...clock, observe: async () => running(clock.now() >= 100_000 ? "started\n" : "") }, "started", 600_000, 25);
	expect(outcome.kind).toBe("found");
	expect(clock.now()).toBeGreaterThanOrEqual(100_000);
});

test("a run that left running without printing ends the wait at once with its recorded end", async () => {
	const clock = clockOf();
	const end = { kind: "exit", code: 1, reason: "boom" };
	const outcome = await waitForRunText({ ...clock, observe: async () => ({ state: "ended", text: "", end }) }, "started", 600_000, 25);
	expect(outcome.kind).toBe("ended");
	expect(clock.now()).toBe(0);
	expect(describeWait("started", 600_000, outcome)).toContain("\"reason\":\"boom\"");
});

test("text printed by a run that has also ended is found, not reported as an end", async () => {
	const clock = clockOf();
	const outcome = await waitForRunText({ ...clock, observe: async () => ({ state: "ended", text: "started\n", end: { kind: "exit", code: 0 } }) }, "started", 1_000, 25);
	expect(outcome.kind).toBe("found");
});

test("a hung start stops at the bound and says it was still running", async () => {
	const clock = clockOf();
	const outcome = await waitForRunText({ ...clock, observe: async () => running("") }, "started", 1_000, 25);
	expect(outcome.kind).toBe("bound");
	expect(clock.now()).toBeGreaterThanOrEqual(1_000);
	expect(describeWait("started", 1_000, outcome)).toContain("still running after 1000 ms");
});
