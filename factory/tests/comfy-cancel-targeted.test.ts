// A cancel reaches the factory's own prompt and nothing else: ComfyUI's `POST /interrupt` without an id stops whatever runs, which may
// be the owner's own job from the ComfyUI page. The fake has such a global interrupt (and records every call), and an owner's job in
// the queue; the owner's job must be untouched whichever way ours ends.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stableId } from "../workflows/stable-id.ts";
import { makeHarness } from "./comfy-harness.ts";

const OWNER = "22222222-2222-4222-8222-222222222222";
const OURS = stableId("comfy-prompt", "exec-1", 0, 0);

describe("comfy-cancel-targeted", () => {
	it("a cancel of the server while our job waits behind the owner's running job removes only ours", async (t) => {
		const h = await makeHarness(t);
		h.fake.addForeign(OWNER, { kind: "hold" });
		const controller = new AbortController();
		h.fake.onSleep = () => controller.abort(new Error("cancelled by the server (test)"));
		await assert.rejects(h.run({}, { signal: controller.signal }), /cancelled by the server/u);
		assert.deepEqual(h.fake.cancels, [OURS]);
		assert.deepEqual(h.fake.interrupts, [], "no interrupt call of any kind");
		assert.deepEqual(h.fake.queueIds(), { running: [OWNER], pending: [] }, "the owner's job still runs; ours is gone");
		assert.deepEqual(h.fake.interrupted, []);
	});

	it("a job over its time limit is cancelled by its id while the owner's job queued behind it is left alone", async (t) => {
		const h = await makeHarness(t);
		h.fake.outcomes.push({ kind: "hold" });
		let ownerQueued = false;
		h.fake.onSleep = () => {
			if (!ownerQueued) h.fake.addForeign(OWNER, { kind: "hold" });
			ownerQueued = true;
		};
		const result = await h.run({ maxSeconds: 5 });
		assert.equal(result.status, "died");
		assert.match(result.reason ?? "", /time limit of 5 s/u);
		assert.deepEqual(h.fake.cancels, [OURS]);
		assert.deepEqual(h.fake.interrupts, []);
		assert.deepEqual(h.fake.interrupted, [OURS], "only our prompt was interrupted");
		assert.deepEqual(h.fake.queueIds().running, [OWNER], "the owner's job went on to run");
	});

	it("the time limit counts from the moment our job starts: waiting behind the owner's job is waitSeconds, not running time", async (t) => {
		const h = await makeHarness(t);
		h.fake.addForeign(OWNER, { kind: "ok", runMs: 100_000 });
		h.fake.outcomes.push({ kind: "ok", runMs: 2000 });
		const result = await h.run({ maxSeconds: 10 });
		assert.equal(result.status, "succeeded", result.reason);
		assert.ok(result.usage.waitSeconds >= 100, `waited ${result.usage.waitSeconds} s`);
		assert.ok(result.usage.gpuSeconds >= 2 && result.usage.gpuSeconds < 10, `ran ${result.usage.gpuSeconds} s`);
		assert.deepEqual(h.fake.cancels, []);
	});

	it("the client has no way to interrupt without an id, and a cancel takes only a prompt id", async (t) => {
		const h = await makeHarness(t);
		assert.equal("interrupt" in h.client, false);
		await assert.rejects(h.client.cancel("all"), /not a prompt id/u);
		await assert.rejects(h.client.cancel("../queue"), /not a prompt id/u);
		assert.deepEqual(h.fake.cancels, []);
	});
});
