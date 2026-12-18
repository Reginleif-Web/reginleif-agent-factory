// RunGpuJob as the executor runs it: the activity over a machine whose settings name a ComfyUI (a fake server), the files and their
// manifest in the execution folder, UploadResults sending them with their facts, and the machine reporting its verified presets as
// capabilities at registration.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";

import { ActivityError, CONTRACT_VERSION, MACHINE_CONTRACTS } from "../contracts/machine-activities.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import { toActivityError } from "../worker/activities/wrap.ts";
import { MachineStateError } from "../contracts/machine-activities.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { FakeComfy, FAKE_GRAPH, comfySettings, writeWorkflow } from "./fakes/comfyui.ts";
import { briefOf, makeWorld } from "./worker-helpers.ts";

const V = CONTRACT_VERSION;
const input = (patch: Record<string, unknown> = {}) => ({ contractVersion: V, jobKey: "gpu-job-1", executionId: "exec-gen-1", presetId: "txt2img", params: { prompt: "a lamp" }, count: 2, maxSeconds: 600, ...patch });

async function generatorWorld(t: Parameters<typeof makeWorld>[0], options: { sha256?: string; fake?: FakeComfy } = {}) {
	const fake = options.fake ?? new FakeComfy();
	await fake.listen();
	const scratch = await makeScratch("af-comfy-act-");
	t.after(async () => {
		await fake.close();
		await disposeScratch(scratch);
	});
	const outputDir = join(scratch.path, "output");
	await mkdir(outputDir, { recursive: true });
	const files = await writeWorkflow(join(scratch.path, "workflows"), FAKE_GRAPH);
	const comfyui = comfySettings({ baseUrl: fake.baseUrl, files: { ...files, sha256: options.sha256 ?? files.sha256 }, outputDir });
	const world = await makeWorld(t, { settings: { generators: { comfyui } } });
	return { fake, world };
}


describe("RunGpuJob on a machine", () => {
	test("makes the files, keeps them with a manifest in the execution folder, heartbeats with the prompt id, and answers by the contract", { timeout: 120_000 }, async (t) => {
		const { fake, world } = await generatorWorld(t);
		const beats: unknown[] = [];
		const machine = world.machine({ clock: fake.clock, runtime: () => ({ heartbeat: (details) => void beats.push(details), signal: undefined, previousDetails: () => undefined }) });
		const acts = createMachineActivities(machine.deps);
		const result = (await acts.RunGpuJob(input())) as { status: string; outputs: { name: string; sha256: string; seed: number }[]; usage: { gpuSeconds: number } };
		assert.equal(result.status, "succeeded");
		assert.equal(result.outputs.length, 2);
		assert.ok(result.usage.gpuSeconds >= 4);
		assert.ok(beats.length > 0);
		for (const beat of beats) MACHINE_CONTRACTS.RunGpuJob.heartbeat.parse(beat);
		assert.ok(beats.some((beat) => typeof (beat as { promptId?: unknown }).promptId === "string"), "a heartbeat carries the prompt id");
		const folder = machine.deps.open("exec-gen-1").folder;
		const manifest = JSON.parse(await readFile(join(folder.dir, "gpu", "outputs.json"), "utf8")) as { files: { name: string }[]; preset: string };
		assert.deepEqual(manifest.files.map((file) => file.name), ["image-1-1.png", "image-2-1.png"]);
		assert.equal(manifest.preset, "txt2img");
		assert.match(await readFile(folder.outputPath("stdout"), "utf8"), /submitted: .*\n[\s\S]*done: 2 file\(s\)/u);
		// The answer is stored under the job key: a repeat after a restart asks ComfyUI for nothing.
		const submits = fake.submits.length;
		const again = await createMachineActivities(world.machine({ clock: fake.clock }).deps).RunGpuJob(input());
		assert.deepEqual(again, result);
		assert.equal(fake.submits.length, submits);
	});

	test("UploadResults sends each made file byte for byte as a `file` artifact with its facts, under the run the server names", { timeout: 120_000 }, async (t) => {
		const { fake, world } = await generatorWorld(t);
		const machine = world.machine({ clock: fake.clock });
		const acts = createMachineActivities(machine.deps);
		world.api.briefs.set("exec-gen-1", briefOf("exec-gen-1", { runId: "run-gen-1" }));
		const result = (await acts.RunGpuJob(input({ count: 1 }))) as { outputs: { sha256: string; name: string; seed: number }[] };
		const made = result.outputs[0]!;
		await acts.UploadResults({ contractVersion: V, executionId: "exec-gen-1", fileHash: made.sha256 });
		assert.equal(world.api.uploads.length, 1);
		const upload = world.api.uploads[0]!;
		assert.equal(upload.runId, "run-gen-1");
		assert.equal(upload.upload.artifactType, "file");
		assert.equal(upload.upload.checksum, `sha256-${made.sha256}`);
		assert.deepEqual(upload.upload.metadata, { name: "image-1-1.png", mime: "image/png", width: 512, height: 768, seed: made.seed, preset: "txt2img", workflowSha256: machine.deps.settings.generators.comfyui!.presets[0]!.sha256 });
		const onDisk = await readFile(join(machine.deps.open("exec-gen-1").folder.dir, "gpu", "images", "image-1-1.png"));
		assert.deepEqual(Buffer.from(upload.upload.bytes), onDisk);
		// The whole set: the progress log and the file; a repeat is the same upload.
		world.api.uploads.length = 0;
		await acts.UploadResults({ contractVersion: V, executionId: "exec-gen-1", fileHash: "exec-gen-1" });
		assert.deepEqual(world.api.uploads.map((item) => item.upload.artifactType).sort(), ["file", "log"]);
	});

	test("a machine with no generator in its settings answers a retried machine error, never an invented result", async (t) => {
		const world = await makeWorld(t);
		const acts = createMachineActivities(world.machine().deps);
		await assert.rejects(acts.RunGpuJob(input()), (error: unknown) => error instanceof ActivityError && error.retryable && /no generator/u.test(error.message));
		assert.ok(toActivityError("RunGpuJob", new MachineStateError("x")) instanceof ActivityError);
	});

	test("registration reports the presets that passed their checks as the capabilities of the machine, and leaves comfyui out when none did", { timeout: 120_000 }, async (t) => {
		for (const [what, sha256, expected] of [["a good preset", undefined, true], ["a preset with a wrong hash", "f".repeat(64), false]] as const) {
			const { world } = await generatorWorld(t, sha256 === undefined ? {} : { sha256 });
			let sent: { capabilities: { adapters: string[]; providers: Record<string, { verified?: string[]; roles?: string[] }> } } | undefined;
			(world.api as { register: unknown }).register = async (request: typeof sent) => {
				sent = request;
				return { workerId: "worker-1", status: "online", contractRange: { min: "4", max: "5" } };
			};
			await world.machine().deps.register();
			assert.equal(sent?.capabilities.adapters.includes("comfyui"), expected, what);
			assert.deepEqual(sent?.capabilities.providers.comfyui?.verified, expected ? ["txt2img"] : [], what);
			assert.deepEqual(sent?.capabilities.providers.comfyui?.roles, ["generator"]);
		}
	});
});
