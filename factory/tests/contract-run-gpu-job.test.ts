// The machine contract at version 5: RunGpuJob names a preset of the machine and its parameters, and answers with the files it made;
// every other activity still takes the input of version 4 (a server one release behind), because the contract range is the current
// version and the one before it (contracts/contract-range.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { CONTRACT_VERSION } from "../contracts/contract-version.ts";
import { MACHINE_ACTIVITY_NAMES, MACHINE_CONTRACTS, SAMPLE_INPUTS, SAMPLE_OUTPUTS } from "../contracts/machine-activities.ts";

const job = { contractVersion: 5, jobKey: "gpu-1", executionId: "exec-1", presetId: "txt2img-basic", params: { prompt: "a lamp", steps: 20, upscale: false }, count: 2, maxSeconds: 600 };
const output = { sha256: "a".repeat(64), size: 1234, mime: "image/png", width: 512, height: 768, seed: 42 };

test("the contract version is 5", () => {
	assert.equal(CONTRACT_VERSION, 5);
});

test("RunGpuJob input: preset, whitelisted params, count and time limit; a version 4 input and unknown fields are refused", () => {
	const input = MACHINE_CONTRACTS.RunGpuJob.input;
	assert.equal(input.safeParse(job).success, true);
	assert.equal(input.safeParse(SAMPLE_INPUTS.RunGpuJob).success, true);
	for (const [what, bad] of Object.entries({
		"a version 4 input": { contractVersion: 4, jobKey: "gpu-1", executionId: "exec-1" },
		"no preset": { ...job, presetId: undefined },
		"an empty preset": { ...job, presetId: "" },
		"a nested param": { ...job, params: { graph: { nodes: [] } } },
		"a list param": { ...job, params: { sizes: [1, 2] } },
		"count 0": { ...job, count: 0 },
		"a fractional count": { ...job, count: 1.5 },
		"no time limit": { ...job, maxSeconds: undefined },
		"a zero time limit": { ...job, maxSeconds: 0 },
		"an unknown field": { ...job, workflow: "{}" },
	})) assert.equal(input.safeParse(bad).success, false, what);
});

test("RunGpuJob output: succeeded, failed or died, the outputs with their facts, and the usage", () => {
	const out = MACHINE_CONTRACTS.RunGpuJob.output;
	const usage = { gpuSeconds: 12.5, waitSeconds: 3 };
	assert.equal(out.safeParse({ status: "succeeded", outputs: [{ name: "1.png", ...output }], usage }).success, true);
	assert.equal(out.safeParse({ status: "failed", outputs: [], usage }).success, true);
	assert.equal(out.safeParse({ status: "died", outputs: [], usage }).success, true);
	assert.equal(out.safeParse(SAMPLE_OUTPUTS.RunGpuJob).success, true);
	for (const [what, bad] of Object.entries({
		"the version 4 answer": { status: "succeeded", outputRef: "out-1" },
		"an unknown status": { status: "unclear", outputs: [], usage },
		"no usage": { status: "succeeded", outputs: [] },
		"a negative usage": { status: "succeeded", outputs: [], usage: { gpuSeconds: -1, waitSeconds: 0 } },
		"an output with no name": { status: "succeeded", outputs: [output], usage },
		"a short hash": { status: "succeeded", outputs: [{ name: "1.png", ...output, sha256: "abc" }], usage },
		"a missing seed": { status: "succeeded", outputs: [{ name: "1.png", ...output, seed: undefined }], usage },
		"a zero width": { status: "succeeded", outputs: [{ name: "1.png", ...output, width: 0 }], usage },
	})) assert.equal(out.safeParse(bad).success, false, what);
});

test("the other activities take an input of version 4 as well as 5", () => {
	for (const name of MACHINE_ACTIVITY_NAMES) {
		if (name === "RunGpuJob") continue;
		const schema = MACHINE_CONTRACTS[name].input;
		for (const contractVersion of [CONTRACT_VERSION, CONTRACT_VERSION - 1]) assert.equal(schema.safeParse({ ...SAMPLE_INPUTS[name], contractVersion }).success, true, `${name} at ${contractVersion}`);
		assert.equal(schema.safeParse({ ...SAMPLE_INPUTS[name], contractVersion: CONTRACT_VERSION - 2 }).success, false, `${name} at ${CONTRACT_VERSION - 2}`);
		assert.equal(schema.safeParse({ ...SAMPLE_INPUTS[name], contractVersion: CONTRACT_VERSION + 1 }).success, false, `${name} at ${CONTRACT_VERSION + 1}`);
	}
});
