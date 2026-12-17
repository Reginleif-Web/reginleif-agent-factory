// Every outbound HTTP call of the factory ends: a peer that accepts the connection and never answers (or stops in the middle of the
// body) holds the call for ever unless the call carries a deadline. Each site is checked against a local server that never answers,
// and the deadline is injected (a signal the test aborts itself), so nothing here waits on a clock. A last test scans the sources:
// a file that makes an outbound HTTP call without `withDeadline` fails it, so a new site cannot be added without one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { ActivityError } from "../contracts/machine-activities.ts";
import { runJoin, type JoinDeps } from "../deploy/join.ts";
import { type CallDeadline, CallTimeout, withDeadline } from "../lib/http-deadline.ts";
import { startApiProxy } from "../measure/api-proxy.ts";
import { apiCall } from "../measure/accept/compose.ts";
import { httpEmbedderTransport } from "../registry/embedder-client.ts";
import { CALL_TIMEOUT_HEARTBEATS, DEFAULT_CALL_TIMEOUT_MS, UPLOAD_FLOOR_BYTES_PER_SECOND, callTimeoutOf, createWorkerApi } from "../worker/client.ts";
import { memoryCredentials } from "../worker/credentials.ts";
import { DEFAULT_HEARTBEAT_MS } from "../worker/settings.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import type { OwnedDir } from "../deploy/owned.ts";

/** A deadline the test ends itself: it records what each call was given and aborts when told, as the platform timer would after that time. */
const manualDeadline = () => {
	const controllers: AbortController[] = [];
	const asked: number[] = [];
	const deadline: CallDeadline = (ms) => {
		asked.push(ms);
		const controller = new AbortController();
		controllers.push(controller);
		return controller.signal;
	};
	return { deadline, asked, expire: () => controllers.forEach((controller) => controller.abort(new DOMException("the deadline passed", "TimeoutError"))) };
};

/** A server that takes every request and holds it: `stalls` of a body means it sends the head and half a body and then stops. */
const silentServer = async (mode: "never-answers" | "stalls-in-the-body") => {
	const gates: { promise: Promise<void>; open: () => void }[] = [];
	const gate = (n: number) => {
		while (gates.length <= n) {
			let open: () => void = () => undefined;
			const promise = new Promise<void>((resolve) => { open = resolve; });
			gates.push({ promise, open });
		}
		return gates[n]!;
	};
	let count = 0;
	const server: Server = createServer((_request: IncomingMessage, response: ServerResponse) => {
		if (mode === "stalls-in-the-body") {
			response.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
			response.write('{"half":');
		}
		gate(count).open();
		count += 1;
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		/** Resolves when the n-th request (from 0) has reached the server. */
		reached: (n = 0): Promise<void> => gate(n).promise,
		close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
	};
};

let scratch: OwnedDir;
let held: { close: () => Promise<void> }[];
beforeEach(async () => {
	scratch = await makeScratch("af-deadline-");
	held = [];
});
afterEach(async () => {
	for (const server of held) await server.close();
	await disposeScratch(scratch);
});
const silent = async (mode: Parameters<typeof silentServer>[0]) => {
	const server = await silentServer(mode);
	held.push(server);
	return server;
};

describe("withDeadline", () => {
	test("an abort comes out as CallTimeout, with the time it was given; any other failure and a result pass unchanged", async () => {
		const timer = manualDeadline();
		const pending = withDeadline(timer.deadline, 1234, "GET /x", (signal) => new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error))));
		timer.expire();
		await assert.rejects(pending, (error: unknown) => error instanceof CallTimeout && error.ms === 1234 && /GET \/x had no complete answer within 1234 ms/u.test(error.message));
		assert.deepEqual(timer.asked, [1234]);
		await assert.rejects(withDeadline(timer.deadline, 5, "x", async () => { throw new TypeError("refused"); }), TypeError);
		assert.equal(await withDeadline(undefined, 50, "x", async () => 7), 7);
		await assert.rejects(withDeadline(undefined, 0, "x", async () => 1), RangeError);
	});
});

describe("the worker's API client", () => {
	const api = (base: string, timer: ReturnType<typeof manualDeadline>) => createWorkerApi({ baseUrl: base, token: async () => "t", deadline: timer.deadline });

	test("the time a call has follows the heartbeat: two intervals, never less than the default", () => {
		assert.equal(DEFAULT_CALL_TIMEOUT_MS, CALL_TIMEOUT_HEARTBEATS * DEFAULT_HEARTBEAT_MS);
		assert.equal(callTimeoutOf(DEFAULT_HEARTBEAT_MS), DEFAULT_CALL_TIMEOUT_MS);
		assert.equal(callTimeoutOf(600_000), 2 * 600_000);
		assert.equal(callTimeoutOf(1000), DEFAULT_CALL_TIMEOUT_MS, "a short heartbeat (a test, a measurement) does not shorten what a slow server needs");
	});

	test("a server that never answers ends the call with the NetworkError the activities retry", async () => {
		const server = await silent("never-answers");
		const timer = manualDeadline();
		const call = api(server.base, timer).heartbeat("w1", []);
		await server.reached();
		timer.expire();
		await assert.rejects(call, (error: unknown) => error instanceof ActivityError && error.kind === "NetworkError" && /no complete answer within 30000 ms/u.test(error.message) && error.retryable);
		assert.deepEqual(timer.asked, [DEFAULT_CALL_TIMEOUT_MS]);
	});

	test("a server that stops in the middle of the answer's body ends the call the same way", async () => {
		const server = await silent("stalls-in-the-body");
		const timer = manualDeadline();
		const call = api(server.base, timer).brief("exec-1");
		await server.reached();
		timer.expire();
		await assert.rejects(call, (error: unknown) => error instanceof ActivityError && error.kind === "NetworkError");
	});

	test("every call carries a signal; the bytes of an upload get the time its size needs at the floor speed, on top of a call's own", async () => {
		const seen: { url: string; signal: AbortSignal | null | undefined }[] = [];
		const fetched: typeof fetch = async (input, init) => {
			seen.push({ url: String(input), signal: init?.signal });
			return new Response(String(input).endsWith("/content") ? "{}" : JSON.stringify({ id: "art-1" }), { status: 200 });
		};
		const timer = manualDeadline();
		const worker = createWorkerApi({ baseUrl: "http://api.invalid", token: async () => "t", fetch: fetched, deadline: timer.deadline });
		const bytes = Buffer.alloc(5 * UPLOAD_FLOOR_BYTES_PER_SECOND + 1);
		await worker.uploadArtifact("run-1", { artifactType: "log", bytes, checksum: `sha256-${"0".repeat(64)}`, clientUploadId: randomUUID(), metadata: {} });
		assert.equal(seen.length, 2);
		for (const call of seen) assert.ok(call.signal instanceof AbortSignal, `${call.url} has no signal`);
		assert.deepEqual(timer.asked, [DEFAULT_CALL_TIMEOUT_MS, DEFAULT_CALL_TIMEOUT_MS + 6 * 1000]);
	});
});

describe("the proxy of the measuring stack", () => {
	test("an upstream that never answers is answered with a 504 and the proxy stays usable", async () => {
		const upstream = await silent("never-answers");
		const timer = manualDeadline();
		const proxy = await startApiProxy({ target: upstream.base, artifactsDir: join(scratch.path, "art"), deadline: timer.deadline });
		held.push(proxy);
		const answered = fetch(`${proxy.baseUrl}/projects`);
		await upstream.reached();
		timer.expire();
		const response = await answered;
		assert.equal(response.status, 504);
		assert.deepEqual(await response.json(), { code: "proxy_timeout" });
		assert.equal(timer.asked.length, 1);
		assert.equal(timer.asked[0], DEFAULT_CALL_TIMEOUT_MS);
		// The proxy answers its own routes after the upstream failed.
		const own = await fetch(`${proxy.baseUrl}/runs/r1/artifacts`, { method: "POST", body: JSON.stringify({ checksum: "c", size: 1 }) });
		assert.equal(own.status, 201);
	});

	test("an upstream that stops in the middle of its answer ends the answer, never leaves it open", async () => {
		const upstream = await silent("stalls-in-the-body");
		const timer = manualDeadline();
		const proxy = await startApiProxy({ target: upstream.base, artifactsDir: join(scratch.path, "art"), deadline: timer.deadline });
		held.push(proxy);
		const answered = fetch(`${proxy.baseUrl}/projects`);
		await upstream.reached();
		const response = await answered;
		const body = response.text();
		timer.expire();
		await assert.rejects(body);
	});
});

describe("joining a machine", () => {
	test("a server that never answers is the \"could not be reached\" exit, not a join that never ends", async () => {
		const server = await silent("never-answers");
		const timer = manualDeadline();
		const files = new Map<string, string>([["root/worker.json", JSON.stringify({
			machineId: "m1", name: "m1", platform: "windows", api: { baseUrl: server.base }, temporal: { address: "proxy.invalid:7234", tls: null }, credentials: { prefix: "AF" },
			rafHomes: ["/raf"], worktreesRoot: "/wt", repositories: [{ url: "https://example.invalid/r.git", path: "/repo", remotes: {} }],
		})]]);
		const out: string[] = [];
		const err: string[] = [];
		const deps: JoinDeps = {
			readText: async (path) => files.get(path) ?? null, readCode: async () => "code\n", credentials: () => memoryCredentials({}), fetch, deadline: timer.deadline,
			version: "test", out: (line) => out.push(line), err: (text) => err.push(text),
		};
		const joined = runJoin(["--factory-root", "root"], deps);
		await server.reached();
		timer.expire();
		assert.equal(await joined, 7);
		assert.match(err.join(""), /the server could not be reached: .*no complete answer within 30000 ms/u);
		assert.deepEqual(out, []);
	});
});

describe("the embedder client", () => {
	test("an embedder that never answers is a failed call with its time named", async () => {
		const server = await silent("never-answers");
		const timer = manualDeadline();
		const transport = httpEmbedderTransport(server.base, fetch, { deadline: timer.deadline });
		const call = transport(["a text"]);
		await server.reached();
		timer.expire();
		await assert.rejects(call, (error: unknown) => error instanceof CallTimeout && /embedder/u.test(error.message));
		assert.equal(timer.asked.length, 1);
	});
});

describe("the acceptance harness", () => {
	test("a call of the API that never answers ends", async () => {
		const server = await silent("never-answers");
		const timer = manualDeadline();
		const call = apiCall({ apiBase: server.base } as never, "token", "GET", "/tasks", undefined, timer.deadline);
		await server.reached();
		timer.expire();
		await assert.rejects(call, CallTimeout);
	});
});

describe("every outbound HTTP call is made under a deadline", () => {
	// The class, not the sites: a source file of the factory that makes an outbound HTTP call must route it through `withDeadline`.
	// Servers (`createServer`) and the tests are not calls out. Found by their call shapes: `fetch(`, a `fetch` taken as a dependency and
	// called, `http(s).request`/`get`, and the named imports of those.
	const ROOT = fileURLToPath(new URL("..", import.meta.url));
	const SKIP = new Set(["node_modules", "tests", ".git", "deploy/proxy"]);
	const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = join(dir, entry.name);
		const rel = relative(ROOT, full).replaceAll("\\", "/");
		if (SKIP.has(entry.name) || SKIP.has(rel)) return [];
		if (entry.isDirectory()) return sources(full);
		return entry.name.endsWith(".ts") ? [full] : [];
	});
	const CALLS_OUT = /\b(?:await\s+)?(?:deps\.fetch|doFetch|fetcher|globalThis\.fetch|fetch)\(|\bhttps?Request\(|\bhttps?\.(?:request|get)\(|from "node:https?"[^\n]*\brequest\b/u;

	test("no source file calls out without withDeadline", () => {
		const offenders = sources(ROOT)
			.filter((file) => {
				const text = readFileSync(file, "utf8");
				return CALLS_OUT.test(text.replace(/\/\/[^\n]*/gu, "")) && !text.includes("withDeadline(");
			})
			.map((file) => relative(ROOT, file).replaceAll("\\", "/"));
		assert.deepEqual(offenders, []);
	});
});
