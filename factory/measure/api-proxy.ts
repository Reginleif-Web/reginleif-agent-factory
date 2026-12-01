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
	const text = JSON.stringify(body);
	response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
	response.end(text);
};

export const startApiProxy = async (options: { target: string; artifactsDir: string; now?: () => number }): Promise<ApiProxy> => {
	const now = options.now ?? (() => performance.now() / 1000);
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
			const upstream = httpRequest({ host: target.hostname, port: target.port, path: url, method, headers: request.headers }, (answer) => {
				response.writeHead(answer.statusCode ?? 502, answer.headers);
				if (/^\/workers\/[^/]+\/heartbeat$/u.test(url)) {
					const parts: Buffer[] = [];
					answer.on("data", (chunk: Buffer) => parts.push(chunk));
					answer.on("end", () => { state.lastHeartbeatAnswer = `${answer.statusCode} ${Buffer.concat(parts).toString("utf8").slice(0, 400)}`; });
				}
				answer.pipe(response);
			});
			upstream.on("error", () => send(response, 502, { code: "proxy_failed" }));
			request.pipe(upstream);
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
