import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import type { OwnedDir } from "../deploy/owned.ts";
import { checkForSubject, type Right } from "../rights/check.ts";
import { readCall } from "../rights/call-reading.ts";
import { createGitRunner, limiter, REPLAY_CONCURRENCY, type GitExec, type GitRun, type GitRunner } from "../rights/git-reads.ts";
import { exactOnlyBecause, resolveScope } from "../rights/grant-scope.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { TEST_CALL_KEY } from "./test-call-key.ts";

// The API never blocks its event loop on a child process (rights/git-reads.ts): the replay of a git call that the rights check makes is
// asynchronous end to end, bounded in how many run at once, and asked once per call of one request. A synchronous git of up to 10 s would
// stop every other request and the heartbeats of the API while it ran. No real sleeps here beyond the fake git's own controlled delay.
const bash = (command: string): Right => ({ action: "tool", target: "Bash", conditions: { tool_input: { command } } });
const FAKE_GIT = fileURLToPath(new URL("./fakes/slow-git.ts", import.meta.url));
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** A promise that is settled by hand, to hold a fake process open for exactly as long as the test wants. */
const gate = (): { open: () => void; wait: Promise<void> } => {
	let open!: () => void;
	const wait = new Promise<void>((resolve) => { open = resolve; });
	return { open, wait };
};

describe("the bound on how many replays run at once", () => {
	it("the limiter lets at most N jobs run, in the order they came, and a newcomer cannot pass a place that is being handed over", async () => {
		const run = limiter(2);
		const holds = Array.from({ length: 5 }, gate);
		const started: number[] = [];
		let running = 0, peak = 0;
		const jobs = holds.map((hold, index) => run(async () => {
			running += 1; peak = Math.max(peak, running); started.push(index);
			await hold.wait;
			running -= 1;
		}));
		await turn();
		assert.deepEqual(started, [0, 1], "two run, three wait");
		holds[0]!.open();
		// A job that is asked in the very turn in which a place is handed over waits behind the three that came first.
		const late = run(async () => { started.push(99); });
		await turn();
		assert.deepEqual(started, [0, 1, 2], "the place went to the first waiting job, not to the newcomer");
		for (const hold of holds) hold.open();
		await Promise.all([...jobs, late]);
		assert.deepEqual(started, [0, 1, 2, 3, 4, 99]);
		assert.equal(peak, 2);
	});

	it("a job that fails gives its place back", async () => {
		const run = limiter(1);
		await assert.rejects(run(async () => { throw new Error("boom"); }), /boom/);
		assert.equal(await run(async () => "next"), "next");
	});

	it("the bound of the runner is derived from the cores, leaves one free and is never below one", () => {
		assert.ok(Number.isInteger(REPLAY_CONCURRENCY) && REPLAY_CONCURRENCY >= 1);
	});

	it("a runner starts at most `limit` processes at once, and the answer is the process's own: lines, status, never an exception", async () => {
		const holds: ReturnType<typeof gate>[] = [];
		let running = 0, peak = 0;
		const seen: { file: string; args: readonly string[]; cwd: unknown; timeout: unknown; maxBuffer: unknown; env: NodeJS.ProcessEnv | undefined }[] = [];
		const exec: GitExec = async (file, args, options) => {
			const hold = gate(); holds.push(hold);
			running += 1; peak = Math.max(peak, running);
			seen.push({ file, args, cwd: options.cwd, timeout: options.timeout, maxBuffer: options.maxBuffer, env: options.env });
			await hold.wait;
			running -= 1;
			return args.includes("fail") ? { ok: false, status: 1 } : args.includes("slow") ? { ok: false, status: null } : { ok: true, stdout: "a.ts\0b/c.ts\0\nd.ts\n" };
		};
		const previous = process.env.GIT_DIR;
		process.env.GIT_DIR = "somewhere-else";
		try {
			const runner = createGitRunner({ exec, limit: 2 });
			const asked = ["one", "fail", "slow", "four", "five"].map((word) => runner("W", ["status", word]));
			await turn();
			assert.equal(holds.length, 2, "only two processes were started");
			for (let index = 0; index < 5; index += 1) { await turn(); holds[index]?.open(); await turn(); }
			const answers = await Promise.all(asked);
			assert.equal(peak, 2);
			assert.deepEqual(answers.map((answer) => answer.ok), [true, false, false, true, true]);
			assert.deepEqual(answers[0], { ok: true, lines: ["a.ts", "b/c.ts", "d.ts"] });
			assert.deepEqual(answers[1], { ok: false, status: 1 });
			assert.deepEqual(answers[2], { ok: false, status: null }, "a timeout or a failure to run has no status");
			// The same limits as the synchronous replay had: its worktree, 10 s, 32 MiB, no repository location from the API's own environment.
			const first = seen[0]!;
			assert.equal(first.file, "git");
			assert.equal(first.cwd, "W");
			assert.equal(first.timeout, 10_000);
			assert.equal(first.maxBuffer, 32 * 1024 * 1024);
			assert.equal(first.env?.GIT_DIR, undefined);
			assert.equal(first.env?.GIT_OPTIONAL_LOCKS, "0");
			assert.equal(first.env?.GIT_TERMINAL_PROMPT, "0");
			assert.deepEqual(first.args.slice(-2), ["status", "one"]);
			assert.ok(first.args.includes("core.hooksPath=/dev/null"), "the worker's inert configuration is on every call");
		} finally {
			if (previous === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = previous;
		}
	});
});

/**
 * A runner that counts what it is asked, answers every listing with one harmless path (and `for-each-ref`, whether the repository replaces
 * objects, with none), and can hold its answers. `asked` holds the listings only: what the repository's call was asked for, once per call.
 */
const countingRunner = (hold?: Promise<void>) => {
	const asked: string[][] = [];
	let running = 0, peak = 0;
	const runner: GitRunner = async (_worktree, args) => {
		if (args[0] === "for-each-ref") return { ok: true, lines: [] } satisfies GitRun;
		asked.push([...args]);
		running += 1; peak = Math.max(peak, running);
		if (hold) await hold;
		running -= 1;
		return { ok: true, lines: ["src/a.ts"] } satisfies GitRun;
	};
	return { runner, asked, peak: () => peak };
};

describe("a call is replayed once per request, and every decision is the same as before", () => {
	let scratch: OwnedDir;
	before(async () => { scratch = await makeScratch("git-replay-"); });
	after(async () => { await disposeScratch(scratch); });

	it("reading the widths and checking the call against a grant ask git once for one call", async () => {
		const { runner, asked } = countingRunner();
		const call = bash("git diff -p");
		const reading = await readCall(call, { worktree: scratch.path, git: runner });
		assert.deepEqual([reading.widths.command?.scope, reading.widths.tool?.scope], ["command", "tool"]);
		const grants = [{ id: "g1", right: bash("git log"), scope: "command", scopeKey: "git log" }, { id: "g2", right: bash("ls"), scope: "tool", scopeKey: "Bash" }, { id: "g3", right: bash("ls"), scope: "tool", scopeKey: "Bash" }];
		const answer = await checkForSubject(store(grants) as never, subject(scratch.path), call, new Date(0), { key: TEST_CALL_KEY, git: runner });
		assert.deepEqual(answer, { allowed: true, source: "grant", ref: "g2" });
		assert.equal(asked.length, 1, `git was asked ${asked.length} times: ${asked.map((args) => args.join(" ")).join(" | ")}`);
		assert.ok(asked[0]!.includes("--raw"));
	});

	it("calls that are judged at the same time share one asking; another call object is another call", async () => {
		const release = gate();
		const { runner, asked } = countingRunner(release.wait);
		const call = bash("git diff -p");
		const bound = { worktree: scratch.path, git: runner };
		const together = Promise.all([exactOnlyBecause(call, bound), exactOnlyBecause(call, bound), resolveScope(call, "tool", bound)]);
		await turn();
		release.open();
		const [first, second, resolved] = await together;
		assert.equal(first, undefined);
		assert.equal(second, undefined);
		assert.equal(resolved.scope, "tool");
		assert.equal(asked.length, 1);
		assert.equal(await exactOnlyBecause(bash("git diff -p"), bound), undefined);
		assert.equal(asked.length, 2, "a call made later is asked again: nothing is kept past the call object");
	});

	it("when git cannot be asked (fails, times out, too much output) the call is exact-only, as before", async () => {
		for (const failure of [{ ok: false, status: null }, { ok: false, status: 128 }] as const) {
			const runner: GitRunner = async () => failure;
			assert.match(await exactOnlyBecause(bash("git diff -p"), { worktree: scratch.path, git: runner }) ?? "", /git could not list the files the call prints/);
			assert.equal((await resolveScope(bash("git diff -p"), "command", { worktree: scratch.path, git: runner })).scope, "exact");
		}
	});

	it("a secret by name that git lists keeps the call exact-only", async () => {
		const runner: GitRunner = async (_worktree, args) => ({ ok: true, lines: args[0] === "for-each-ref" ? [] : ["src/a.ts", "config/.env"] });
		assert.match(await exactOnlyBecause(bash("git diff -p"), { worktree: scratch.path, git: runner }) ?? "", /\.env, a secret by name/);
	});

	it("independent calls at the same time never run more git than the bound", async () => {
		const holds: ReturnType<typeof gate>[] = [];
		let running = 0, peak = 0;
		const exec: GitExec = async (_file, args) => {
			if (args.includes("for-each-ref")) return { ok: true, stdout: "" };
			const hold = gate(); holds.push(hold);
			running += 1; peak = Math.max(peak, running);
			await hold.wait;
			running -= 1;
			return { ok: true, stdout: "src/a.ts\0" };
		};
		const runner = createGitRunner({ exec, limit: 2 });
		const answers = Promise.all(Array.from({ length: 6 }, (_, index) => exactOnlyBecause(bash(`git diff -p -- src/f${index}.ts`), { worktree: scratch.path, git: runner })));
		for (let index = 0; index < 6; index += 1) { while (holds.length <= index) await turn(); holds[index]!.open(); }
		assert.deepEqual(await answers, Array(6).fill(undefined));
		assert.equal(peak, 2);
	});
});

const subject = (worktree: string) => ({ projectId: "project", taskId: "task", participant: "p", agentId: "agent", sessionRef: null, worktree });
const store = (grants: Record<string, unknown>[]) => ({
	agents: { lock: async () => {}, get: async () => ({ configuration: {} }) }, policies: { effective: async () => undefined }, rightsSuspensions: { openForAgent: async () => undefined },
	registry: { lock: async () => {}, records: { list: async () => [], consumePermission: async () => null } },
	roleAssignments: { listForTask: async () => [] }, roles: { get: async () => undefined },
	rightGrants: { list: async () => grants.map((grant) => ({ taskId: "task", participant: "p", endedAt: null, callDigest: null, ...grant })) },
});

describe("the API process starts no child process synchronously", () => {
	// The principle, not the one site: every file the API loads (the import closure of api/main.ts) is read, and none may wait for a child process
	// with the event loop. process-hygiene/hidden-process.ts is the one file that defines the synchronous forms; the API does not call them
	// (its process table read and its exit sweep run only inside a guarded test run, where a ledger is named by the environment).
	const ROOT = fileURLToPath(new URL("..", import.meta.url));
	const WAITS = /\b(spawnSync|execFileSync|execSync|spawnSyncHidden|execFileSyncHidden|readProcessTable|sweepLedger|Atomics\.wait)\b/u;
	const closure = (entry: string): string[] => {
		const seen = new Set<string>(), queue = [join(ROOT, entry)];
		for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
			if (seen.has(file) || !existsSync(file)) continue;
			seen.add(file);
			for (const match of readFileSync(file, "utf8").matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/gu)) queue.push(resolve(dirname(file), match[1]!));
		}
		return [...seen].map((file) => relative(ROOT, file).split(sep).join("/")).sort();
	};

	it("no file of the API's import closure calls a synchronous child process", () => {
		const files = closure("api/main.ts");
		assert.ok(files.includes("rights/git-reads.ts") && files.includes("api/main.ts") && files.length > 50, "the closure was found");
		const offenders = files.filter((file) => file !== "process-hygiene/hidden-process.ts" && WAITS.test(readFileSync(join(ROOT, file), "utf8")));
		assert.deepEqual(offenders, []);
	});
});

describe("the event loop goes on while git runs", () => {
	// A real child process (the fake git below is a node program that sleeps by itself), a real http server in this process: the check is the
	// handler of one route, and a second route answers at once. With a synchronous replay the second route is not answered until git has ended.
	const DELAY_MS = 800;
	const BOUND_MS = 300;
	let scratch: OwnedDir;
	before(async () => { scratch = await makeScratch("git-replay-"); });
	after(async () => { await disposeScratch(scratch); });

	it("another request is answered promptly while a slow git of the rights check is running", async () => {
		const runner = createGitRunner({ file: process.execPath, prefixArgs: [FAKE_GIT], limit: 1 });
		const grants = [{ id: "g", right: bash("ls"), scope: "tool", scopeKey: "Bash" }];
		const tx = store(grants);
		let checking!: () => void;
		const checkStarted = new Promise<void>((resolve) => { checking = resolve; });
		const server = createServer((request, response) => {
			if (request.url === "/ping") { response.end("pong"); return; }
			checking();
			checkForSubject(tx as never, subject(scratch.path), bash("git diff -p"), new Date(0), { key: TEST_CALL_KEY, git: runner })
				.then((answer) => response.end(JSON.stringify(answer)), (error: unknown) => { response.statusCode = 500; response.end(String(error)); });
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const previous = { delay: process.env.FAKE_GIT_DELAY_MS, out: process.env.FAKE_GIT_STDOUT };
		process.env.FAKE_GIT_DELAY_MS = String(DELAY_MS);
		process.env.FAKE_GIT_STDOUT = "src/a.ts\\0";
		try {
			const began = performance.now();
			const slow = fetch(`${base}/check`).then(async (answer) => ({ body: await answer.text(), took: performance.now() - began }));
			await checkStarted;
			// Gaps between the turns of the event loop while the check runs: a blocked loop shows as one gap as long as the replay.
			let last = performance.now(), widest = 0;
			const watch = setInterval(() => { const now = performance.now(); widest = Math.max(widest, now - last); last = now; }, 10);
			const pingBegan = performance.now();
			const pong = await (await fetch(`${base}/ping`)).text();
			const pingTook = performance.now() - pingBegan;
			const finished = await slow;
			clearInterval(watch);
			assert.equal(pong, "pong");
			assert.deepEqual(JSON.parse(finished.body), { allowed: true, source: "grant", ref: "g" }, "the decision is the same as with the synchronous replay");
			assert.ok(finished.took >= DELAY_MS * 0.9, `the replay really was slow (${Math.round(finished.took)} ms)`);
			assert.ok(pingTook < BOUND_MS, `another request waited ${Math.round(pingTook)} ms for a git that takes ${DELAY_MS} ms`);
			assert.ok(widest < BOUND_MS, `the event loop stood still for ${Math.round(widest)} ms`);
		} finally {
			if (previous.delay === undefined) delete process.env.FAKE_GIT_DELAY_MS; else process.env.FAKE_GIT_DELAY_MS = previous.delay;
			if (previous.out === undefined) delete process.env.FAKE_GIT_STDOUT; else process.env.FAKE_GIT_STDOUT = previous.out;
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
