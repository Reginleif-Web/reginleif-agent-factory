// ComfyUI's HTTP interface, as far as the factory uses it (read in ComfyUI 0.28, `server.py`, `execution.py`):
//   GET  /system_stats            the version and the devices
//   GET  /object_info/{class}     one node class: its inputs, and for a combo input the values the server has (model files among them)
//   POST /prompt                  a graph with a client-chosen `prompt_id` (a canonical lower-case UUID). A repeat of an id is NOT refused: the
//                                 server queues it again, so "never queued twice" is the caller's duty (look at /history and /queue first)
//   GET  /queue                   `queue_running` and `queue_pending`: lists of [number, prompt_id, ...]
//   GET  /history/{prompt_id}     {} while the prompt is unfinished or unknown; else the outputs and the `status` (history is in memory: a restart loses it)
//   GET  /view                    one output file
//   POST /api/jobs/{id}/cancel    cancels ONE job by id, running or pending, and does nothing for an id that is finished or unknown
// There is deliberately no call of `POST /interrupt` here: without a `prompt_id` it stops whatever runs, which may be the owner's own job.
// The module has no state; every call takes the address from its settings, and `fetch` is a port so a test answers with a fake server.
import { z } from "zod";

export class ComfyUnreachable extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ComfyUnreachable";
	}
}

/** The server answered, with a status that is not the one wanted. */
export class ComfyRefused extends Error {
	readonly status: number;
	readonly body: string;
	constructor(what: string, status: number, body: string) {
		super(`ComfyUI refused ${what} (${status}): ${body.slice(0, 400)}`);
		this.name = "ComfyRefused";
		this.status = status;
		this.body = body;
	}
}

/** A prompt id the server takes: the canonical lower-case hyphenated UUID (`validate_job_id`). */
export const PROMPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface OutputFile {
	readonly filename: string;
	readonly subfolder: string;
	readonly type: string;
}

export interface HistoryEntry {
	/** The prompt ended without an error. */
	readonly succeeded: boolean;
	/** The prompt ended with an error (including an interruption). */
	readonly error: { readonly kind: "interrupted" | "error"; readonly type: string; readonly message: string } | null;
	/** Files of the output nodes (`type: "output"`; previews are `temp` and never taken). */
	readonly files: readonly OutputFile[];
	/** The server's own times of the start and the end of the run, in ms; null when it did not say. */
	readonly startedAtMs: number | null;
	readonly endedAtMs: number | null;
}

export interface QueueState {
	readonly running: readonly string[];
	readonly pending: readonly string[];
}

export interface ComfyClient {
	systemStats(): Promise<{ readonly version: string }>;
	/** The node class as `/object_info/{class}` describes it; null when the server has no such class. */
	nodeInfo(nodeClass: string): Promise<unknown | null>;
	submit(promptId: string, graph: unknown): Promise<void>;
	queue(): Promise<QueueState>;
	history(promptId: string): Promise<HistoryEntry | null>;
	view(file: OutputFile): Promise<Uint8Array>;
	/** Cancels this one job, wherever it is. True when the server says it cancelled something. */
	cancel(promptId: string): Promise<boolean>;
}

const queueItem = z.array(z.unknown()).transform((item) => (typeof item[1] === "string" ? item[1] : ""));
const QueueSchema = z.object({ queue_running: z.array(queueItem).default([]), queue_pending: z.array(queueItem).default([]) });
const StatsSchema = z.object({ system: z.object({ comfyui_version: z.string() }) });
const ImageSchema = z.object({ filename: z.string().min(1), subfolder: z.string().default(""), type: z.string() });
const MessageSchema = z.tuple([z.string(), z.record(z.string(), z.unknown())]);
const HistoryItemSchema = z.object({
	outputs: z.record(z.string(), z.object({ images: z.array(ImageSchema).optional() }).passthrough()).default({}),
	status: z.object({ status_str: z.string().optional(), completed: z.boolean().optional(), messages: z.array(z.unknown()).default([]) }).nullable().optional(),
});

const numberOf = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** The facts of a `/history/{id}` item that the adapter acts on. */
export function parseHistoryItem(raw: unknown): HistoryEntry {
	const item = HistoryItemSchema.parse(raw);
	const messages = (item.status?.messages ?? []).flatMap((message) => {
		const parsed = MessageSchema.safeParse(message);
		return parsed.success ? [parsed.data] : [];
	});
	const named = (name: string) => messages.find(([event]) => event === name)?.[1];
	const errored = named("execution_error");
	const interrupted = named("execution_interrupted");
	const failedByStatus = item.status?.status_str === "error";
	const error: HistoryEntry["error"] =
		errored !== undefined
			? { kind: "error", type: textOf(errored.exception_type), message: textOf(errored.exception_message) }
			: interrupted !== undefined
				? { kind: "interrupted", type: "", message: "the job was interrupted in ComfyUI" }
				: failedByStatus
					? { kind: "error", type: "", message: "ComfyUI ended the job with an error and gave no message" }
					: null;
	const files = Object.values(item.outputs).flatMap((output) => (output.images ?? []).filter((image) => image.type === "output"));
	const end = errored ?? interrupted ?? named("execution_success");
	return {
		succeeded: error === null,
		error,
		files,
		startedAtMs: numberOf(named("execution_start")?.timestamp),
		endedAtMs: numberOf(end?.timestamp),
	};
}

export interface ComfyClientOptions {
	readonly baseUrl: string;
	readonly fetch?: typeof fetch;
	/** Longest wait for one small request. Estimate: every call but `/view` answers from memory; a loaded server still answers in seconds. */
	readonly requestTimeoutMs?: number;
	/** Longest wait for one output file (a large image is read from disk). */
	readonly fileTimeoutMs?: number;
}

export function createComfyClient(options: ComfyClientOptions): ComfyClient {
	const doFetch = options.fetch ?? fetch;
	const base = options.baseUrl.replace(/\/+$/u, "");
	const timeout = options.requestTimeoutMs ?? 15_000;
	const fileTimeout = options.fileTimeoutMs ?? 120_000;

	const call = async (what: string, path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<Response> => {
		try {
			return await doFetch(`${base}${path}`, {
				method: init.method ?? "GET",
				...(init.body === undefined ? {} : { body: JSON.stringify(init.body), headers: { "content-type": "application/json" } }),
				signal: AbortSignal.timeout(init.timeoutMs ?? timeout),
			});
		} catch (error) {
			throw new ComfyUnreachable(`ComfyUI did not answer ${what}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	const json = async (what: string, response: Response): Promise<unknown> => {
		const text = await response.text();
		if (!response.ok) throw new ComfyRefused(what, response.status, text);
		try {
			return JSON.parse(text) as unknown;
		} catch {
			throw new ComfyRefused(what, response.status, `not JSON: ${text}`);
		}
	};
	const checkId = (promptId: string): string => {
		if (!PROMPT_ID.test(promptId)) throw new Error(`not a prompt id: ${promptId}`);
		return promptId;
	};

	return {
		async systemStats() {
			const stats = StatsSchema.safeParse(await json("system_stats", await call("system_stats", "/system_stats")));
			if (!stats.success) throw new ComfyRefused("system_stats", 200, "no ComfyUI version in the answer");
			return { version: stats.data.system.comfyui_version };
		},
		async nodeInfo(nodeClass) {
			const answer = (await json(`object_info/${nodeClass}`, await call("object_info", `/object_info/${encodeURIComponent(nodeClass)}`))) as Record<string, unknown>;
			return answer[nodeClass] ?? null;
		},
		async submit(promptId, graph) {
			const response = await call("the job", "/prompt", { method: "POST", body: { prompt: graph, prompt_id: checkId(promptId), client_id: "agent-factory" } });
			await json("the job", response);
		},
		async queue() {
			const queue = QueueSchema.parse(await json("queue", await call("queue", "/queue")));
			return { running: queue.queue_running, pending: queue.queue_pending };
		},
		async history(promptId) {
			const answer = (await json("history", await call("history", `/history/${checkId(promptId)}`))) as Record<string, unknown>;
			const item = answer[promptId];
			return item === undefined ? null : parseHistoryItem(item);
		},
		async view(file) {
			const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder, type: file.type });
			const response = await call("an output file", `/view?${query.toString()}`, { timeoutMs: fileTimeout });
			if (!response.ok) throw new ComfyRefused("an output file", response.status, await response.text());
			return new Uint8Array(await response.arrayBuffer());
		},
		async cancel(promptId) {
			const answer = (await json("the cancel", await call("the cancel", `/api/jobs/${checkId(promptId)}/cancel`, { method: "POST" }))) as { cancelled?: unknown };
			return answer.cancelled === true;
		},
	};
}
