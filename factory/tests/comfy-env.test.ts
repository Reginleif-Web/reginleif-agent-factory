// A preset is available only when it is verified: the pinned hash, the node classes and model files the graph needs, a writable output
// folder, a server new enough. Anything else makes it unavailable (not reported as a capability), and a job on it is refused before
// anything is sent to ComfyUI.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";

import { MachineStateError } from "../contracts/machine-activities.ts";
import { ComfyuiSettingsSchema } from "../adapters/comfyui/settings.ts";
import { DEFAULT_CLASSES, FAKE_GRAPH, FakeComfy } from "./fakes/comfyui.ts";
import { makeHarness } from "./comfy-harness.ts";

const failed = (checks: readonly { name: string; status: string; detail?: string | undefined }[]): string[] => checks.filter((check) => check.status === "fail").map((check) => check.name);

describe("comfy-env", () => {
	it("a machine that is set up right verifies its preset and reports its needs", async (t) => {
		const h = await makeHarness(t);
		const report = await h.adapter.validateEnvironment();
		assert.deepEqual(failed([...report.checks, ...report.presets.flatMap((preset) => preset.checks)]), []);
		assert.deepEqual(report.presets.map((preset) => ({ id: preset.id, verified: preset.verified, vramGb: preset.vramGb })), [{ id: "txt2img", verified: true, vramGb: 12 }]);
		assert.equal(report.serverUp, true);
		assert.equal(report.checks.find((check) => check.name === "comfyui.version")?.detail, "0.28.0");
	});

	it("a workflow file whose sha256 differs makes the preset unavailable, and a job on it is refused before ComfyUI is asked", async (t) => {
		const h = await makeHarness(t, { preset: { sha256: "0".repeat(64) } });
		const report = await h.adapter.validateEnvironment();
		const preset = report.presets[0]!;
		assert.equal(preset.verified, false);
		assert.deepEqual(failed(preset.checks), ["comfyui.txt2img.workflow"]);
		assert.match(preset.checks.find((check) => check.status === "fail")?.detail ?? "", /pins 0{64}/u);
		await assert.rejects(h.run(), (error: unknown) => error instanceof MachineStateError && /sha256/u.test(error.message));
		assert.equal(h.fake.submits.length, 0);
	});

	it("a node class that ComfyUI does not have makes the preset unavailable", async (t) => {
		const classes = { ...DEFAULT_CLASSES };
		delete classes.KSampler;
		const h = await makeHarness(t, { fake: new FakeComfy({ classes }) });
		const report = await h.adapter.validateEnvironment();
		assert.equal(report.presets[0]!.verified, false);
		assert.match(report.presets[0]!.checks.find((check) => check.name === "comfyui.txt2img.nodes")?.detail ?? "", /KSampler/u);
		await assert.rejects(h.run(), (error: unknown) => error instanceof MachineStateError && /KSampler/u.test(error.message));
		assert.equal(h.fake.submits.length, 0);
	});

	it("a model that ComfyUI does not offer for the checkpoint input makes the preset unavailable", async (t) => {
		const h = await makeHarness(t, { fake: new FakeComfy({ classes: { ...DEFAULT_CLASSES, CheckpointLoaderSimple: { ckpt_name: ["other.safetensors"] } } }) });
		const report = await h.adapter.validateEnvironment();
		assert.equal(report.presets[0]!.verified, false);
		assert.match(report.presets[0]!.checks.find((check) => check.name === "comfyui.txt2img.choices")?.detail ?? "", /ckpt_name=m\.safetensors/u);
		await assert.rejects(h.run(), MachineStateError);
		assert.equal(h.fake.submits.length, 0);
	});

	it("a model file the preset names that is under no model root makes the preset unavailable; one under a root passes", async (t) => {
		const h = await makeHarness(t, { preset: { models: ["checkpoints/m.safetensors"] }, modelRoots: (root) => [join(root, "models")] });
		assert.deepEqual(failed((await h.adapter.validateEnvironment()).presets[0]!.checks), ["comfyui.txt2img.models"]);
		await mkdir(join(h.root.path, "models", "checkpoints"), { recursive: true });
		await writeFile(join(h.root.path, "models", "checkpoints", "m.safetensors"), "x");
		assert.deepEqual(failed((await h.adapter.validateEnvironment()).presets[0]!.checks), []);
	});

	it("an output folder that does not exist, and a ComfyUI older than the adapter relies on, make every preset unavailable", async (t) => {
		const old = await makeHarness(t, { fake: new FakeComfy({ version: "0.17.2" }) });
		const oldReport = await old.adapter.validateEnvironment();
		assert.equal(oldReport.presets[0]!.verified, false);
		assert.deepEqual(failed(oldReport.checks), ["comfyui.version"]);

		const missing = await makeHarness(t);
		const absent = ComfyuiSettingsSchema.parse({ ...missing.settings, outputDir: join(missing.root.path, "no-such-folder") });
		const { createComfyAdapter } = await import("../adapters/comfyui/adapter.ts");
		const adapter = createComfyAdapter({ settings: absent, client: missing.client, process: missing.process, clock: missing.fake.clock });
		const report = await adapter.validateEnvironment();
		assert.deepEqual(failed(report.checks), ["comfyui.output-dir"]);
		assert.equal(report.presets[0]!.verified, false);
	});

	it("a ComfyUI that is not running is no failure when the worker can start it (the node classes are then checked at the first job), and a failure when it cannot", async (t) => {
		const startable = await makeHarness(t, { launch: { command: process.execPath, args: [], cwd: process.cwd() } });
		startable.fake.up = false;
		const report = await startable.adapter.validateEnvironment();
		assert.equal(report.serverUp, false);
		assert.equal(report.presets[0]!.verified, true);
		assert.equal(report.presets[0]!.checks.find((check) => check.name === "comfyui.txt2img.nodes")?.status, "unknown");

		const fixed = await makeHarness(t);
		fixed.fake.up = false;
		const stuck = await fixed.adapter.validateEnvironment();
		assert.equal(stuck.presets[0]!.verified, false);
		assert.deepEqual(failed(stuck.checks), ["comfyui.server"]);
	});

	it("a workflow that is not API format, or a parameter placed where the graph has no input, is unavailable", async (t) => {
		const notApi = await makeHarness(t, { graph: { nodes: [{ id: 1 }], links: [] } });
		assert.match((await notApi.adapter.validateEnvironment()).presets[0]!.checks.find((check) => check.status === "fail")?.detail ?? "", /not API format/u);
		const wrongPlace = await makeHarness(t, { graph: { ...FAKE_GRAPH, "6": { class_type: "CLIPTextEncode", inputs: { clip: ["4", 1] } } } });
		assert.match((await wrongPlace.adapter.validateEnvironment()).presets[0]!.checks.find((check) => check.status === "fail")?.detail ?? "", /node 6 input text/u);
	});

	it("the settings refuse an address that is not on this machine (ComfyUI has no login)", () => {
		const base = { outputDir: process.cwd(), presets: [] };
		assert.throws(() => ComfyuiSettingsSchema.parse({ ...base, baseUrl: "http://192.168.1.20:8188" }), /on this machine/u);
		assert.doesNotThrow(() => ComfyuiSettingsSchema.parse({ ...base, baseUrl: "http://127.0.0.1:8188" }));
	});
});
