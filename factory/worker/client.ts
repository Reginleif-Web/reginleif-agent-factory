// The worker's client of the API (api.md "Worker and artifact endpoints"; modules.md `F/worker/client.ts`). Built over the
// route table's paths and the schemas of `contracts/`: the request bodies are parsed with the contract's own schemas before they
// leave, so a drifted shape fails here and not at the server. The worker holds no database access; everything it leaves on
// the server goes through this client with the worker token, which is read from the credential store for each call and is
// never kept in a field, a log line or an error text.
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { StartInputSchema } from "../adapters/api.ts";
import { ActivityError, CONTRACT_VERSION } from "../contracts/machine-activities.ts";
import { PROVIDERS } from "../contracts/providers.ts";
import { MACHINE_RUN_ROLES } from "../contracts/run-roles.ts";
import { artifactUploadRequestSchema } from "../contracts/schemas/index.ts";
import { runBriefSchema } from "../contracts/schemas/run-brief.ts";
import { type CallDeadline, withDeadline } from "../lib/http-deadline.ts";
import { DEFAULT_HEARTBEAT_MS } from "./settings.ts";

/** What the server knows about a run and the worker needs to carry it out. The worker decides none of it. */
export const RunBriefSchema = StartInputSchema.pick({ role: true, agentId: true, prompt: true, model: true, rights: true, maxSeconds: true, extraNetworkHosts: true }).extend({
	/** A run of a task on this machine has a machine role; the chief engineer's roles never reach a worker. */
	role: z.enum(MACHINE_RUN_ROLES),
	/** The server's run id: the key of the artifact routes. */
	runId: z.string().min(1),
	taskId: z.string().min(1),
	provider: z.enum(PROVIDERS),
	/** The task branch of this run's worktree. The server names it, so PrepareWorkspace and PublishArtifacts agree. */
	branch: z.string().min(1),
	/** Automated checks of the project's policy, by id. Commands are data of the server, never of the agent. */
	checks: z
		.array(z.object({ checkId: z.string().min(1), command: z.string().min(1), args: z.array(z.string()).default([]), timeoutSeconds: z.number().positive().optional() }))
		.default([]),
});
export type RunBrief = z.output<typeof RunBriefSchema>;

/**
 * The wire of `GET /runs/{execution_id}/brief` is snake_case like every other worker route (contracts/schemas/run-brief.ts, the one
 * schema the server answers with); the worker works with its own camelCase `RunBrief`. The wire is checked against the contract
 * first, so a drifted key is named as the contract's, then read into the worker's type.
 */
export const readRunBrief = (wire: unknown): RunBrief => {
	const brief = runBriefSchema.parse(wire);
	return RunBriefSchema.parse({
		runId: brief.run_id, taskId: brief.task_id, role: brief.role, agentId: brief.agent_id, provider: brief.provider, branch: brief.branch,
		prompt: brief.prompt, model: brief.model, rights: brief.rights, maxSeconds: brief.max_seconds, extraNetworkHosts: brief.extra_network_hosts,
		checks: brief.checks.map((check) => ({ checkId: check.check_id, command: check.command, args: check.args, ...(check.timeout_seconds === undefined ? {} : { timeoutSeconds: check.timeout_seconds }) })),
	});
};

export interface RegisterInput {
	readonly machineId: string;
	readonly name: string;
	readonly platform: string;
	readonly capabilities: Readonly<Record<string, unknown>>;
	readonly version: string;
}

export interface Registered {
	readonly workerId: string;
	readonly status: "online" | "outdated";
	readonly contractRange: { readonly min: string; readonly max: string };
}

export interface ArtifactUpload {
	readonly artifactType: "log" | "result" | "report" | "check_log" | "file";
	readonly bytes: Buffer;
	/** `sha256-<hex>` of the bytes. */
	readonly checksum: string;
	readonly clientUploadId: string;
	readonly metadata: Readonly<Record<string, unknown>>;
}

/** A `stop_run` order of the server for a run on this machine (database.md "Where a right can live"); `orderId` is its outbox row. */
export interface StopOrderView {
	readonly orderId: string;
	readonly runId: string;
	readonly executionId: string;
}

export interface StopResultView {
	readonly orderId: string;
	readonly confirmed: boolean;
}

export interface HeartbeatAnswer {
	/** The server's clock, which the adapters' clock check compares with this machine's. */
	readonly serverTime: Date;
	readonly tokenExpiresAt: Date | null;
	/** The stop orders still open for this machine's runs; absent from an older server (none). */
	readonly stopOrders?: readonly StopOrderView[];
}

/** The registry token of one run, as the worker holds it: the secret is handed to the run's hook and kept nowhere else. */
export interface RunToken {
	readonly runId: string;
	readonly token: string;
	readonly expiresAt: Date;
}

export interface WorkerApi {
	register(input: RegisterInput): Promise<Registered>;
	/** Reports the live runs and the results of stop orders carried out; answers with the server's clock and the stop orders still open. */
	heartbeat(workerId: string, runIds: readonly string[], stopResults?: readonly StopResultView[]): Promise<HeartbeatAnswer>;
	brief(executionId: string): Promise<RunBrief>;
	/**
	 * The registry token the server binds to this run (`POST /runs/{execution_id}/registry-token`): for a Claude run's permission hook only,
	 * never for the agent's environment. A call revokes the run's earlier token. `runId` is the server's run id, the key of the rights routes.
	 */
	runToken(executionId: string): Promise<RunToken>;
	/** Creates the pending artifact row (a repeat of `clientUploadId` returns the same row) and sends the bytes. Returns the artifact id. */
	uploadArtifact(runId: string, upload: ArtifactUpload): Promise<string>;
}

/**
 * How many heartbeat intervals one API call may last. The liveness schedule marks a machine silent after a few missed heartbeats
 * (settings.ts `heartbeatMs`), and the heartbeat is the call this limit protects: a call that has not answered in two intervals has
 * already cost the machine one beat, and waiting longer only adds more. A call that ends this way is a transport failure (`NetworkError`),
 * which the activities retry.
 */
export const CALL_TIMEOUT_HEARTBEATS = 2;
/** The time a call has at the default heartbeat; also the least any call has, whatever the heartbeat: a short one (a test, a measurement) must not shorten what a slow server needs. */
export const DEFAULT_CALL_TIMEOUT_MS = CALL_TIMEOUT_HEARTBEATS * DEFAULT_HEARTBEAT_MS;
/**
 * The slowest uplink an artifact upload is expected to run at, bytes per second (1 Mbit/s: a poor home or mobile uplink). The bytes of an
 * upload get the time their size needs at this speed on top of a call's own: no size limit is set by the worker (`artifacts.maxBytes` is
 * the server's), so the time must follow the size, or a large file would be cut off while it is still going through.
 */
export const UPLOAD_FLOOR_BYTES_PER_SECOND = 128 * 1024;

/** The time one API call has, from the heartbeat interval of the settings. */
export const callTimeoutOf = (heartbeatMs: number): number => Math.max(CALL_TIMEOUT_HEARTBEATS * heartbeatMs, DEFAULT_CALL_TIMEOUT_MS);

export interface WorkerApiDeps {
	readonly baseUrl: string;
	readonly token: () => Promise<string>;
	readonly fetch?: typeof fetch;
	/** The time one call has (`callTimeoutOf(heartbeatMs)`); the default is the one of the default heartbeat. */
	readonly callTimeoutMs?: number;
	/** Makes the signal that ends a call; a test passes one it ends itself. */
	readonly deadline?: CallDeadline;
}

/** A refusal of the server that is not an outage (4xx): the request itself is wrong or not allowed. */
export class WorkerApiRefused extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = "WorkerApiRefused";
		this.status = status;
	}
}

const NOT_AN_OUTAGE = new Set([400, 401, 403, 404, 409, 410, 413, 422]);

export function createWorkerApi(deps: WorkerApiDeps): WorkerApi {
	const doFetch = deps.fetch ?? fetch;
	const base = deps.baseUrl.replace(/\/+$/u, "");

	const callTimeoutMs = deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;

	/** One call. A network failure is `NetworkError`, an outage or an overloaded server `ApiUnavailable` (both retried); a refusal is `WorkerApiRefused`. */
	const call = async (method: string, path: string, options: { body?: string | Uint8Array; contentType?: string; idempotent?: boolean; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<unknown> => {
		const token = await deps.token();
		const headers: Record<string, string> = { Authorization: `Bearer ${token}`, "X-Factory-Contract": String(CONTRACT_VERSION), ...options.headers };
		if (options.contentType !== undefined) headers["Content-Type"] = options.contentType;
		if (options.idempotent === true) headers["Idempotency-Key"] ??= randomUUID();
		let status: number;
		let text: string;
		try {
			// The whole exchange is under the deadline, the body of the answer included: a server that stops half way ends the call too.
			({ status, text } = await withDeadline(deps.deadline, options.timeoutMs ?? callTimeoutMs, `${method} ${path}`, async (signal) => {
				const response = await doFetch(`${base}${path}`, { method, headers, body: options.body, signal });
				// The body of a refusal is read only to finish the exchange; its failure does not change the status.
				const read = response.status >= 200 && response.status < 300 ? await response.text() : await response.text().catch(() => "");
				return { status: response.status, text: read };
			}));
		} catch (error) {
			// The text of a transport error names the address, never the token (it is a header).
			throw new ActivityError("NetworkError", `${method} ${path}: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (status >= 200 && status < 300) return text === "" ? null : (JSON.parse(text) as unknown);
		if (NOT_AN_OUTAGE.has(status)) throw new WorkerApiRefused(status, `${method} ${path} was refused with ${status}`);
		throw new ActivityError("ApiUnavailable", `${method} ${path} answered ${status}`);
	};

	const asObject = (value: unknown, what: string): Record<string, unknown> => {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ActivityError("ApiUnavailable", `${what}: the answer is not an object`);
		return value as Record<string, unknown>;
	};
	const date = (value: unknown): Date | null => {
		if (typeof value !== "string") return null;
		const parsed = new Date(value);
		return Number.isNaN(parsed.getTime()) ? null : parsed;
	};

	return {
		async register(input) {
			const answer = asObject(
				await call("POST", "/workers/register", {
					contentType: "application/json",
					idempotent: true,
					// One key per machine: a repeat of the registration is safe and returns the same row (api.md).
					headers: { "Idempotency-Key": `register:${input.machineId}` },
					body: JSON.stringify({ machine_id: input.machineId, name: input.name, platform: input.platform, capabilities: input.capabilities, version: input.version, contract_version: CONTRACT_VERSION }),
				}),
				"register",
			);
			const range = asObject(answer.contract_range, "register");
			if (typeof answer.worker_id !== "string" || (answer.status !== "online" && answer.status !== "outdated")) throw new ActivityError("ApiUnavailable", "register: unexpected answer");
			return { workerId: answer.worker_id, status: answer.status, contractRange: { min: String(range.min), max: String(range.max) } };
		},
		async heartbeat(workerId, runIds, stopResults = []) {
			const body = { run_ids: [...runIds], ...(stopResults.length === 0 ? {} : { stop_results: stopResults.map((result) => ({ order_id: result.orderId, confirmed: result.confirmed })) }) };
			const answer = asObject(await call("POST", `/workers/${encodeURIComponent(workerId)}/heartbeat`, { contentType: "application/json", idempotent: true, body: JSON.stringify(body) }), "heartbeat");
			const serverTime = date(answer.server_time);
			if (serverTime === null) throw new ActivityError("ApiUnavailable", "heartbeat: no server time in the answer");
			const stopOrders: StopOrderView[] = [];
			for (const item of Array.isArray(answer.stop_orders) ? (answer.stop_orders as unknown[]) : []) {
				const order = item as Record<string, unknown> | null;
				// An order that cannot be read is skipped, never guessed: it stays open on the server and comes again.
				if (order !== null && typeof order.order_id === "string" && typeof order.run_id === "string" && typeof order.execution_id === "string") {
					stopOrders.push({ orderId: order.order_id, runId: order.run_id, executionId: order.execution_id });
				}
			}
			return { serverTime, tokenExpiresAt: date(answer.token_expires_at), stopOrders };
		},
		async brief(executionId) {
			const answer = await call("GET", `/runs/${encodeURIComponent(executionId)}/brief`);
			try {
				return readRunBrief(answer);
			} catch (error) {
				if (!(error instanceof z.ZodError)) throw error;
				throw new ActivityError("ApiUnavailable", `brief of ${executionId}: ${error.issues.slice(0, 3).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
			}
		},
		async runToken(executionId) {
			// No body and no Idempotency-Key: a repeat is meant to make a new token and revoke the earlier one (api.md).
			const answer = asObject(await call("POST", `/runs/${encodeURIComponent(executionId)}/registry-token`), "registry token");
			const expiresAt = date(answer.expires_at);
			if (typeof answer.run_id !== "string" || answer.run_id === "" || typeof answer.secret !== "string" || answer.secret === "" || expiresAt === null) {
				throw new ActivityError("ApiUnavailable", `registry token of ${executionId}: unexpected answer`);
			}
			return { runId: answer.run_id, token: answer.secret, expiresAt };
		},
		async uploadArtifact(runId, upload) {
			const request = artifactUploadRequestSchema.parse({ artifact_type: upload.artifactType, size: upload.bytes.length, checksum: upload.checksum, client_upload_id: upload.clientUploadId, metadata: upload.metadata });
			const row = asObject(await call("POST", `/runs/${encodeURIComponent(runId)}/artifacts`, { contentType: "application/json", idempotent: true, body: JSON.stringify(request) }), "artifact");
			if (typeof row.id !== "string") throw new ActivityError("ApiUnavailable", "artifact: no id in the answer");
			await call("PUT", `/artifacts/${encodeURIComponent(row.id)}/content`, {
				contentType: "application/octet-stream",
				idempotent: true,
				// Content-Length is the length of the body, which `fetch` sets itself.
				headers: { "Idempotency-Key": `content:${upload.clientUploadId}` },
				body: new Uint8Array(upload.bytes),
				timeoutMs: callTimeoutMs + Math.ceil(upload.bytes.length / UPLOAD_FLOOR_BYTES_PER_SECOND) * 1000,
			});
			return row.id;
		},
	};
}
