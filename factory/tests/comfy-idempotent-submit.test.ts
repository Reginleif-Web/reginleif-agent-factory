// A job is never queued twice (agent-adapters.md, GPU queue): ComfyUI itself accepts a repeated prompt id and queues it again, so the
// adapter asks /history and /queue by the id first. A fake ComfyUI counts every submit; the worker "restarts" at each stage of a job.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { derivedSeed } from "../adapters/comfyui/preset.ts";
import { stableId } from "../workflows/stable-id.ts";
import { makeHarness } from "./comfy-harness.ts";

const killedWorker = (): never => {
	throw new Error("the worker was killed (test)");
};

describe("comfy-idempotent-submit", () => {
	it("a job makes one prompt whose id is a uuid v5 of the execution, binds the whitelisted params, and keeps the loaded graph", async (t) => {
		const h = await makeHarness(t);
		const result = await h.run({ params: { prompt: "a green lamp", steps: 30 } });
		assert.equal(result.status, "succeeded");
		assert.equal(h.fake.submits.length, 1);
		const submitted = h.fake.submits[0]!;
		assert.equal(submitted.id, stableId("comfy-prompt", "exec-1", 0, 0));
		const graph = submitted.graph as Record<string, { inputs: Record<string, unknown> }>;
		assert.equal(graph["6"]?.inputs.text, "a green lamp");
		assert.equal(graph["3"]?.inputs.steps, 30);
		assert.equal(graph["3"]?.inputs.seed, derivedSeed("exec-1"));
		assert.equal(graph["4"]?.inputs.ckpt_name, "m.safetensors");
		// A second job of the same preset starts from the pinned graph, not from the first job's values.
		await h.run({ executionId: "exec-2", params: { prompt: "other" } });
		const second = h.fake.submits[1]!.graph as Record<string, { inputs: Record<string, unknown> }>;
		assert.equal(second["3"]?.inputs.steps, 20, "the default of the whitelist, not the 30 of the first job");
	});

	it("the facts of a made file are read from the file: type, size, hash, seed; the preview of a non-output node is never taken", async (t) => {
		const h = await makeHarness(t);
		h.fake.outcomes.push({ kind: "ok", width: 640, height: 480 });
		const result = await h.run();
		assert.equal(result.outputs.length, 1);
		const out = result.outputs[0]!;
		assert.deepEqual({ mime: out.mime, width: out.width, height: out.height, seed: out.seed }, { mime: "image/png", width: 640, height: 480, seed: derivedSeed("exec-1") });
		assert.match(out.sha256, /^[0-9a-f]{64}$/u);
		assert.equal(out.name, "image-1-1.png");
		assert.deepEqual([...new Set(h.beats.map((beat) => beat.promptId))], [stableId("comfy-prompt", "exec-1", 0, 0)], "every heartbeat names the prompt");
	});

	it("a worker restart while the job runs attaches to it: ComfyUI was asked once", async (t) => {
		const h = await makeHarness(t);
		h.fake.outcomes.push({ kind: "ok", runMs: 5000 });
		await assert.rejects(h.run({}, { heartbeat: killedWorker }), /killed/u);
		assert.equal(h.fake.submits.length, 1);
		const result = await h.run();
		assert.equal(result.status, "succeeded");
		assert.equal(h.fake.submits.length, 1, "the second call found the running prompt and attached");
	});

	it("a worker restart after the job finished collects it without submitting", async (t) => {
		const h = await makeHarness(t);
		await assert.rejects(h.run({}, { heartbeat: killedWorker }), /killed/u);
		h.fake.timeMs += 60_000;
		h.fake.advance();
		assert.deepEqual(h.fake.queueIds(), { running: [], pending: [] });
		const result = await h.run();
		assert.equal(result.status, "succeeded");
		assert.equal(result.outputs.length, 1);
		assert.equal(h.fake.submits.length, 1);
	});

	it("a worker restart while the job waits behind the owner's job attaches to the pending prompt", async (t) => {
		const h = await makeHarness(t);
		h.fake.addForeign("11111111-1111-4111-8111-111111111111", { kind: "ok", runMs: 5000 });
		await assert.rejects(h.run({}, { heartbeat: killedWorker }), /killed/u);
		assert.deepEqual(h.fake.queueIds().pending, [stableId("comfy-prompt", "exec-1", 0, 0)]);
		const result = await h.run();
		assert.equal(result.status, "succeeded");
		assert.equal(h.fake.submits.length, 1);
		assert.ok(result.usage.waitSeconds >= 5, `the queue time is waitSeconds, got ${result.usage.waitSeconds}`);
	});

	it("a prompt that is absent everywhere (ComfyUI restarted, its memory gone) is submitted again, once", async (t) => {
		const h = await makeHarness(t);
		h.fake.outcomes.push({ kind: "ok", runMs: 5000 }, { kind: "ok" });
		await assert.rejects(h.run({}, { heartbeat: killedWorker }), /killed/u);
		h.fake.restart();
		const result = await h.run();
		assert.equal(result.status, "succeeded");
		assert.equal(h.fake.submits.length, 2);
		assert.equal(h.fake.submits[0]!.id, h.fake.submits[1]!.id, "the same prompt id");
	});

	it("a prompt that vanishes while it is watched is sent again once, and a second vanishing is `died` with its reason", async (t) => {
		const h = await makeHarness(t);
		h.fake.outcomes.push({ kind: "hold" }, { kind: "hold" });
		h.fake.onSleep = () => h.fake.restart();
		const result = await h.run();
		assert.equal(result.status, "died");
		assert.match(result.reason ?? "", /vanished/u);
		assert.equal(h.fake.submits.length, 2);
	});

	it("count 2 makes two prompts with their own ids and seeds, and a repeat of the whole job asks for nothing new", async (t) => {
		const h = await makeHarness(t);
		const first = await h.run({ count: 2 });
		assert.equal(first.outputs.length, 2);
		assert.deepEqual(first.outputs.map((out) => out.seed), [derivedSeed("exec-1"), derivedSeed("exec-1") + 1]);
		assert.equal(new Set(h.fake.submits.map((item) => item.id)).size, 2);
		const again = await h.run({ count: 2 });
		assert.deepEqual(again.outputs.map((out) => out.sha256), first.outputs.map((out) => out.sha256));
		assert.equal(h.fake.submits.length, 2);
	});

	it("a seed the task gives is used for the first image and counted up from there", async (t) => {
		const h = await makeHarness(t);
		const result = await h.run({ count: 2, params: { prompt: "x", seed: 1234 } });
		assert.deepEqual(result.outputs.map((out) => out.seed), [1234, 1235]);
	});
});
