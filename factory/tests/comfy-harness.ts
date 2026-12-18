// The pieces the ComfyUI tests share: a scratch folder, the fake server, the settings of a machine with one preset, the real
// adapter and process manager over the fake server and the fake process table, and a job context that records heartbeats.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { createComfyAdapter, type ComfyAdapter, type GpuJobContext, type GpuJobInput, type GpuJobResult } from "../adapters/comfyui/adapter.ts";
import { ComfyRefused, ComfyUnreachable, createComfyClient, type ComfyClient } from "../adapters/comfyui/client.ts";
import { createComfyProcess, type ComfyProcess } from "../adapters/comfyui/process.ts";
import type { ComfyuiSettings, ComfyuiSettingsInput } from "../adapters/comfyui/settings.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { FakeComfy, FakeProcesses, comfySettings, writeWorkflow, FAKE_GRAPH, type PresetFiles } from "./fakes/comfyui.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

export interface Harness {
	readonly root: OwnedDir;
	readonly fake: FakeComfy;
	readonly procs: FakeProcesses;
	readonly settings: ComfyuiSettings;
	readonly files: PresetFiles;
	readonly client: ComfyClient;
	readonly process: ComfyProcess;
	readonly adapter: ComfyAdapter;
	readonly workDir: string;
	readonly logPath: string;
	readonly beats: { promptId?: string; logOffset: number }[];
	/** A process manager of a new worker over the same record, table and server. */
	newProcess(): ComfyProcess;
	job(patch?: Partial<GpuJobInput>): GpuJobInput;
	context(patch?: Partial<GpuJobContext>): GpuJobContext;
	run(patch?: Partial<GpuJobInput>, context?: Partial<GpuJobContext>): Promise<GpuJobResult>;
}

export interface HarnessOptions {
	readonly graph?: unknown;
	readonly launch?: ComfyuiSettingsInput["launch"];
	readonly extra?: Partial<ComfyuiSettingsInput>;
	readonly modelRoots?: (root: string) => string[];
	readonly preset?: Record<string, unknown>;
	readonly fake?: FakeComfy;
}

export async function makeHarness(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
	const root = await makeScratch("af-comfy-");
	const fake = options.fake ?? new FakeComfy();
	await fake.listen();
	t.after(async () => {
		await fake.close();
		await disposeScratch(root);
	});
	const outputDir = join(root.path, "output");
	await mkdir(outputDir, { recursive: true });
	await mkdir(join(root.path, "work"), { recursive: true });
	const files = await writeWorkflow(join(root.path, "workflows"), options.graph ?? FAKE_GRAPH);
	const settings = comfySettings({
		baseUrl: fake.baseUrl,
		files,
		outputDir,
		...(options.modelRoots === undefined ? {} : { modelRoots: options.modelRoots(root.path) }),
		...(options.launch === undefined ? {} : { launch: options.launch }),
		...(options.extra === undefined ? {} : { extra: options.extra }),
		...(options.preset === undefined ? {} : { preset: options.preset }),
	});
	const client = createComfyClient({ baseUrl: fake.baseUrl });
	const procs = new FakeProcesses();
	// A new manager is a new worker process over the same record file, process table and server.
	const newProcess = (): ComfyProcess => createComfyProcess({
		settings,
		spawn: procs.spawn,
		table: procs.table,
		control: procs.control,
		clock: fake.clock,
		recordPath: join(root.path, "worker", "comfyui", "process.json"),
		logPath: join(root.path, "worker", "comfyui", "comfyui.log"),
		reachable: () =>
			client.systemStats().then(
				() => true,
				(error: unknown) => {
					if (error instanceof ComfyUnreachable || error instanceof ComfyRefused) return false;
					throw error;
				},
			),
		queued: () => client.queue().then((queue) => queue.running.length + queue.pending.length, () => null),
	});
	const process = newProcess();
	const adapter = createComfyAdapter({ settings, client, process, clock: fake.clock });
	const workDir = join(root.path, "work", "gpu");
	const logPath = join(root.path, "work", "stdout.log");
	const beats: { promptId?: string; logOffset: number }[] = [];
	const harness: Harness = {
		root,
		fake,
		procs,
		settings,
		files,
		client,
		process,
		adapter,
		workDir,
		logPath,
		beats,
		newProcess,
		job: (patch = {}) => ({ executionId: "exec-1", presetId: "txt2img", params: { prompt: "a lamp" }, count: 1, maxSeconds: 600, ...patch }),
		context: (patch = {}) => ({ workDir, logPath, heartbeat: (details) => void beats.push(details), ...patch }),
		run: (patch = {}, context = {}) => adapter.run(harness.job(patch), harness.context(context)),
	};
	return harness;
}
