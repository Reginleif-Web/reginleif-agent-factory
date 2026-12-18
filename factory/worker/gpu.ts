// The generators of this machine, as the machine activities use them (RunGpuJob, the capabilities of the registration, the idle stop):
// the ComfyUI adapter over the real HTTP client, the real process table and the repo's hidden start helper. A test hands each port.
import { join } from "node:path";

import { createComfyAdapter, type EnvironmentReport, type GpuJobContext, type GpuJobResult } from "../adapters/comfyui/adapter.ts";
import { ComfyRefused, ComfyUnreachable, createComfyClient, type ComfyClient } from "../adapters/comfyui/client.ts";
import { createComfyProcess, spawnComfy, type ComfyProcess, type Spawner, type StopOutcome } from "../adapters/comfyui/process.ts";
import type { Clock } from "../adapters/api.ts";
import type { ActivityInput } from "../contracts/machine-activities.ts";
import type { ProcessControl, ProcessTable } from "../runner/identity.ts";
import type { FactoryLayout, WorkerSettings } from "./settings.ts";

export interface GpuService {
	/** One `RunGpuJob`: the job from its look-up in ComfyUI to its fetched files. */
	run(input: ActivityInput<"RunGpuJob">, context: GpuJobContext): Promise<GpuJobResult>;
	/** What this machine can make: the checked presets (registration reports them as capabilities). */
	environment(): Promise<EnvironmentReport>;
	/** Stops the ComfyUI this worker started, once it has had no job for the idle period; never another one. */
	stopIfIdle(): Promise<StopOutcome>;
	/** How often the executor asks `stopIfIdle`. */
	readonly idleCheckMs: number;
}

export interface GpuPorts {
	readonly fetch?: typeof fetch;
	readonly spawn?: Spawner;
	readonly client?: ComfyClient;
}

/** The service of a machine that has ComfyUI set up; null when `generators.comfyui` is not in its settings. */
export function createGpuService(options: { readonly settings: WorkerSettings; readonly layout: FactoryLayout; readonly clock: Clock; readonly table: ProcessTable; readonly control: ProcessControl }, ports: GpuPorts = {}): GpuService | null {
	const comfy = options.settings.generators.comfyui;
	if (comfy === null) return null;
	const client = ports.client ?? createComfyClient({ baseUrl: comfy.baseUrl, ...(ports.fetch === undefined ? {} : { fetch: ports.fetch }) });
	const dir = join(options.layout.root, "worker", "comfyui");
	const comfyProcess: ComfyProcess = createComfyProcess({
		settings: comfy,
		spawn: ports.spawn ?? spawnComfy,
		table: options.table,
		control: options.control,
		clock: options.clock,
		recordPath: join(dir, "process.json"),
		logPath: join(dir, "comfyui.log"),
		reachable: () =>
			client.systemStats().then(
				() => true,
				(error: unknown) => {
					if (error instanceof ComfyUnreachable || error instanceof ComfyRefused) return false;
					throw error;
				},
			),
		queued: () =>
			client.queue().then(
				(queue) => queue.running.length + queue.pending.length,
				() => null,
			),
	});
	const adapter = createComfyAdapter({ settings: comfy, client, process: comfyProcess, clock: options.clock });
	return {
		run: (input, context) => adapter.run({ executionId: input.executionId, presetId: input.presetId, params: input.params, count: input.count, maxSeconds: input.maxSeconds }, context),
		environment: () => adapter.validateEnvironment(),
		stopIfIdle: () => comfyProcess.stopIfIdle(),
		// A quarter of the idle period, within a second and a minute: the stop comes at most a quarter late, and the check is one local read.
		idleCheckMs: Math.min(60_000, Math.max(1000, (comfy.idleSeconds * 1000) / 4)),
	};
}
