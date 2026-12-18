// The live proof against the real ComfyUI: one job through the adapter, the files fetched, and the idle stop. It takes the GPU, so it
// is opt-in and never part of a normal run: set AF_LIVE_COMFYUI=1, AF_LIVE_COMFYUI_SETTINGS to a JSON file holding the
// `generators.comfyui` block of the machine's worker.json (one verified preset with its API-format workflow), and optionally
// AF_LIVE_COMFYUI_PRESET (default: the first preset) and AF_LIVE_COMFYUI_PARAMS (a JSON object of the preset's whitelisted params).
// If this run started ComfyUI itself it is stopped at the end; a ComfyUI that was already running is left alone.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createComfyAdapter } from "../adapters/comfyui/adapter.ts";
import { ComfyRefused, ComfyUnreachable, createComfyClient } from "../adapters/comfyui/client.ts";
import { createComfyProcess, spawnComfy } from "../adapters/comfyui/process.ts";
import { ComfyuiSettingsSchema } from "../adapters/comfyui/settings.ts";
import { systemClock } from "../adapters/node-ports.ts";
import { systemProcessControl, systemProcessTable } from "../runner/identity.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const LIVE = process.env.AF_LIVE_COMFYUI === "1" && (process.env.AF_LIVE_COMFYUI_SETTINGS ?? "") !== "";

test("live: one job on the real ComfyUI, its files, and the idle stop", { skip: LIVE ? false : "opt-in: set AF_LIVE_COMFYUI=1 and AF_LIVE_COMFYUI_SETTINGS (it takes the GPU)", timeout: 1_800_000 }, async (t) => {
	const settings = ComfyuiSettingsSchema.parse({ ...(JSON.parse(await readFile(process.env.AF_LIVE_COMFYUI_SETTINGS as string, "utf8")) as object), idleSeconds: 1 });
	const root = await makeScratch("af-comfy-live-");
	t.after(() => disposeScratch(root));
	await mkdir(join(root.path, "work"), { recursive: true });
	const client = createComfyClient({ baseUrl: settings.baseUrl });
	const reachable = (): Promise<boolean> =>
		client.systemStats().then(
			() => true,
			(error: unknown) => {
				if (error instanceof ComfyUnreachable || error instanceof ComfyRefused) return false;
				throw error;
			},
		);
	const process_ = createComfyProcess({
		settings,
		spawn: spawnComfy,
		table: systemProcessTable,
		control: systemProcessControl,
		clock: systemClock,
		recordPath: join(root.path, "process.json"),
		logPath: join(root.path, "comfyui.log"),
		reachable,
		queued: () => client.queue().then((queue) => queue.running.length + queue.pending.length, () => null),
	});
	const adapter = createComfyAdapter({ settings, client, process: process_, clock: systemClock });
	const wasRunning = await reachable();

	const environment = await adapter.validateEnvironment();
	const presetId = process.env.AF_LIVE_COMFYUI_PRESET ?? settings.presets[0]?.id;
	assert.ok(presetId !== undefined, "the settings name no preset");
	assert.equal(environment.presets.find((preset) => preset.id === presetId)?.verified, true, JSON.stringify(environment.presets));

	const params = JSON.parse(process.env.AF_LIVE_COMFYUI_PARAMS ?? '{"prompt":"a small red cube on a table"}') as Record<string, string | number | boolean>;
	const result = await adapter.run(
		{ executionId: `live-${Date.now()}`, presetId, params, count: 1, maxSeconds: 1500 },
		{ workDir: join(root.path, "work", "gpu"), logPath: join(root.path, "work", "stdout.log"), heartbeat: () => undefined },
	);
	assert.equal(result.status, "succeeded", result.reason);
	assert.equal(result.outputs.length, 1);
	assert.ok(result.outputs[0]!.width > 0 && result.outputs[0]!.height > 0);

	await new Promise<void>((resolve) => setTimeout(resolve, 1500));
	const stop = await process_.stopIfIdle();
	assert.equal(stop, wasRunning ? "not-ours" : "stopped", "only a ComfyUI this run started is stopped");
});
