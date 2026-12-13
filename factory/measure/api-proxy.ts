// A small HTTP hop between the executor and the real API of the measuring stack. It does three things and nothing else:
//  - records the arrival time of every worker heartbeat (`POST /workers/<id>/heartbeat`) as the real API would see it, which is what the
//    liveness jitter is made of (gap between two arrivals minus the nominal period);
//  - answers the two artifact routes itself, because the API has no handler for `POST /runs/{run_id}/artifacts` and
//    `PUT /artifacts/{id}/content` yet (api.md lists them; api/handlers has none): the bytes are checksummed and written to a folder, so
//    UploadResults is timed with a real transfer but WITHOUT the server's own database work. The report names this stand-in;
//  - forwards every other request unchanged (register, brief, ...).
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";

import { type CallDeadline, CallTimeout, withDeadline } from "../lib/http-deadline.ts";
import { DEFAULT_CALL_TIMEOUT_MS } from "../worker/client.ts";

export interface ApiProxy {
	readonly baseUrl: string;
	/** Arrival times of heartbeats in seconds on a monotonic clock, in order. */
	readonly heartbeatArrivals: number[];
	readonly uploads: { bytes: number; checksum: string }[];
	/** The status and the start of the answer to the latest worker heartbeat (what the API said, for a failure report). */
	lastHeartbeatAnswer: string;
	close(): Promise<void>;
}

const readBody = async (request: IncomingMessage): Promise<Buffer> => {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
};

const send = (response: ServerResponse, status: number, body: unknown): void => {
	// An answer whose head is already sent cannot change its status: it is cut off, so the caller sees a failed read and not a short answer.
	if (response.headersSent) {
		response.destroy();
		return;
	}
	const text = JSON.stringify(body);
	response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
	response.end(text);
};

export const startApiProxy = async (options: {
	target: string;
	artifactsDir: string;
	now?: () => number;
	/** The time the real API has to answer one request: the worker's own limit for a call at its default heartbeat (worker/client.ts), since the executor behind the proxy gives up then. */
	upstreamTimeoutMs?: number;
	/** Makes the signal that ends a hop to the API; a test passes one it ends itself. */
	deadline?: CallDeadline;
}): Promise<ApiProxy> => {
	const now = options.now ?? (() => performance.now() / 1000);
	const upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
	const target = new URL(options.target);
	await mkdir(options.artifactsDir, { recursive: true });
	const heartbeatArrivals: number[] = [];
	const uploads: { bytes: number; checksum: string }[] = [];
	const state = { lastHeartbeatAnswer: "" };
	const rows = new Map<string, { checksum: string; size: number }>();

	const server: Server = createServer((request, response) => {
		void (async () => {
			const url = request.url ?? "/";
			const method = request.method ?? "GET";
			if (method === "POST" && /^\/workers\/[^/]+\/heartbeat$/u.test(url)) heartbeatArrivals.push(now());
			if (method === "POST" && /^\/runs\/[^/]+\/artifacts$/u.test(url)) {
				const body = JSON.parse((await readBody(request)).toString("utf8")) as { checksum: string; size: number };
				const id = randomUUID();
				rows.set(id, { checksum: body.checksum, size: body.size });
				return send(response, 201, { id, status: "pending" });
			}
			const put = /^\/artifacts\/([^/]+)\/content$/u.exec(url);
			if (method === "PUT" && put !== null) {
				const bytes = await readBody(request);
				const row = rows.get(put[1] as string);
				const checksum = `sha256-${createHash("sha256").update(bytes).digest("hex")}`;
				if (row === undefined || row.size !== bytes.length || row.checksum !== checksum) return send(response, 422, { code: "checksum_mismatch" });
				// One file, overwritten: the disk write of the bytes is part of the timing, and a 20 MB sample does not grow the disk.
				await writeFile(join(options.artifactsDir, "latest"), bytes);
				uploads.push({ bytes: bytes.length, checksum });
				return send(response, 200, { id: put[1], status: "confirmed" });
			}
			// The hop to the real API is under a deadline like every outbound call (lib/http-deadline.ts): an API that holds the request ends in a 504 of
			// the proxy instead of holding the executor's call (which has its own, equal, limit) for ever. An answer that stops half way is cut off, not left open.
			try {
				await withDeadline(options.deadline, upstreamTimeoutMs, `${method} ${url}`, (signal) => new Promise<void>((resolve, reject) => {
					const upstream = httpRequest({ host: target.hostname, port: target.port, path: url, method, headers: request.headers, signal }, (answer) => {
						response.writeHead(answer.statusCode ?? 502, answer.headers);
						if (/^\/workers\/[^/]+\/heartbeat$/u.test(url)) {
							const parts: Buffer[] = [];
							answer.on("data", (chunk: Buffer) => parts.push(chunk));
							answer.on("end", () => { state.lastHeartbeatAnswer = `${answer.statusCode} ${Buffer.concat(parts).toString("utf8").slice(0, 400)}`; });
						}
						answer.on("error", reject);
						answer.on("end", resolve);
						answer.pipe(response);
					});
					upstream.on("error", reject);
					request.pipe(upstream);
				}));
			} catch (error) {
				send(response, error instanceof CallTimeout ? 504 : 502, { code: error instanceof CallTimeout ? "proxy_timeout" : "proxy_failed" });
			}
		})().catch(() => send(response, 500, { code: "proxy_failed" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	return {
		baseUrl: `http://127.0.0.1:${port}`,
		heartbeatArrivals,
		uploads,
		get lastHeartbeatAnswer() { return state.lastHeartbeatAnswer; },
		close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
	};
};
