import type { LockDependencies } from "../src/lock.js";

import { describe, expect, test } from "bun:test";
import { createRealRuntime } from "../src/commands/real-runtime.js";
import { acquireLock, tryAcquireLock } from "../src/lock.js";
import { err, ok } from "../src/result.js";
import { messagesFor } from "../src/messages";
import { MemoryFileSystem } from "./fakes/memory-runtime.js";
import { withIsolatedHome } from "./helpers/isolated-home.js";

// Every raf command used to ask the system for its own start time before it did anything (on Windows a PowerShell start, about a third
// of a second), though only the lock records it. `raf exec list`, `raf exec start` and the runner that `raf exec start` launches never take
// the lock, and the chief engineer's start runs all three inside a local activity, so the question is asked when the lock is taken.
const HOME = "/home/test";
const LOCK_PATH = "/home/test/.raf/rig.lock";
const OWN_PID = 31;
const OWN_START = 4_040;

const dependencies = (fs: MemoryFileSystem, startTime: LockDependencies["process"]["startTime"]): LockDependencies => ({
	fs,
	dataRoot: `${HOME}/.raf`,
	process: { pid: OWN_PID, startTime, ownerStartTime: async () => ok(null) },
	clock: { sleep: async () => undefined, now: () => 0 },
	messages: messagesFor("en"),
	pollIntervalMs: 1,
});

describe("the process's own start time", () => {
	test("is read when the lock is taken, once, and written into the lock", async () => {
		const fs = new MemoryFileSystem();
		let asked = 0;
		const deps = dependencies(fs, async () => { asked += 1; return ok(OWN_START); });
		expect(asked).toBe(0);
		const held = await acquireLock(deps, () => undefined);
		expect(held.ok).toBe(true);
		expect(asked).toBe(1);
		expect(JSON.parse(fs.files.get(LOCK_PATH) as string)).toMatchObject({ pid: OWN_PID, startTime: OWN_START });
	});

	test("a start time that cannot be read refuses the lock with that reason and writes no lock", async () => {
		const fs = new MemoryFileSystem();
		const deps = dependencies(fs, async () => err("the start time is unknown"));
		const blocking = await acquireLock(deps, () => undefined);
		expect(blocking.ok).toBe(false);
		expect(blocking.ok ? "" : blocking.error).toContain("the start time is unknown");
		const trying = await tryAcquireLock(deps);
		expect(trying.ok).toBe(false);
		expect(fs.files.has(LOCK_PATH)).toBe(false);
	});

	test("the real runtime reads it on the first question only, and gives the same answer after", async () => {
		await withIsolatedHome("raf-start-time-", async () => {
			const made = await createRealRuntime();
			if (!made.ok) throw new Error(made.error);
			const first = await made.value.lock.process.startTime();
			const second = await made.value.lock.process.startTime();
			expect(first.ok).toBe(true);
			expect(second).toEqual(first);
			const viaOwner = await made.value.lock.process.ownerStartTime(made.value.lock.process.pid);
			expect(viaOwner).toEqual(first);
		});
	});
});
