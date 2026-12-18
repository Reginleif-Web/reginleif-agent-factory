// Out of GPU memory is the `resource` class: the machine has no room right now, so the activity fails with a retried error (not an
// answer, which is stored under the job key and would never be tried again, and not an agent attempt), and the retry uses a new
// prompt id. Every other end of a job is an answer that says why. A task's parameters are checked against the preset's whitelist.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ActivityError, ERROR_CLASS_OF, MACHINE_CONTRACTS } from "../contracts/machine-activities.ts";
import { asTemporalFailure } from "../worker/activities/wrap.ts";
import { MACHINE_NON_RETRYABLE } from "../workflows/task-lifecycle.ts";
import { stableId } from "../workflows/stable-id.ts";
import { makeHarness } from "./comfy-harness.ts";

describe("comfy-resource", () => {
	it("an out-of-memory end is the retried error ResourceExhausted, and the retry makes a new prompt", async (t) => {
		const h = await makeHarness(t);
		h.fake.outcomes.push({ kind: "oom" }, { kind: "ok" });
		await assert.rejects(h.run(), (error: unknown) => error instanceof ActivityError && error.kind === "ResourceExhausted" && error.errorClass === "resource" && /out of GPU memory/u.test(error.message));
		assert.equal(h.fake.submits.length, 1);
		const result = await h.run();
		assert.equal(result.status, "succeeded");
		assert.deepEqual(h.fake.submits.map((item) => item.id), [stableId("comfy-prompt", "exec-1", 0, 0), stableId("comfy-prompt", "exec-1", 0, 1)]);
	});

	it("the class is defined in the error mapping: RunGpuJob lists it, Temporal retries it, and no lifecycle list makes it non-retryable", () => {
		assert.equal(ERROR_CLASS_OF.ResourceExhausted, "resource");
		assert.ok(MACHINE_CONTRACTS.RunGpuJob.errors.includes("ResourceExhausted"));
		const failure = asTemporalFailure(new ActivityError("ResourceExhausted", "no room")) as { nonRetryable: boolean; type: string };
		assert.equal(failure.nonRetryable, false);
		assert.equal(MACHINE_NON_RETRYABLE.includes(failure.type), false);
	});

	it("any other error of ComfyUI is an answer `failed` with ComfyUI's own words, kept for a repeat of the call", async (t) => {
		const h = await makeHarness(t);
		h.fake.outcomes.push({ kind: "error", message: "node 3 failed: shapes do not match" });
		const result = await h.run();
		assert.equal(result.status, "failed");
		assert.deepEqual(result.outputs, []);
		assert.match(result.reason ?? "", /shapes do not match/u);
		assert.equal((await h.run()).status, "failed");
		assert.equal(h.fake.submits.length, 1, "a failure of the graph is not tried again behind the caller's back");
	});

	it("a job interrupted in ComfyUI by someone else is `failed` with that reason, not a retry", async (t) => {
		const h = await makeHarness(t);
		h.fake.outcomes.push({ kind: "hold" });
		let interrupted = false;
		h.fake.onSleep = () => {
			if (!interrupted) void h.client.cancel(stableId("comfy-prompt", "exec-1", 0, 0));
			interrupted = true;
		};
		const result = await h.run();
		assert.equal(result.status, "failed");
		assert.match(result.reason ?? "", /interrupted/u);
	});

	it("a ComfyUI that stops answering while the job is watched is `died` after the unreachable bound", async (t) => {
		const h = await makeHarness(t);
		h.fake.outcomes.push({ kind: "hold" });
		h.fake.onSleep = () => {
			h.fake.up = false;
		};
		const result = await h.run();
		assert.equal(result.status, "died");
		assert.match(result.reason ?? "", /stopped answering for more than 5 s/u);
	});

	it("a task's parameters must fit the preset's whitelist: each refusal is a non-retried ValidationError and ComfyUI is not asked", async (t) => {
		const h = await makeHarness(t);
		const refused: [string, Parameters<typeof h.job>[0], RegExp][] = [
			["a name outside the whitelist", { params: { prompt: "x", sampler: "euler" } }, /sampler is not in the whitelist/u],
			["a graph smuggled in as a parameter", { params: { prompt: "x", graph: "{}" } }, /graph is not in the whitelist/u],
			["a missing required parameter", { params: { steps: 10 } }, /prompt is required/u],
			["a number out of range", { params: { prompt: "x", steps: 500 } }, /steps must be from 1 to 50/u],
			["a fraction where a whole number is wanted", { params: { prompt: "x", steps: 2.5 } }, /steps must be a whole number/u],
			["a wrong type", { params: { prompt: 7 } }, /prompt must be text/u],
			["a text over its length", { params: { prompt: "x".repeat(201) } }, /longer than 200/u],
			["a seed that is not a whole number", { params: { prompt: "x", seed: -1 } }, /seed must be a whole number/u],
			["more images than the preset allows", { count: 17 }, /allows/u],
			["a preset the machine does not have", { presetId: "missing" }, /no preset missing/u],
		];
		for (const [what, patch, message] of refused) {
			await assert.rejects(h.run(patch), (error: unknown) => error instanceof ActivityError && error.kind === "ValidationError" && error.retryable === false && message.test(error.message), what);
		}
		assert.equal(h.fake.submits.length, 0);
	});
});
