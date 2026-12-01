// The Codex adapter against the real `codex-run.py` (its JSON interface, its supervisor, its job folder), with a test program
// instead of `codex`: the contract between the two, which the in-memory stand-in of the other tests cannot prove. The job
// folder, the models cache and the home folder of every run are disposable folders (mkdtemp, removed in `finally`); the real
// `codex`, the real Codex login and the real jobs folder are never touched. Python is the one on the machine.
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawnHidden as spawn, spawnSyncHidden as spawnSync } from "../process-hygiene/hidden-process.ts";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { AdapterError, type AgentAdapter, type CommandRunner } from "../adapters/api.ts";
import { BUSY_PREFIX, createCodexAdapter } from "../adapters/codex/adapter.ts";
import { CODEX_RUN_JSON_VERSION, CodexRunError, createCodexRunClient, type CodexRunClient } from "../adapters/codex/client.ts";
import { parseCodexSettings, type CodexSettings } from "../adapters/codex/settings.ts";
import { freeDiskBytes, nodeCommandRunner, questionEnv, systemClock } from "../adapters/node-ports.ts";
import { CodexStore, FakeVisibility, finalMessage, goodReport, startInput } from "./adapters-codex-helpers.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const REPO = path.resolve(import.meta.dirname, "..", "..");
const CODEX_RUN = path.join(REPO, "features", "codex", "tools", "codex-run.py");
const FAKE_CODEX = path.join(import.meta.dirname, "fakes", "fake-codex.ts");

const python = ((): string => {
	const found = spawnSync("python", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
	return found.stdout.trim();
})();

const LUNA_CACHE = { models: [{ slug: "gpt-6.1-terra", visibility: "list", supported_reasoning_levels: [{ effort: "high" }, { effort: "medium" }] }] };

/**
 * `start` and `reply` of codex-run.py refuse when Codex usage cannot be read (the owner's budget rule, fail-closed). The
 * guard reads the session logs of the folder CODEX_RUN_SESSIONS_DIR names (the mechanism of test_codex_budget.py); here it is
 * a disposable folder with one rollout whose token_count record says the weekly window is at 1% and resets in three days,
 * well under the caps (70% a window, 10 points a day), so the real supervisor starts the job and the real ~/.codex is never read.
 */
async function writeBudgetRollout(sessionsDir: string): Promise<void> {
	const now = Date.now();
	const record = {
		timestamp: new Date(now).toISOString(),
		type: "event_msg",
		payload: {
			type: "token_count",
			info: null,
			rate_limits: {
				limit_id: "codex",
				primary: { used_percent: 1.0, window_minutes: 300, resets_at: Math.floor(now / 1000) + 3600 },
				secondary: { used_percent: 1.0, window_minutes: 10080, resets_at: Math.floor(now / 1000) + 3 * 86400 },
			},
		},
	};
	const dir = path.join(sessionsDir, "2026", "12", "01");
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(path.join(dir, "rollout-budget.jsonl"), `${JSON.stringify({ type: "session_meta" })}\n${JSON.stringify(record)}\n`);
}

interface RealWorld {
	readonly root: string;
	readonly settings: CodexSettings;
	readonly client: CodexRunClient;
	readonly adapter: AgentAdapter;
	readonly worktree: string;
	readonly jobsDir: string;
	/** Environment of the test program of the next job (the supervisor inherits it from the call that starts it). */
	readonly agentEnv: Record<string, string>;
	readonly visibility: FakeVisibility;
	store(executionId: string): CodexStore;
	dispose(): Promise<void>;
}

/**
 * A program that stands in for `codex`: it runs fake-codex.ts with the arguments it was given. It runs on node and not on
 * python: a Store python started from a batch file leaves its children outside the job object of the supervisor, which
 * would hide whether a cancel ends everything a job started.
 */
async function codexProgram(directory: string): Promise<string> {
	const program = path.join(directory, process.platform === "win32" ? "codex-test-program.cmd" : "codex-test-program");
	if (process.platform === "win32") await fs.writeFile(program, `@echo off\r\n"${process.execPath}" "${FAKE_CODEX}" %*\r\n`);
	else await fs.writeFile(program, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX}" "$@"\n`, { mode: 0o755 });
	return program;
}

async function makeRealWorld(): Promise<RealWorld> {
	const owned = await makeScratch("codex-contract-");
	const root = owned.path;
	const jobsDir = path.join(root, "jobs");
	const home = path.join(root, "home");
	const executionsRoot = path.join(root, "executions");
	const worktree = path.join(root, "work");
	for (const dir of [jobsDir, home, executionsRoot, path.join(worktree, ".git"), path.join(root, "bin")]) await fs.mkdir(dir, { recursive: true });
	const modelsCache = path.join(root, "models_cache.json");
	await fs.writeFile(modelsCache, JSON.stringify(LUNA_CACHE));
	const sessionsDir = path.join(root, "sessions");
	await writeBudgetRollout(sessionsDir);
	const codexPath = await codexProgram(path.join(root, "bin"));
	const settings = parseCodexSettings({ pythonPath: python, codexRunPath: CODEX_RUN, codexPath, jobsDir, gitPath: "git", ghPath: null, allowedModels: ["terra"], executionsRoot, minFreeGb: 0, prices: null });
	const agentEnv: Record<string, string> = {};
	const commands: CommandRunner = {
		run: (file, args, options = {}) =>
			new Promise((resolve) => {
				const env: NodeJS.ProcessEnv = { ...questionEnv(), CODEX_RUN_JOBS_DIR: jobsDir, CODEX_RUN_MODELS_CACHE: modelsCache, CODEX_RUN_SESSIONS_DIR: sessionsDir, USERPROFILE: home, HOME: home, ...agentEnv };
				let stdout = "";
				let stderr = "";
				const child = spawn(file, [...args], { env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
				const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 30_000);
				child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
				child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
				child.on("error", (error) => {
					clearTimeout(timer);
					resolve({ code: -1, stdout, stderr: stderr + error.message });
				});
				child.on("close", (code) => {
					clearTimeout(timer);
					resolve({ code: code ?? -1, stdout, stderr });
				});
			}),
	};
	const client = createCodexRunClient({ commands, settings });
	const stores = new Map<string, CodexStore>();
	const store = (executionId: string): CodexStore => {
		let existing = stores.get(executionId);
		if (existing === undefined) {
			existing = new CodexStore(path.join(executionsRoot, executionId));
			stores.set(executionId, existing);
		}
		return existing;
	};
	const visibility = new FakeVisibility();
	const adapter = createCodexAdapter({ settings, openFolder: store, client, visibility, commands: nodeCommandRunner, clock: systemClock, serverTime: async () => new Date(), freeDiskBytes });
	return {
		root,
		settings,
		client,
		adapter,
		worktree,
		jobsDir,
		agentEnv,
		visibility,
		store,
		dispose: () => disposeScratch(owned),
	};
}

const withWorld = async (run: (world: RealWorld) => Promise<void>): Promise<void> => {
	const world = await makeRealWorld();
	try {
		await run(world);
	} finally {
		// A job that is still running must not outlive the test: ask it to stop, by the supervisor, then remove the folders.
		const left = await world.client.list({ active: true }).catch(() => ({ jobs: [] }));
		for (const job of left.jobs) await world.client.cancel(job.job).catch(() => undefined);
		await world.dispose();
	}
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `attach` until the job has ended (a real wait on the real supervisor; bounded). */
async function untilEnded(adapter: AgentAdapter, executionId: string): Promise<void> {
	const deadline = Date.now() + 90_000;
	while ((await adapter.attach(executionId)) === "attach") {
		assert.ok(Date.now() < deadline, "the job did not end");
		await sleep(100);
	}
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("the real script answers `check` on interface version 1, and the client reads it", async () => {
	assert.ok(python.length > 0, "python is on the PATH");
	await withWorld(async (world) => {
		assert.equal(CODEX_RUN_JSON_VERSION, 1);
		const facts = await world.client.check();
		assert.equal(facts.account.allowed, true);
		assert.deepEqual(facts.models.terra, { slug: "gpt-6.1-terra", efforts: ["high", "medium"] });
		assert.equal(facts.models.luna, null);
		assert.equal(path.resolve(facts.jobs_dir), path.resolve(world.jobsDir));
		assert.equal(facts.jobs_dir_writable, true);
		assert.equal(facts.identity_readable, true);
		assert.equal(facts.codex_program !== null && path.resolve(facts.codex_program) === path.resolve(world.settings.codexPath), true);
		const checks = await world.adapter.validateEnvironment({ model: "terra:high", repositoryPath: world.worktree });
		assert.deepEqual(checks.map((check) => `${check.name}:${check.status}`), [
			"codex.executable:pass",
			"codex.supervisor:pass",
			"codex.jobs-folder:pass",
			"codex.identity:pass",
			"codex.account:pass",
			"codex.model:pass",
			"codex.repository-private:pass",
			"common.git:pass",
			"common.disk:pass",
			"common.clock:pass",
			"common.repository:pass",
		]);
	});
});

test("the real script: unknown job, a path as a job id, and a script that answers with another version are named errors", async () => {
	await withWorld(async (world) => {
		assert.equal(await world.client.status("20260101-000000-abcd"), null);
		assert.equal(await world.client.status("../escape"), null);
		assert.equal(await world.client.cleanup("20260101-000000-abcd"), false);
		const wrongVersion = createCodexRunClient({
			settings: world.settings,
			commands: { run: async () => ({ code: 0, stdout: JSON.stringify({ version: 2, ok: true, command: "check" }), stderr: "" }) },
		});
		await assert.rejects(wrongVersion.check(), (error: unknown) => error instanceof CodexRunError && error.code === "version");
		const notJson = createCodexRunClient({ settings: world.settings, commands: { run: async () => ({ code: 0, stdout: "usage: codex-run.py", stderr: "" }) } });
		await assert.rejects(notJson.check(), (error: unknown) => error instanceof CodexRunError && error.code === "bad_reply");
		const missing = createCodexRunClient({ settings: world.settings, commands: { run: async () => ({ code: -1, stdout: "", stderr: "ENOENT" }) } });
		await assert.rejects(missing.check(), (error: unknown) => error instanceof CodexRunError && error.code === "unreachable");
		const wrongShape = createCodexRunClient({ settings: world.settings, commands: { run: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, ok: true, command: "check", account: "yes" }), stderr: "" }) } });
		await assert.rejects(wrongShape.check(), (error: unknown) => error instanceof CodexRunError && error.code === "bad_reply");
	});
});

test("a job runs from start to a collected report, with usage, output and cleanup, through the real supervisor", async () => {
	await withWorld(async (world) => {
		const reportFile = path.join(world.root, "report.md");
		await fs.writeFile(reportFile, finalMessage(goodReport));
		Object.assign(world.agentEnv, { FAKE_CODEX_REPORT_FILE: reportFile, FAKE_CODEX_TOKENS: "1200,300" });

		const started = await world.adapter.start(startInput(world, { executionId: "exec-real-1", maxSeconds: 600 }));
		const view = await world.client.status(started.launchId);
		assert.ok(view);
		assert.deepEqual([view.tag, view.factory, view.run_seconds, view.read_only, view.line, view.effort], ["exec-real-1", true, 600, false, "terra", "high"]);
		assert.equal(path.resolve(view.job_dir), path.resolve(path.join(world.jobsDir, started.launchId)));

		await untilEnded(world.adapter, "exec-real-1");
		const collected = await world.adapter.collectResult("exec-real-1");
		assert.equal(collected.outcome.status, "collected");
		assert.equal(collected.usage.tokensIn, 1200);
		assert.equal(collected.usage.tokensOut, 300);
		assert.equal(collected.usage.model, "gpt-6.1-terra");
		const status = await world.adapter.getStatus("exec-real-1");
		assert.equal(status.state, "exited");
		const output = await world.adapter.streamOutput("exec-real-1", 0);
		assert.match(output.chunks.map((chunk) => chunk.text).join(""), /thread\.started/u);
		assert.equal(output.nextOffset, status.outputBytes);

		const job = await world.client.status(started.launchId);
		assert.ok(job);
		assert.equal(job.restarts, 0);
		assert.ok(job.supervisor.created !== null && job.codex.created !== null, "both processes were recorded with their creation time");

		// the supervisor needs a moment to exit after it wrote the end; the adapter's cleanup says so until it has
		const deadline = Date.now() + 30_000;
		for (;;) {
			try {
				await world.adapter.cleanup("exec-real-1");
				break;
			} catch (error) {
				assert.ok(error instanceof AdapterError && /still exiting/u.test(error.message) && Date.now() < deadline, String(error));
				await sleep(50);
			}
		}
		assert.equal(await world.client.status(started.launchId), null, "the job folder is gone");
	});
});

test("one job at a time through the real supervisor; a cancel by identity ends the job and everything it started", async () => {
	await withWorld(async (world) => {
		const pidFile = path.join(world.root, "child.pid");
		Object.assign(world.agentEnv, { FAKE_CODEX_CHILD_PID: pidFile, FAKE_CODEX_WAIT: "1" });
		const first = await world.adapter.start(startInput(world, { executionId: "exec-real-a" }));
		const deadline = Date.now() + 60_000;
		while (!(await fs.stat(pidFile).then(() => true, () => false))) {
			assert.ok(Date.now() < deadline, "the test program did not start its child");
			await sleep(50);
		}
		const childPid = Number(await fs.readFile(pidFile, "utf8"));
		try {
			assert.equal(await world.adapter.attach("exec-real-a"), "attach");
			await assert.rejects(world.adapter.start(startInput(world, { executionId: "exec-real-b" })), (error: unknown) => error instanceof AdapterError && error.message.startsWith(BUSY_PREFIX) && error.message.includes(first.launchId));
			assert.equal(world.visibility.asked.length >= 2, true);

			assert.deepEqual(await world.adapter.cancel("exec-real-a"), { endConfirmed: true });
			assert.deepEqual(await world.adapter.cancel("exec-real-a"), { endConfirmed: true }, "idempotent");
			assert.equal((await world.client.status(first.launchId))?.status, "cancelled");
			const collected = await world.adapter.collectResult("exec-real-a");
			assert.deepEqual(collected.outcome, { status: "died", reason: "the job was cancelled before it ended" });
			const gone = Date.now() + 20_000;
			while (alive(childPid) && Date.now() < gone) await sleep(50);
			assert.equal(alive(childPid), false, "the program the job started was ended with it");
		} finally {
			if (alive(childPid)) process.kill(childPid);
		}
	});
});

test("identity: a live process that only has the pid of the recorded supervisor is not the supervisor", async () => {
	await withWorld(async (world) => {
		const stranger: ChildProcess = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "ignore" });
		try {
			assert.ok(stranger.pid !== undefined);
			const job = "20260110-120000-ffff";
			const dir = path.join(world.jobsDir, job);
			await fs.mkdir(dir, { recursive: true });
			const state = (created: number | undefined): Record<string, unknown> => ({
				job, line: "terra", slug: "gpt-6.1-terra", effort: "high", read_only: false, cwd: world.worktree, status: "running", created: Date.now() / 1000, updated: Date.now() / 1000, restarts: 0, notes: [],
				factory: true, run_seconds: 600, tag: "exec-recycled", supervisor_pid: stranger.pid, ...(created === undefined ? {} : { supervisor_created: created }),
			});
			// the creation time the pid had when it was recorded: a different one, as if the pid had been reused
			await fs.writeFile(path.join(dir, "state.json"), JSON.stringify(state(1_000_000_000)));
			const lost = await world.client.status(job);
			assert.ok(lost);
			assert.deepEqual([lost.lost, lost.status, lost.terminal, lost.supervisor.alive], [true, "blocked", true, false]);
			assert.equal(alive(stranger.pid), true, "reading the job did not touch the foreign process");

			await fs.mkdir(path.join(world.store("exec-recycled").dir, "codex"), { recursive: true });
			await fs.writeFile(path.join(world.store("exec-recycled").dir, "codex", "run.json"), JSON.stringify({ role: "implement", model: "terra:high" }));
			assert.equal(await world.adapter.attach("exec-recycled"), "died");
			assert.equal((await world.adapter.getStatus("exec-recycled")).state, "lost");
			const collected = await world.adapter.collectResult("exec-recycled");
			assert.deepEqual(collected.outcome, { status: "died", reason: "blocked: supervisor process died" });
			assert.equal(alive(stranger.pid), true);

			// a record without a creation time (a job from before identity was recorded) is judged by the pid alone
			await fs.writeFile(path.join(dir, "state.json"), JSON.stringify(state(undefined)));
			const legacy = await world.client.status(job);
			assert.ok(legacy);
			assert.deepEqual([legacy.lost, legacy.supervisor.alive], [false, true]);
		} finally {
			stranger.kill();
		}
	});
});
