import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HOST_PROCESSES, identityFileOf, stderrFileOf, stopFileOf, STOP_FILE_POLL_MS, watchStopFile, type StopFilePorts } from "../deploy/process-contract.ts";

// The stop contract of the three host processes: a file `<root>/<name>.stop` that Rig writes and the process looks for. The timer and the
// file system are injected, so no test waits.
const fakePorts = (): { ports: StopFilePorts; files: Set<string>; tick: () => Promise<void>; timers: () => number; failReads: { on: boolean } } => {
	const files = new Set<string>();
	const failReads = { on: false };
	let handler: (() => void) | undefined;
	let timers = 0;
	const pending = new Set<Promise<unknown>>();
	return {
		files, failReads, timers: () => timers,
		ports: {
			exists: (path) => { const answer = failReads.on ? Promise.reject(new Error("EIO")) : Promise.resolve(files.has(path)); pending.add(answer.catch(() => undefined)); return answer; },
			every: (tick, ms) => { assert.equal(ms, STOP_FILE_POLL_MS); timers += 1; handler = tick; return () => { handler = undefined; timers -= 1; }; },
		},
		tick: async () => { handler?.(); await Promise.all([...pending]); await Promise.resolve(); await Promise.resolve(); },
	};
};

describe("the files of the host processes", () => {
	it("each process has its own identity, stop and stderr file under the root, named by the process", () => {
		assert.deepEqual([...HOST_PROCESSES], ["executor", "api", "control"]);
		assert.deepEqual(HOST_PROCESSES.map((name) => [identityFileOf("/r", name), stopFileOf("/r", name), stderrFileOf("/r", name)].map((path) => path.replaceAll("\\", "/"))), [
			["/r/executor.json", "/r/executor.stop", "/r/executor.stderr"],
			["/r/api.json", "/r/api.stop", "/r/api.stderr"],
			["/r/control.json", "/r/control.stop", "/r/control.stderr"],
		]);
	});
});

describe("watching the stop file", () => {
	it("calls the stop once when the file appears, not before, and then looks no more", async () => {
		const { ports, files, tick, timers } = fakePorts();
		let stops = 0;
		watchStopFile("/r/api.stop", () => { stops += 1; }, ports);
		await tick();
		assert.equal(stops, 0);
		files.add("/r/api.stop");
		await tick();
		assert.equal(stops, 1);
		assert.equal(timers(), 0, "the timer is gone");
		await tick();
		assert.equal(stops, 1);
	});

	it("a file that cannot be read this time is a look that found nothing; the next look finds it", async () => {
		const { ports, files, tick, failReads } = fakePorts();
		let stops = 0;
		watchStopFile("/r/control.stop", () => { stops += 1; }, ports);
		files.add("/r/control.stop");
		failReads.on = true;
		await tick();
		assert.equal(stops, 0);
		failReads.on = false;
		await tick();
		assert.equal(stops, 1);
	});

	it("stopping the watch means the stop is never called", async () => {
		const { ports, files, tick } = fakePorts();
		let stops = 0;
		const cancel = watchStopFile("/r/api.stop", () => { stops += 1; }, ports);
		cancel();
		files.add("/r/api.stop");
		await tick();
		assert.equal(stops, 0);
	});
});
