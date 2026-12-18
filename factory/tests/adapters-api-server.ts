// A fake model API for the tests: a real HTTP server on this machine's loopback (no real API is ever called). It records what it was sent.
import * as http from "node:http";
import type { AddressInfo } from "node:net";

export interface SeenRequest {
	readonly method: string;
	readonly url: string;
	readonly headers: http.IncomingHttpHeaders;
	readonly body: string;
}

export interface FakeApiServer {
	readonly url: string;
	readonly requests: SeenRequest[];
	/** Resolves with the first request, when it has arrived. */
	readonly firstRequest: Promise<SeenRequest>;
	close(): Promise<void>;
}

export type Reply = { readonly status: number; readonly headers?: Record<string, string>; readonly body: string } | "hang";

export async function startFakeApi(reply: (request: SeenRequest, index: number) => Reply): Promise<FakeApiServer> {
	const requests: SeenRequest[] = [];
	let arrived: (request: SeenRequest) => void = () => undefined;
	const firstRequest = new Promise<SeenRequest>((resolve) => {
		arrived = resolve;
	});
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const seen: SeenRequest = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
			requests.push(seen);
			arrived(seen);
			const answer = reply(seen, requests.length - 1);
			if (answer === "hang") return;
			res.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
			res.end(answer.body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		firstRequest,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
