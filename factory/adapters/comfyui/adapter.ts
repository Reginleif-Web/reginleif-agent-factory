// The ComfyUI generator adapter (agent-adapters.md, "ComfyUI"; GPU queue). It is not an agent: it makes files from a preset of the
// machine and the parameters a task names, one image per ComfyUI prompt, one prompt after the other (the GPU holds one job of the
// factory at a time). What it promises:
//   - a prompt id is a uuid v5 of the execution id, the image's number and the resubmission number, so a repeat of the job is the
//     same prompt. Before anything is sent the adapter asks /history and /queue by that id: finished -> collect, queued or running ->
//     attach, absent -> submit. ComfyUI itself does not refuse a repeated id, so this lookup is the only thing that stops a double.
//   - a job is cancelled by its own id and nothing else (client.ts has no global interrupt).
//   - `maxSeconds` counts from the moment our prompt starts to execute; the time it stood in the queue behind others is `waitSeconds`.
//   - a job that ran out of GPU memory is the retried error `ResourceExhausted`, not an answer and not an agent attempt; the next
//     call uses the next prompt id (the history entry of the first one stays).
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../../deploy/owned-write.ts";
import { ActivityError, MachineStateError } from "../../contracts/machine-activities.ts";
import { stableId } from "../../workflows/stable-id.ts";
import { parseVersion, versionAtLeast } from "../common-checks.ts";
import type { Clock, EnvironmentCheck } from "../api.ts";
import { ComfyRefused, ComfyUnreachable, type ComfyClient, type HistoryEntry } from "./client.ts";
import { imageFacts } from "./images.ts";
import { MANIFEST_FILE, type ManifestFile, type Manifest } from "./manifest.ts";
import { ParamsRefused, PresetUnavailable, bindGraph, checkParams, choicesOf, derivedSeed, loadGraph, missingModels, nodeClassesOf, outputFolderWritable, sha256Hex, staticValues, type Graph, type ParamValue } from "./preset.ts";
import type { ComfyProcess } from "./process.ts";
import type { ComfyuiSettings, PresetSetting } from "./settings.ts";

/**
 * Most resubmissions after an out-of-memory end that one image looks through in the history. Source: a safety bound for the loop only;
 * the real limit of retries is the activity's retry policy (temporal.md), and a ComfyUI history keeps 10000 jobs.
 */
const MAX_RESUBMISSIONS = 100;
/** Times a prompt that vanished from both the queue and the history (ComfyUI restarted) is sent again within one call. */
const MAX_VANISHED = 1;

export interface GpuJobInput {
	readonly executionId: string;
	readonly presetId: string;
	readonly params: Readonly<Record<string, ParamValue>>;
	readonly count: number;
	readonly maxSeconds: number;
}

export interface GpuJobContext {
	/** The job's own folder (`<execution folder>/gpu`): files, state and manifest go here. */
	readonly workDir: string;
	/** The file the job's progress lines are appended to; its size is the heartbeat's log offset. */
	readonly logPath: string;
	readonly heartbeat: (details: { readonly promptId?: string; readonly logOffset: number }) => void;
	/** Aborts when the server cancels the activity. */
	readonly signal?: AbortSignal | undefined;
}

export interface GpuJobResult {
	readonly status: "succeeded" | "failed" | "died";
	readonly outputs: { name: string; sha256: string; size: number; mime: string; width: number; height: number; seed: number }[];
	readonly usage: { readonly gpuSeconds: number; readonly waitSeconds: number };
	readonly reason?: string;
}

export interface PresetReport {
	readonly id: string;
	readonly vramGb: number;
	readonly verified: boolean;
	readonly checks: readonly EnvironmentCheck[];
}

export interface EnvironmentReport {
	readonly checks: readonly EnvironmentCheck[];
	readonly presets: readonly PresetReport[];
	readonly serverUp: boolean;
}

export interface ComfyAdapterPorts {
	readonly settings: ComfyuiSettings;
	readonly client: ComfyClient;
	readonly process: ComfyProcess;
	readonly clock: Clock;
}

const ItemStateSchema = z.object({ promptId: z.string(), submittedAtMs: z.number().optional(), startedAtMs: z.number().optional(), endedAtMs: z.number().optional() });
const StateSchema = z.object({ jobKey: z.string().optional(), items: z.record(z.string(), ItemStateSchema).default({}) });
type ItemState = z.output<typeof ItemStateSchema>;

const seconds = (ms: number): number => Math.max(0, Math.round(ms) / 1000);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** ComfyUI's own mark of a GPU that ran out of memory: the exception type, or its text (`comfy.model_management.is_oom` reads the same two things). */
export const isOutOfMemory = (error: { readonly type: string; readonly message: string }): boolean =>
	/OutOfMemory|OOM/u.test(error.type) || /out of memory|allocation on device|OutOfMemoryError/iu.test(error.message);

type Watched = { kind: "finished"; entry: HistoryEntry } | { kind: "timeout" } | { kind: "vanished" } | { kind: "unreachable" };

export function createComfyAdapter(ports: ComfyAdapterPorts) {
	const { settings, client, clock } = ports;
	const now = (): number => clock.now().getTime();

	// ------------------------------------------------------------------------------------------------ environment

	const versionCheck = (version: string): EnvironmentCheck => {
		const actual = parseVersion(version);
		const wanted = parseVersion(settings.minVersion);
		if (actual === null || wanted === null || !versionAtLeast(actual, wanted)) return { name: "comfyui.version", status: "fail", detail: `ComfyUI ${version} is older than ${settings.minVersion}, the oldest the adapter relies on` };
		return { name: "comfyui.version", status: "pass", detail: version };
	};

	/** The checks that need the server: the node classes of the graph and the values its choice inputs hold. */
	const serverChecks = async (preset: PresetSetting, graph: Graph): Promise<EnvironmentCheck[]> => {
		const missing: string[] = [];
		const badValues: string[] = [];
		const infos = new Map<string, unknown>();
		for (const nodeClass of nodeClassesOf(graph)) {
			const info = await client.nodeInfo(nodeClass);
			if (info === null) missing.push(nodeClass);
			else infos.set(nodeClass, info);
		}
		for (const item of staticValues(graph, preset)) {
			const choices = choicesOf(infos.get(item.nodeClass), item.input);
			if (choices !== null && !choices.includes(item.value)) badValues.push(`node ${item.node} (${item.nodeClass}) ${item.input}=${String(item.value)}`);
		}
		return [
			missing.length === 0 ? { name: `comfyui.${preset.id}.nodes`, status: "pass" } : { name: `comfyui.${preset.id}.nodes`, status: "fail", detail: `ComfyUI has no node class: ${missing.join(", ")}` },
			badValues.length === 0 ? { name: `comfyui.${preset.id}.choices`, status: "pass" } : { name: `comfyui.${preset.id}.choices`, status: "fail", detail: `a value is not among what ComfyUI offers (a model file it does not have?): ${badValues.join("; ")}` },
		];
	};

	const checkPreset = async (preset: PresetSetting, server: { up: boolean; version: string | null }): Promise<PresetReport> => {
		const checks: EnvironmentCheck[] = [];
		let graph: Graph | null = null;
		try {
			graph = await loadGraph(preset);
			checks.push({ name: `comfyui.${preset.id}.workflow`, status: "pass", detail: `sha256 ${preset.sha256}` });
		} catch (error) {
			if (!(error instanceof PresetUnavailable)) throw error;
			checks.push({ name: `comfyui.${preset.id}.workflow`, status: "fail", detail: error.message });
		}
		const lost = await missingModels(preset, settings.modelRoots);
		checks.push(lost.length === 0 ? { name: `comfyui.${preset.id}.models`, status: "pass" } : { name: `comfyui.${preset.id}.models`, status: "fail", detail: `model files not found under the model roots: ${lost.join(", ")}` });
		if (graph !== null && server.up) checks.push(...(await serverChecks(preset, graph)));
		else if (graph !== null) checks.push({ name: `comfyui.${preset.id}.nodes`, status: "unknown", detail: "ComfyUI is not running: its node classes are checked when the first job starts it" });
		const verified = checks.every((check) => check.status !== "fail") && graph !== null;
		return { id: preset.id, vramGb: preset.vramGb, verified, checks };
	};

	/**
	 * What this machine can make now. A ComfyUI that is not running is not a failure when the worker can start it: its node classes are then
	 * checked at the first job (starting a GPU program just to register would take the owner's memory for nothing).
	 */
	async function validateEnvironment(): Promise<EnvironmentReport> {
		const checks: EnvironmentCheck[] = [];
		let version: string | null = null;
		let up = false;
		try {
			version = (await client.systemStats()).version;
			up = true;
		} catch (error) {
			if (!(error instanceof ComfyUnreachable) && !(error instanceof ComfyRefused)) throw error;
		}
		if (up && version !== null) checks.push(versionCheck(version));
		else if (settings.launch !== null) checks.push({ name: "comfyui.server", status: "unknown", detail: "ComfyUI is not running; the worker starts it when a job comes" });
		else checks.push({ name: "comfyui.server", status: "fail", detail: "ComfyUI is not running and the worker has no launch command for it" });
		const writable = await outputFolderWritable(settings.outputDir);
		checks.push(writable ? { name: "comfyui.output-dir", status: "pass", detail: settings.outputDir } : { name: "comfyui.output-dir", status: "fail", detail: `${settings.outputDir} is not a writable folder` });
		const serverOk = (up && !checks.some((check) => check.name === "comfyui.version" && check.status === "fail")) || (!up && settings.launch !== null);
		const presets: PresetReport[] = [];
		for (const preset of settings.presets) {
			const report = await checkPreset(preset, { up: up && serverOk, version });
			presets.push({ ...report, verified: report.verified && serverOk && writable });
		}
		return { checks, presets, serverUp: up };
	}

	// ------------------------------------------------------------------------------------------------ a job

	async function run(input: GpuJobInput, context: GpuJobContext): Promise<GpuJobResult> {
		const preset = settings.presets.find((item) => item.id === input.presetId);
		if (preset === undefined) throw new ActivityError("ValidationError", `this machine has no preset ${input.presetId} (it has: ${settings.presets.map((item) => item.id).join(", ") || "none"})`);
		if (input.count > preset.maxCount) throw new ActivityError("ValidationError", `count ${input.count} is over the ${preset.maxCount} images preset ${preset.id} allows in one job`);
		let checked;
		try {
			checked = checkParams(preset, input.params);
		} catch (error) {
			if (error instanceof ParamsRefused) throw new ActivityError("ValidationError", error.message);
			throw error;
		}
		let graph: Graph;
		try {
			graph = await loadGraph(preset);
		} catch (error) {
			if (error instanceof PresetUnavailable) throw new MachineStateError(error.message);
			throw error;
		}

		ports.process.jobStarted();
		try {
			return await runJob(input, preset, graph, checked, context);
		} catch (error) {
			// ComfyUI answering wrongly or not at all is the machine's condition, never the task's: retried, and BLOCKED when it persists.
			if (error instanceof ComfyUnreachable || error instanceof ComfyRefused) throw new MachineStateError(error.message);
			throw error;
		} finally {
			ports.process.jobEnded();
		}
	}

	async function runJob(input: GpuJobInput, preset: PresetSetting, graph: Graph, checked: ReturnType<typeof checkParams>, context: GpuJobContext): Promise<GpuJobResult> {
		await mkdir(join(context.workDir, "images"), { recursive: true });
		const statePath = join(context.workDir, "job.json");
		const state = StateSchema.parse(await readFile(statePath, "utf8").then((text) => JSON.parse(text) as unknown, () => ({})));
		const persist = (): Promise<string> => writeFileAtomic(statePath, JSON.stringify(state));
		let logBytes = await stat(context.logPath).then((info) => info.size, () => 0);
		const log = async (line: string): Promise<void> => {
			const text = `${clock.now().toISOString()} ${line}\n`;
			await appendFile(context.logPath, text);
			logBytes += Buffer.byteLength(text);
		};
		const beat = (promptId?: string): void => context.heartbeat({ ...(promptId === undefined ? {} : { promptId }), logOffset: logBytes });

		await ports.process.ensureRunning(() => beat());
		await requireReady(preset, graph);

		const baseSeed = checked.seed ?? derivedSeed(input.executionId);
		const maxMs = input.maxSeconds * 1000;
		const files: ManifestFile[] = [];
		let gpuMs = 0;
		let waitMs = 0;
		const fail = (status: "failed" | "died", reason: string): GpuJobResult => ({ status, outputs: [], usage: { gpuSeconds: seconds(gpuMs), waitSeconds: seconds(waitMs) }, reason });

		const cancelAndWait = async (promptId: string): Promise<boolean> => {
			await client.cancel(promptId);
			const deadline = now() + settings.cancelSeconds * 1000;
			for (;;) {
				const queue = await client.queue();
				if (!queue.running.includes(promptId) && !queue.pending.includes(promptId)) return true;
				if (now() >= deadline) return false;
				await clock.sleep(settings.pollMs);
			}
		};

		const watch = async (promptId: string, item: ItemState, budgetMs: number): Promise<Watched> => {
			let unreachableSince: number | null = null;
			for (;;) {
				if (context.signal?.aborted === true) {
					await client.cancel(promptId).catch(() => undefined);
					await log(`cancelled by the server: ${promptId}`);
					throw context.signal.reason instanceof Error ? context.signal.reason : new Error("the activity was cancelled");
				}
				try {
					const entry = await client.history(promptId);
					if (entry !== null) return { kind: "finished", entry };
					const queue = await client.queue();
					unreachableSince = null;
					if (queue.running.includes(promptId)) {
						if (item.startedAtMs === undefined) {
							item.startedAtMs = now();
							await persist();
							await log(`running: ${promptId}`);
						}
					} else if (!queue.pending.includes(promptId)) {
						// Finished between the two reads, or gone: the history says which.
						const again = await client.history(promptId);
						return again !== null ? { kind: "finished", entry: again } : { kind: "vanished" };
					}
				} catch (error) {
					if (!(error instanceof ComfyUnreachable)) throw error;
					unreachableSince ??= now();
					if (now() - unreachableSince > settings.unreachableSeconds * 1000) return { kind: "unreachable" };
				}
				if (item.startedAtMs !== undefined && now() - item.startedAtMs > budgetMs) {
					if (!(await cancelAndWait(promptId))) throw new MachineStateError(`job ${promptId} is over its time limit and ComfyUI did not confirm the cancel within ${settings.cancelSeconds} s`);
					await log(`cancelled, over the time limit: ${promptId}`);
					return { kind: "timeout" };
				}
				beat(promptId);
				await clock.sleep(settings.pollMs);
			}
		};

		for (let index = 0; index < input.count; index++) {
			const seed = baseSeed + index;
			let resubmission = 0;
			let vanished = 0;
			let promptId = "";
			let item: ItemState = { promptId: "" };
			let entry: HistoryEntry | null = null;
			while (entry === null) {
				if (resubmission > MAX_RESUBMISSIONS) throw new ActivityError("ResourceExhausted", `image ${index + 1} ran out of GPU memory ${MAX_RESUBMISSIONS} times`);
				promptId = stableId("comfy-prompt", input.executionId, index, resubmission);
				if (state.items[String(index)]?.promptId !== promptId) state.items[String(index)] = { promptId };
				item = state.items[String(index)] as ItemState;

				// Look before sending: a prompt of this id may be finished, queued or running already (a restart of the worker).
				let found = await client.history(promptId);
				if (found !== null && found.error !== null && isOutOfMemory(found.error)) {
					// An earlier call ran out of memory with this id; this call starts the next one.
					resubmission += 1;
					continue;
				}
				if (found === null) {
					const queue = await client.queue();
					if (!queue.running.includes(promptId) && !queue.pending.includes(promptId)) {
						found = await client.history(promptId);
						if (found === null) {
							await client.submit(promptId, bindGraph(graph, preset, checked, seed));
							item.submittedAtMs = now();
							delete item.startedAtMs;
							delete item.endedAtMs;
							await persist();
							await log(`submitted: ${promptId} (image ${index + 1} of ${input.count}, seed ${seed})`);
						}
					} else {
						await log(`attached: ${promptId}`);
					}
				}
				if (found !== null) {
					entry = found;
					break;
				}
				beat(promptId);
				const watched = await watch(promptId, item, maxMs - gpuMs);
				if (watched.kind === "finished") {
					entry = watched.entry;
				} else if (watched.kind === "timeout") {
					return fail("died", `the job ran longer than its time limit of ${input.maxSeconds} s and was cancelled in ComfyUI`);
				} else if (watched.kind === "unreachable") {
					return fail("died", `ComfyUI stopped answering for more than ${settings.unreachableSeconds} s`);
				} else {
					vanished += 1;
					if (vanished > MAX_VANISHED) return fail("died", "the job vanished from ComfyUI's queue and history twice (ComfyUI restarted?)");
					await log(`vanished from ComfyUI: ${promptId}`);
					// Loop: the lookup finds nothing and the same id is sent again.
				}
			}

			if (entry.error !== null) {
				if (isOutOfMemory(entry.error)) {
					await log(`out of GPU memory: ${promptId}`);
					throw new ActivityError("ResourceExhausted", `ComfyUI ran out of GPU memory on image ${index + 1}: ${entry.error.message.trim().slice(0, 300)}`);
				}
				return fail("failed", entry.error.kind === "interrupted" ? "the job was interrupted in ComfyUI" : `ComfyUI could not make image ${index + 1}: ${entry.error.message.trim().slice(0, 600) || entry.error.type}`);
			}
			const endedAt = (item.endedAtMs ??= now());
			// The server's own times when it gave them; else our own look at the queue (a job that began and ended between two looks has no start of ours).
			const serverRanMs = entry.startedAtMs !== null && entry.endedAtMs !== null && entry.endedAtMs >= entry.startedAtMs ? entry.endedAtMs - entry.startedAtMs : null;
			const ranMs = serverRanMs ?? (item.startedAtMs !== undefined ? endedAt - item.startedAtMs : 0);
			gpuMs += ranMs;
			if (item.submittedAtMs !== undefined) waitMs += Math.max(0, (item.startedAtMs ?? endedAt - ranMs) - item.submittedAtMs);
			await persist();

			if (entry.files.length === 0) return fail("failed", `ComfyUI finished image ${index + 1} but no output node of preset ${preset.id} saved a file`);
			for (const [position, file] of entry.files.entries()) {
				const bytes = await client.view(file);
				const facts = imageFacts(bytes);
				if (facts === null) return fail("failed", `${file.filename} of image ${index + 1} is not a PNG or JPEG file: the worker takes no other type`);
				const name = `image-${index + 1}-${position + 1}.${facts.extension}`;
				await writeFileAtomic(join(context.workDir, "images", name), bytes);
				files.push({ name, path: `images/${name}`, sha256: sha256Hex(bytes), size: bytes.length, mime: facts.mime, width: facts.width, height: facts.height, seed });
			}
		}

		const manifest: Manifest = { executionId: input.executionId, preset: preset.id, workflowSha256: preset.sha256, files };
		await writeFileAtomic(join(context.workDir, MANIFEST_FILE), JSON.stringify(manifest));
		await log(`done: ${files.length} file(s)`);
		return {
			status: "succeeded",
			outputs: files.map(({ name, sha256, size, mime, width, height, seed }) => ({ name, sha256, size, mime, width, height, seed })),
			usage: { gpuSeconds: seconds(gpuMs), waitSeconds: seconds(waitMs) },
		};
	}

	/** The checks that need a running ComfyUI, run before a job is sent: a missing node class or model is the machine's fault, found now rather than as a 400. */
	async function requireReady(preset: PresetSetting, graph: Graph): Promise<void> {
		const problems: string[] = [];
		const version = versionCheck((await client.systemStats()).version);
		if (version.status === "fail") problems.push(version.detail ?? version.name);
		if (!(await outputFolderWritable(settings.outputDir))) problems.push(`${settings.outputDir} is not a writable folder`);
		for (const check of await serverChecks(preset, graph)) if (check.status === "fail") problems.push(check.detail ?? check.name);
		if (problems.length > 0) throw new MachineStateError(`preset ${preset.id} cannot run on this machine now: ${problems.join("; ")}`);
	}

	return { validateEnvironment, run };
}

export type ComfyAdapter = ReturnType<typeof createComfyAdapter>;
