// A ComfyUI stand-in for tests: a real HTTP server on a loopback port with the routes the adapter uses and the behaviour that
// matters to it, read from ComfyUI 0.28 (`server.py`, `execution.py`): a prompt id the client chooses and that is NOT refused when it
// repeats, a queue with one running job and a list of pending ones, a history held in memory, `POST /api/jobs/{id}/cancel` for one
// job, and a global `POST /interrupt` that stops whatever runs (the call the adapter must never make). Time is virtual: the test's
// clock moves it, and every sleep of the adapter lets the fake's scheduler run.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { Clock } from "../../adapters/api.ts";
import { ComfyuiSettingsSchema, type ComfyuiSettings, type ComfyuiSettingsInput } from "../../adapters/comfyui/settings.ts";
import type { ProcessControl, ProcessTable, CreationTime } from "../../runner/identity.ts";
import type { Spawner } from "../../adapters/comfyui/process.ts";

/** A PNG header (signature + IHDR) of the given size; `salt` makes the bytes, and so the hash, differ. The adapter reads only the header. */
export function pngBytes(width: number, height: number, salt = ""): Uint8Array {
	const header = Buffer.alloc(33);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
	header.writeUInt32BE(13, 8);
	header.write("IHDR", 12, "ascii");
	header.writeUInt32BE(width, 16);
	header.writeUInt32BE(height, 20);
	return Buffer.concat([header, Buffer.from(salt)]);
}

export type Outcome =
	| { kind: "ok"; runMs?: number; images?: number; width?: number; height?: number }
	| { kind: "oom"; runMs?: number }
	| { kind: "error"; message: string; runMs?: number }
	/** Never ends by itself (a long job): only a cancel ends it. */
	| { kind: "hold" };

interface QueuedPrompt {
	readonly id: string;
	readonly graph: unknown;
	readonly foreign: boolean;
	readonly outcome: Outcome;
	startedAt: number;
}

export interface FakeComfyOptions {
	readonly version?: string;
	/** Node classes the server has and the choice lists of their inputs. */
	readonly classes?: Record<string, Record<string, readonly string[]>>;
}

export const DEFAULT_CLASSES: Record<string, Record<string, readonly string[]>> = {
	KSampler: {},
	CheckpointLoaderSimple: { ckpt_name: ["m.safetensors"] },
	CLIPTextEncode: {},
	SaveImage: {},
};

export class FakeComfy {
	version: string;
	readonly classes: Map<string, Record<string, readonly string[]>>;
	/** The server answers (false: the connection is dropped, as for a program that is not running). */
	up = true;
	timeMs = 1_700_000_000_000;
	/** Everything the server was asked to queue, in order, repeats included. */
	readonly submits: { id: string; graph: unknown }[] = [];
	readonly cancels: string[] = [];
	/** `POST /interrupt` calls: a global one has `promptId` undefined. */
	readonly interrupts: { promptId: string | undefined }[] = [];
	/** The outcomes of the factory's own prompts, in the order they are submitted; an empty list means "ok". */
	readonly outcomes: Outcome[] = [];
	/** The prompts that were interrupted while running, by id. */
	readonly interrupted: string[] = [];
	private running: QueuedPrompt | null = null;
	private readonly pending: QueuedPrompt[] = [];
	private readonly history = new Map<string, unknown>();
	private readonly files = new Map<string, Uint8Array>();
	private server: Server | null = null;
	baseUrl = "";
	/** Called at every sleep of the clock, before the scheduler runs (a test acts "between two looks" with it). */
	onSleep: (() => void) | null = null;
	private submittedOurs = 0;

	constructor(options: FakeComfyOptions = {}) {
		this.version = options.version ?? "0.28.0";
		this.classes = new Map(Object.entries(options.classes ?? DEFAULT_CLASSES));
	}

	async listen(): Promise<void> {
		this.server = createServer((request, response) => void this.handle(request, response));
		await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
		const address = this.server.address();
		this.baseUrl = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
	}

	async close(): Promise<void> {
		const server = this.server;
		if (server === null) return;
		this.server = null;
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	// ------------------------------------------------------------------------------------------ what a test sets up

	/** A job the owner sent from the ComfyUI page: it is in the queue like ours, and ours must never touch it. */
	addForeign(id: string, outcome: Outcome = { kind: "hold" }): void {
		const prompt: QueuedPrompt = { id, graph: { foreign: true }, foreign: true, outcome, startedAt: 0 };
		this.pending.push(prompt);
		this.advance();
	}

	/** ComfyUI restarted: queue and history are in memory and are gone. */
	restart(): void {
		this.running = null;
		this.pending.length = 0;
		this.history.clear();
	}

	submitsOf(id: string): number {
		return this.submits.filter((item) => item.id === id).length;
	}

	queueIds(): { running: string[]; pending: string[] } {
		return { running: this.running === null ? [] : [this.running.id], pending: this.pending.map((item) => item.id) };
	}

	historyOf(id: string): unknown {
		return this.history.get(id);
	}

	/** The virtual clock of the adapter: a sleep moves time and lets the server run its jobs. */
	readonly clock: Clock = {
		now: () => new Date(this.timeMs),
		sleep: async (ms) => {
			this.timeMs += ms;
			this.onSleep?.();
			this.advance();
			// Let the HTTP side of the test run in between (one turn of the event loop).
			await new Promise<void>((resolve) => setImmediate(resolve));
		},
	};

	// ------------------------------------------------------------------------------------------ the scheduler

	/** Ends the running job when its time is up and starts the next one. */
	advance(): void {
		for (;;) {
			const run = this.running;
			if (run !== null) {
				if (run.outcome.kind === "hold") return;
				const runMs = run.outcome.runMs ?? 2000;
				if (this.timeMs - run.startedAt < runMs) return;
				this.finish(run);
				this.running = null;
				continue;
			}
			const next = this.pending.shift();
			if (next === undefined) return;
			next.startedAt = this.timeMs;
			this.running = next;
			// A job that takes no time ends in the same step.
			if (next.outcome.kind === "hold" || (next.outcome.runMs ?? 2000) > 0) return;
		}
	}

	private message(event: string, id: string, extra: Record<string, unknown> = {}): [string, Record<string, unknown>] {
		return [event, { prompt_id: id, timestamp: this.timeMs, ...extra }];
	}

	private finish(run: QueuedPrompt): void {
		const start = this.message("execution_start", run.id);
		start[1].timestamp = run.startedAt;
		const outcome = run.outcome;
		if (outcome.kind === "ok") {
			const count = outcome.images ?? 1;
			const images = Array.from({ length: count }, (_unused, index) => {
				const filename = `${run.id}-${index + 1}.png`;
				this.files.set(filename, pngBytes(outcome.width ?? 512, outcome.height ?? 768, `${run.id}-${index}`));
				return { filename, subfolder: "", type: "output" };
			});
			// A preview image of a node that is not an output is `temp` and must never be taken.
			const preview = { filename: `${run.id}-preview.png`, subfolder: "", type: "temp" };
			this.files.set(preview.filename, pngBytes(64, 64));
			this.history.set(run.id, { outputs: { "9": { images }, "10": { images: [preview] } }, status: { status_str: "success", completed: true, messages: [start, this.message("execution_success", run.id)] } });
			return;
		}
		const error = outcome.kind === "oom" ? { exception_type: "torch.OutOfMemoryError", exception_message: "Allocation on device\nThis error means you ran out of memory on your GPU." } : { exception_type: "RuntimeError", exception_message: outcome.kind === "error" ? outcome.message : "" };
		this.history.set(run.id, { outputs: {}, status: { status_str: "error", completed: false, messages: [start, this.message("execution_error", run.id, error)] } });
	}

	private interrupt(run: QueuedPrompt): void {
		this.interrupted.push(run.id);
		const start = this.message("execution_start", run.id);
		start[1].timestamp = run.startedAt;
		this.history.set(run.id, { outputs: {}, status: { status_str: "error", completed: false, messages: [start, this.message("execution_interrupted", run.id)] } });
		this.running = null;
		this.advance();
	}

	// ------------------------------------------------------------------------------------------ HTTP

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (!this.up) {
			request.socket.destroy();
			return;
		}
		const url = new URL(request.url ?? "/", this.baseUrl);
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = chunks.length === 0 ? null : (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
		const send = (status: number, value: unknown): void => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(JSON.stringify(value));
		};
		const method = request.method ?? "GET";
		const path = url.pathname;
		if (method === "GET" && path === "/system_stats") return send(200, { system: { comfyui_version: this.version }, devices: [] });
		const info = /^\/object_info\/(.+)$/u.exec(path);
		if (method === "GET" && info !== null) {
			const name = decodeURIComponent(info[1]!);
			const choices = this.classes.get(name);
			if (choices === undefined) return send(200, {});
			return send(200, { [name]: { input: { required: Object.fromEntries(Object.entries(choices).map(([input, values]) => [input, [values]])) } } });
		}
		if (method === "POST" && path === "/prompt") {
			const id = body?.prompt_id;
			if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id)) return send(400, { error: { type: "invalid_prompt_id" }, node_errors: {} });
			this.submits.push({ id, graph: body?.prompt });
			// ComfyUI queues a repeated id again: nothing here refuses it.
			const outcome = this.outcomes[this.submittedOurs] ?? { kind: "ok" };
			this.submittedOurs += 1;
			this.pending.push({ id, graph: body?.prompt, foreign: false, outcome, startedAt: 0 });
			this.advance();
			return send(200, { prompt_id: id, number: this.submits.length, node_errors: {} });
		}
		if (method === "GET" && path === "/queue") {
			const row = (item: QueuedPrompt): unknown[] => [0, item.id, item.graph, {}, ["9"]];
			return send(200, { queue_running: this.running === null ? [] : [row(this.running)], queue_pending: this.pending.map(row) });
		}
		const history = /^\/history\/(.+)$/u.exec(path);
		if (method === "GET" && history !== null) {
			const item = this.history.get(history[1]!);
			return send(200, item === undefined ? {} : { [history[1]!]: item });
		}
		if (method === "GET" && path === "/view") {
			const bytes = this.files.get(url.searchParams.get("filename") ?? "");
			if (bytes === undefined) {
				response.writeHead(404);
				return void response.end();
			}
			response.writeHead(200, { "content-type": "image/png" });
			return void response.end(Buffer.from(bytes));
		}
		const cancel = /^\/api\/jobs\/([^/]+)\/cancel$/u.exec(path);
		if (method === "POST" && cancel !== null) {
			const id = cancel[1]!;
			this.cancels.push(id);
			if (this.running?.id === id) {
				this.interrupt(this.running);
				return send(200, { cancelled: true });
			}
			const index = this.pending.findIndex((item) => item.id === id);
			if (index >= 0) {
				this.pending.splice(index, 1);
				return send(200, { cancelled: true });
			}
			return send(200, { cancelled: false });
		}
		if (method === "POST" && path === "/interrupt") {
			const promptId = typeof body?.prompt_id === "string" ? body.prompt_id : undefined;
			this.interrupts.push({ promptId });
			if (this.running !== null && (promptId === undefined || promptId === this.running.id)) this.interrupt(this.running);
			return send(200, {});
		}
		response.writeHead(404);
		response.end();
	}
}

// ------------------------------------------------------------------------------------------------ the preset on disk

export const FAKE_GRAPH = {
	"3": { class_type: "KSampler", inputs: { seed: 0, steps: 20, model: ["4", 0], positive: ["6", 0] } },
	"4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m.safetensors" } },
	"6": { class_type: "CLIPTextEncode", inputs: { text: "placeholder", clip: ["4", 1] } },
	"9": { class_type: "SaveImage", inputs: { images: ["3", 0], filename_prefix: "factory" } },
};

export interface PresetFiles {
	readonly workflow: string;
	readonly sha256: string;
}

/** Writes the workflow of the test preset and returns where it is and its hash. */
export async function writeWorkflow(dir: string, graph: unknown = FAKE_GRAPH, name = "txt2img.json"): Promise<PresetFiles> {
	await mkdir(dir, { recursive: true });
	const text = JSON.stringify(graph);
	const workflow = join(dir, name);
	await writeFile(workflow, text);
	return { workflow, sha256: createHash("sha256").update(text).digest("hex") };
}

/** The settings of the test machine's ComfyUI: one preset, `txt2img`, with a text and a step count whitelisted. */
export function comfySettings(options: { baseUrl: string; files: PresetFiles; outputDir: string; modelRoots?: string[]; launch?: ComfyuiSettingsInput["launch"]; extra?: Partial<ComfyuiSettingsInput>; preset?: Record<string, unknown> }): ComfyuiSettings {
	return ComfyuiSettingsSchema.parse({
		baseUrl: options.baseUrl,
		outputDir: options.outputDir,
		modelRoots: options.modelRoots ?? [],
		launch: options.launch ?? null,
		pollMs: 1000,
		unreachableSeconds: 5,
		cancelSeconds: 5,
		startTimeoutSeconds: 30,
		idleSeconds: 60,
		presets: [
			{
				id: "txt2img",
				workflow: options.files.workflow,
				sha256: options.files.sha256,
				vramGb: 12,
				params: [
					{ name: "prompt", type: "string", required: true, maxLength: 200, targets: [{ node: "6", input: "text" }] },
					{ name: "steps", type: "integer", min: 1, max: 50, default: 20, targets: [{ node: "3", input: "steps" }] },
				],
				seed: { targets: [{ node: "3", input: "seed" }] },
				...options.preset,
			},
		],
		...options.extra,
	});
}

// ------------------------------------------------------------------------------------------------ a process table of fakes

/** A process table and a starter that run in memory: what the on-demand start and stop are tested against. */
export class FakeProcesses {
	readonly alive = new Map<number, string>();
	readonly killed: number[] = [];
	readonly started: { command: string; args: readonly string[] }[] = [];
	private nextPid = 4000;
	/** Called when the fake starts a program (the test makes the fake server come up with it). */
	onStart: ((pid: number) => void) | null = null;
	/** The table cannot be read. */
	unreadable = false;

	readonly table: ProcessTable = {
		creationTime: async (pid): Promise<CreationTime> => {
			if (this.unreadable) return { kind: "unreadable", error: "the table is blind (test)" };
			const createdAt = this.alive.get(pid);
			return createdAt === undefined ? { kind: "gone" } : { kind: "ok", createdAt };
		},
	};

	readonly control: ProcessControl = {
		killTree: async (pid) => {
			this.killed.push(pid);
			this.alive.delete(pid);
		},
	};

	readonly spawn: Spawner = async (spec) => {
		this.nextPid += 1;
		const pid = this.nextPid;
		this.alive.set(pid, `created-${pid}`);
		this.started.push({ command: spec.command, args: spec.args });
		this.onStart?.(pid);
		return { pid, kill: () => void this.alive.delete(pid) };
	};

	/** A process of the owner, not started by the factory. */
	ownerProcess(): number {
		this.nextPid += 1;
		this.alive.set(this.nextPid, `created-${this.nextPid}`);
		return this.nextPid;
	}

	/** The pid is now another process (the system reused the number). */
	recycle(pid: number): void {
		this.alive.set(pid, `created-again-${pid}`);
	}
}
