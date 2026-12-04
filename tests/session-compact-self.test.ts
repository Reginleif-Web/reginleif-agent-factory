import { describe, expect, test } from "bun:test";

import { runCli } from "../src/cli.js";
import { messagesFor } from "../src/messages.js";
import { createMemoryRuntime } from "./fakes/memory-runtime.js";

// `raf session compact` with no arguments: the agent asks the terminal relay of its own session to compact it after the turn.
// The relay is a fake: no real terminal is ever contacted.

const SESSION = "148888c2-d5a1-4504-8180-6ac277cb290e";
const TOKEN = "ab".repeat(32);
const PORT = 41234;
const RECORD_PATH = `/home/test/.raf/terminals/${SESSION}.json`;
const ACCEPTED = 202;

type Request = { url: string; method: string; headers: Record<string, string>; body?: string };

const RELAY_TIMEOUT_MS = 5000;

const setup = (options: { env?: boolean; record?: unknown; status?: number; fail?: boolean; hang?: boolean } = {}) => {
	const harness = createMemoryRuntime();
	// The injected timer: it fires at once when the relay hangs, and otherwise never (it ends only when the command cancels it).
	const timers: number[] = [];
	harness.runtime.clock.sleep = (milliseconds, cancel) => {
		timers.push(milliseconds);
		return options.hang === true ? Promise.resolve() : new Promise<void>((resolve) => cancel?.addEventListener("abort", () => resolve()));
	};
	if (options.env !== false) harness.environment.set("CLAUDE_CODE_SESSION_ID", SESSION);
	const record = "record" in options ? options.record : { schemaVersion: 1, session: SESSION, generation: "g1", pid: 1, childPid: 2, port: PORT, token: TOKEN, cwd: "/repo" };
	if (record !== undefined) harness.fs.seed(RECORD_PATH, JSON.stringify(record));
	const requests: Request[] = [];
	harness.runtime.http = {
		request: async (url, init) => {
			requests.push({ url, method: init.method, headers: init.headers, body: init.body });
			if (options.fail === true) throw new Error("connect ECONNREFUSED");
			if (options.hang === true) return new Promise(() => undefined);
			return { status: options.status ?? ACCEPTED, json: async () => ({ queued: true }) };
		},
	};
	return { harness, requests, timers };
};

const run = async (harness: ReturnType<typeof createMemoryRuntime>, args: string[] = ["session", "compact"]) => {
	const output: string[] = [];
	const code = await runCli(args, (line) => output.push(line), harness.runtime);
	return { code, output: output.map((line) => JSON.parse(line) as Record<string, unknown>) };
};

describe("raf session compact (own session)", () => {
	test("posts the exact compact command to the relay port of its own session with the token", async () => {
		const { harness, requests } = setup();
		const result = await run(harness);
		expect(result.code).toBe(0);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toBe(`http://127.0.0.1:${PORT}/command`);
		expect(requests[0]?.method).toBe("POST");
		expect(requests[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
		expect(requests[0]?.body).toBe('{"name":"compact"}');
		expect(result.output[0]).toEqual({ session: SESSION, queued: true, message: "Compaction will run after the current turn ends." });
	});

	test("prints the confirmation in the user's language", async () => {
		const { harness } = setup();
		harness.runtime.language = "ru";
		const result = await run(harness);
		expect(result.code).toBe(0);
		const message = result.output[0]?.message;
		// The Russian text comes from the Russian catalog: it is Cyrillic and differs from the English one.
		expect(message).toBe(messagesFor("ru").session.compactQueued());
		expect(message).not.toBe(messagesFor("en").session.compactQueued());
		expect(String(message)).toMatch(/\p{Script=Cyrillic}/u);
	});

	test("outside a raf session (no session id in the environment) it fails without any request", async () => {
		const { harness, requests } = setup({ env: false });
		const result = await run(harness);
		expect(result.code).not.toBe(0);
		expect(result.output[0]).toMatchObject({ error: { code: "session-not-in-session" } });
		expect(requests).toEqual([]);
	});

	test("a session id that is not a plain id never reaches the file path", async () => {
		const { harness, requests } = setup();
		harness.environment.set("CLAUDE_CODE_SESSION_ID", "../escape");
		const result = await run(harness);
		expect(result.code).not.toBe(0);
		expect(result.output[0]).toMatchObject({ error: { code: "session-not-in-session" } });
		expect(requests).toEqual([]);
	});

	test("a session without a relay record fails with a clear error", async () => {
		const { harness, requests } = setup({ record: undefined });
		const result = await run(harness);
		expect(result.code).not.toBe(0);
		expect(result.output[0]).toMatchObject({ error: { code: "session-no-relay" } });
		expect(requests).toEqual([]);
	});

	test("a relay record with a bad token or port is not used", async () => {
		for (const record of [{ session: SESSION, port: PORT, token: "short" }, { session: SESSION, port: 0, token: TOKEN }, { session: "other", port: PORT, token: TOKEN }, "not an object"]) {
			const { harness, requests } = setup({ record });
			const result = await run(harness);
			expect(result.code).not.toBe(0);
			expect(result.output[0]).toMatchObject({ error: { code: "session-no-relay" } });
			expect(requests).toEqual([]);
		}
	});

	test("a relay that refuses the request is a failure that names the status", async () => {
		const { harness } = setup({ status: 401 });
		const result = await run(harness);
		expect(result.code).not.toBe(0);
		expect(result.output[0]).toMatchObject({ error: { code: "session-relay-refused" } });
		expect(JSON.stringify(result.output[0])).toContain("401");
	});

	test("a relay that cannot be reached is a failure", async () => {
		const { harness } = setup({ fail: true });
		const result = await run(harness);
		expect(result.code).not.toBe(0);
		expect(result.output[0]).toMatchObject({ error: { code: "session-relay-unreachable" } });
	});

	test("a relay that never answers ends as unreachable after the timeout, on the injected timer", async () => {
		const { harness, timers } = setup({ hang: true });
		const result = await run(harness);
		expect(result.code).not.toBe(0);
		expect(result.output[0]).toMatchObject({ error: { code: "session-relay-unreachable" } });
		expect(timers).toEqual([RELAY_TIMEOUT_MS]);
	});

	test("the timer is armed for the request and a prompt answer wins", async () => {
		const { harness, timers } = setup();
		const result = await run(harness);
		expect(result.code).toBe(0);
		expect(timers).toEqual([RELAY_TIMEOUT_MS]);
	});

	test("the existing form with a session id still goes to the hook path, not the relay", async () => {
		const { harness, requests } = setup();
		const result = await run(harness, ["session", "compact", "unknown-session"]);
		expect(result.code).not.toBe(0);
		expect(requests).toEqual([]);
	});
});
