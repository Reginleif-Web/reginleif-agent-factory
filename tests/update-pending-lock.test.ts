import { describe, expect, test } from "bun:test";
import type { ProgressEvent } from "../src/output.js";

import { updateRig } from "../src/commands/update.js";
import { ok } from "../src/result.js";
import { createMemoryRuntime } from "./fakes/memory-runtime.js";
import { messagesFor } from "../src/messages";

const TEST_MESSAGES = messagesFor("en");

const LOCK_PATH = "/home/test/.raf/rig.lock";
const HOLDER_PID = 4242;
const HOLDER_START = 777;
const OWN_PID = 1;
const OWN_START = 2;
const POLL_INTERVAL_MS = 1;

describe("rig update --pending and the lock", () => {
	test("exits at once without waiting when another command holds the lock", async () => {
		const harness = createMemoryRuntime();
		harness.fs.seed(LOCK_PATH, JSON.stringify({ pid: HOLDER_PID, startTime: HOLDER_START }));
		let sleeps = 0;
		harness.runtime.lock = {
			fs: harness.fs,
			dataRoot: "/home/test/.raf",
			process: { pid: OWN_PID, startTime: async () => ok(OWN_START), ownerStartTime: async () => ok(HOLDER_START) },
			clock: { sleep: async () => { sleeps += 1; throw new Error("--pending must not wait for the lock"); }, now: () => Date.now() },
			messages: TEST_MESSAGES,
			pollIntervalMs: POLL_INTERVAL_MS,
		};
		const progress: ProgressEvent[] = [];

		const result = await updateRig(harness.runtime, true, (event) => progress.push(event));

		expect(result).toEqual({ ok: true, value: { mode: "pending", outcome: "deferred" } });
		expect(sleeps).toBe(0);
		expect(progress).toEqual([]);
		expect(harness.fs.files.get(LOCK_PATH)).toContain(`"pid":${HOLDER_PID}`);
	});
});
