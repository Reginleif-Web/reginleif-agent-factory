import { describe, expect, test } from "bun:test";

import type { ProcessRow } from "../src/hidden-process.js";

import { createGuard, readProcessTableAsync } from "../src/hidden-process.js";

// The periodic guard check runs inside the test runner. Its table read must not hold the runner's event loop: on a loaded machine one
// read takes seconds, and the timers of the tests running at that moment (5 s each) then fire late and fail.

const LIMITS = { maxNewConsoleWindows: 3, maxLiveStarted: 8 };

const manual = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
	let resolve: (value: T) => void = () => undefined;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
};

describe("process guard: the table read does not hold the event loop", () => {
	test("a timer queued while the table is being read runs before the read ends", async () => {
		const table = manual<ProcessRow[]>();
		const events: string[] = [];
		const guard = createGuard({ table: () => table.promise, ledger: () => [], now: () => 0, onViolation: () => undefined }, LIMITS, 1, () => () => undefined);

		const checking = guard.check();
		await new Promise<void>((resolve) => setTimeout(() => { events.push("timer"); resolve(); }, 0));
		table.resolve([]);
		await checking;
		events.push("checked");

		expect(events).toEqual(["timer", "checked"]);
	});

	test("a tick that comes while a read is under way starts no second read", async () => {
		const table = manual<ProcessRow[]>();
		let reads = 0;
		const guard = createGuard({ table: () => { reads += 1; return table.promise; }, ledger: () => [], now: () => 0, onViolation: () => undefined }, LIMITS, 1, () => () => undefined);

		const first = guard.check();
		const second = await guard.check();
		table.resolve([]);
		await first;
		await guard.check();

		expect(second).toBeNull();
		expect(reads).toBe(2);
	});

	test("the real table lists this process", async () => {
		const rows = await readProcessTableAsync();

		expect(rows.some((row) => row.pid === process.pid)).toBe(true);
	}, 60_000);
});
