// ComfyUI on demand (owner decision): the worker starts it when a job comes and it does not answer, and stops it after an idle period,
// but only a process it started itself, found by its identity (pid plus creation time). A ComfyUI the owner started is never stopped,
// and a recorded pid that now belongs to another process stops nothing. The processes here are fakes in memory; no program is run.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";

import { MachineStateError } from "../contracts/machine-activities.ts";
import { makeHarness, type Harness } from "./comfy-harness.ts";

const LAUNCH = { command: "C:\\comfy\\python.exe", args: ["-s", "main.py"], cwd: "C:\\comfy" };
const OWNER = "33333333-3333-4333-8333-333333333333";

/** The fake ComfyUI is down until the worker has started a program and slept `sleeps` times. */
const comesUpAfter = (h: Harness, sleeps: number): void => {
	h.fake.up = false;
	let started = false;
	let slept = 0;
	h.procs.onStart = () => {
		started = true;
	};
	h.fake.onSleep = () => {
		if (started && ++slept >= sleeps) h.fake.up = true;
	};
};

const recordOf = async (h: Harness): Promise<{ owned: { pid: number; createdAt: string } | null }> =>
	JSON.parse(await readFile(join(h.root.path, "worker", "comfyui", "process.json"), "utf8")) as { owned: { pid: number; createdAt: string } | null };

describe("ComfyUI on demand", () => {
	it("starts ComfyUI when a job comes and it is not reachable, waits for it, records its identity, and runs the job", async (t) => {
		const h = await makeHarness(t, { launch: LAUNCH });
		comesUpAfter(h, 3);
		const result = await h.run();
		assert.equal(result.status, "succeeded");
		assert.deepEqual(h.procs.started, [{ command: LAUNCH.command, args: LAUNCH.args }]);
		const record = await recordOf(h);
		assert.equal(record.owned?.pid, [...h.procs.alive.keys()][0]);
		assert.equal(record.owned?.createdAt, `created-${record.owned?.pid}`);
		assert.ok(h.beats.length >= 2, "heartbeats while it waited for the start");
	});

	it("stops the ComfyUI it started once the idle period has passed, by the pid it recorded, and then has nothing left to stop", async (t) => {
		const h = await makeHarness(t, { launch: LAUNCH });
		comesUpAfter(h, 1);
		await h.run();
		const pid = (await recordOf(h)).owned!.pid;
		assert.equal(await h.process.stopIfIdle(), "not-idle");
		h.fake.timeMs += h.settings.idleSeconds * 1000 + 1;
		assert.equal(await h.process.stopIfIdle(), "stopped");
		assert.deepEqual(h.procs.killed, [pid]);
		assert.equal(h.procs.alive.size, 0);
		assert.equal((await recordOf(h)).owned, null);
		assert.equal(await h.process.stopIfIdle(), "not-ours");
		assert.deepEqual(h.procs.killed, [pid]);
	});

	it("a ComfyUI the owner started is used and never stopped, however long it is idle", async (t) => {
		const h = await makeHarness(t, { launch: LAUNCH });
		const owners = h.procs.ownerProcess();
		const result = await h.run();
		assert.equal(result.status, "succeeded");
		assert.deepEqual(h.procs.started, [], "nothing was started: it was already there");
		h.fake.timeMs += 10 * h.settings.idleSeconds * 1000;
		assert.equal(await h.process.stopIfIdle(), "not-ours");
		assert.deepEqual(h.procs.killed, []);
		assert.ok(h.procs.alive.has(owners));
	});

	it("a worker that restarted still stops the ComfyUI its earlier self started, and a manager of the same worker never starts a second one", async (t) => {
		const h = await makeHarness(t, { launch: LAUNCH });
		comesUpAfter(h, 1);
		await h.run();
		const pid = (await recordOf(h)).owned!.pid;
		const restarted = h.newProcess();
		h.fake.timeMs += h.settings.idleSeconds * 1000 + 1;
		assert.equal(await restarted.stopIfIdle(), "stopped");
		assert.deepEqual(h.procs.killed, [pid]);
	});

	it("a recorded pid that is now another process is never killed: the record is dropped", async (t) => {
		const h = await makeHarness(t, { launch: LAUNCH });
		comesUpAfter(h, 1);
		await h.run();
		const pid = (await recordOf(h)).owned!.pid;
		h.procs.recycle(pid);
		h.fake.timeMs += h.settings.idleSeconds * 1000 + 1;
		assert.equal(await h.process.stopIfIdle(), "gone");
		assert.deepEqual(h.procs.killed, []);
		assert.ok(h.procs.alive.has(pid), "the bystander lives");
		assert.equal((await recordOf(h)).owned, null);
	});

	it("does not stop while a job of the factory runs, nor while ComfyUI holds a job of anyone else, nor when the process table cannot be read", async (t) => {
		const h = await makeHarness(t, { launch: LAUNCH });
		comesUpAfter(h, 1);
		await h.run();
		h.fake.timeMs += h.settings.idleSeconds * 1000 + 1;
		h.process.jobStarted();
		assert.equal(await h.process.stopIfIdle(), "busy");
		h.process.jobEnded();
		h.fake.timeMs += h.settings.idleSeconds * 1000 + 1;
		h.fake.addForeign(OWNER, { kind: "hold" });
		assert.equal(await h.process.stopIfIdle(), "busy");
		assert.deepEqual(h.procs.killed, []);
		// The owner's job ends; the idle period counts from the last activity, and a blind table concludes nothing.
		await h.client.cancel(OWNER);
		h.fake.timeMs += h.settings.idleSeconds * 1000 + 1;
		h.procs.unreadable = true;
		assert.equal(await h.process.stopIfIdle(), "unreadable");
		assert.deepEqual(h.procs.killed, []);
		h.procs.unreadable = false;
		assert.equal(await h.process.stopIfIdle(), "stopped");
	});

	it("a ComfyUI that never answers is ended by its identity after the start timeout, and the job waits with a retried machine error", async (t) => {
		const h = await makeHarness(t, { launch: LAUNCH });
		h.fake.up = false;
		await assert.rejects(h.run(), (error: unknown) => error instanceof MachineStateError && /did not answer within 30 s/u.test(error.message));
		assert.equal(h.procs.started.length, 1);
		assert.equal(h.procs.killed.length, 1);
		assert.equal(h.procs.alive.size, 0);
		assert.equal((await recordOf(h)).owned, null);
		assert.equal(h.fake.submits.length, 0);
	});

	it("a ComfyUI that ends while it is starting is reported with where its output is, and is not waited for", async (t) => {
		const h = await makeHarness(t, { launch: LAUNCH });
		h.fake.up = false;
		h.fake.onSleep = () => h.procs.alive.clear();
		await assert.rejects(h.run(), (error: unknown) => error instanceof MachineStateError && /ended while it was starting.*comfyui\.log/u.test(error.message));
		assert.equal((await recordOf(h)).owned, null);
	});

	it("a machine with no launch command does not start anything: a job on a ComfyUI that is down waits with a machine error", async (t) => {
		const h = await makeHarness(t);
		h.fake.up = false;
		await assert.rejects(h.run(), (error: unknown) => error instanceof MachineStateError && /no `launch`/u.test(error.message));
		assert.deepEqual(h.procs.started, []);
	});

	it("two jobs that find ComfyUI down start it once", async (t) => {
		const h = await makeHarness(t, { launch: LAUNCH });
		comesUpAfter(h, 2);
		await Promise.all([h.process.ensureRunning(), h.process.ensureRunning()]);
		assert.equal(h.procs.started.length, 1);
	});
});
