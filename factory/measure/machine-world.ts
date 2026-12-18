// The machine side of the measuring stack: a scratch folder with a disposable Git repository (2,000 files, a bare remote beside it,
// nothing real is a target), the factory root of one machine, the seeded records (seed.ts), the hop in front of the API (api-proxy.ts)
// and the executor as its own process (executor-main.ts). `startExecutor` and `stopExecutor` can be called again: that is the restart of
// R-Q. Everything it makes lives under one OwnedDir (deploy/owned.ts) and is removed through it.
import type { ChildProcess } from "node:child_process";
import { execFileSyncHidden as execFileSync, spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { machineQueue } from "../contracts/machine-queue.ts";
import { OwnedDir } from "../deploy/owned.ts";
import { systemProcessControl } from "../runner/identity.ts";
import { makeScratch } from "../tests/scratch.ts";
import { keepCopy, removeScratchFast, type ChildWatch, type RunFolder } from "./evidence.ts";
import { layoutOf, type WorkerSettingsInput } from "../worker/settings.ts";
import { startApiProxy, type ApiProxy } from "./api-proxy.ts";
import type { AgentScript } from "./fake-adapter.ts";
import type { Regime } from "./samples.ts";
import { seedBase, seedExecutions, type CheckSpec, type SeededBase } from "./seed.ts";
import type { MeasureStack } from "./stack.ts";

export const REPO_URL = "https://example.invalid/measure/repo.git";
const EXECUTOR_MAIN = fileURLToPath(new URL("./executor-main.ts", import.meta.url));
export const SLEEPER = fileURLToPath(new URL("./sleeper.mjs", import.meta.url));
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "measure", GIT_AUTHOR_EMAIL: "m@example.invalid", GIT_COMMITTER_NAME: "measure", GIT_COMMITTER_EMAIL: "m@example.invalid" };
const fwd = (path: string): string => path.replaceAll("\\", "/");
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", windowsHide: true }).trim();

/** The 2,000-file repository of the plan (PrepareWorkspace on a throwaway repository of that size). */
const REPO_FILES = 2000;

export interface MachineWorld {
	readonly scratch: OwnedDir;
	readonly root: string;
	readonly factoryRoot: string;
	readonly repoPath: string;
	readonly originPath: string;
	readonly base: SeededBase;
	readonly proxy: ApiProxy;
	readonly queue: string;
	readonly sampleFile: string;
	readonly scriptsDir: string;
	readonly checks: readonly CheckSpec[];
	/** Seeds `count` runs of the machine; returns their execution ids. */
	seedExecutions(count: number): Promise<string[]>;
	writeScript(executionId: string, script: AgentScript): Promise<void>;
	setRegime(regime: Regime): void;
	startExecutor(options?: { heartbeatMs?: number }): ChildProcess;
	/** Asks the executor to stop through its stop file and waits for the process to end. */
	stopExecutor(): Promise<void>;
	/** Waits until a worker polls the machine queue; returns the seconds since `since` (a monotonic start). */
	firstPollSeconds(since: number): Promise<number>;
	executorPid(): number | undefined;
	/** Where the executor's stderr goes: the run folder when there is one (never overwritten by a later run), else the scratch folder. */
	readonly executorStderrPath: string;
	/** Copies executor.log into the run folder (called before the scratch folder goes, and after a failure). */
	preserveEvidence(): void;
	dispose(): Promise<void>;
}

/** The folder of the machine world beside the results (`<out>/work`), the same layout as the live driver: outside every system temp root. */
export const machineWorkDirOf = (outDir: string): string => join(outDir, "work");

const monotonic = (): number => performance.now() / 1000;

export interface MachineWorldOptions {
	sampleFile: string;
	/** The folder the world's scratch directory is made in; never under a system temp root. */
	baseDir?: string;
	/** The one-word regime file the recorders read; the driver writes it. */
	regimeFile?: string;
	checks?: readonly CheckSpec[];
	model?: string;
	/** The folder of this run (evidence.ts): the executor's stdout and stderr and a copy of executor.log go there. */
	runFolder?: RunFolder;
	/** Sees the executor, so an exit nobody asked for is recorded. */
	childWatch?: ChildWatch;
	/** A line of the teardown (before and after the scratch folder is removed). */
	say?: (line: string) => void;
}

export const createMachineWorld = async (stack: MeasureStack, options: MachineWorldOptions): Promise<MachineWorld> => {
	// The worktrees live under this folder and the worker refuses a worktrees root under a system temp root (worker/git/system-temp.ts),
	// so the harness gives it a base outside every temp root (`<out>/work`); only a caller without one falls back to the temp folder.
	if (options.baseDir !== undefined) mkdirSync(options.baseDir, { recursive: true });
	const scratch = options.baseDir === undefined ? await makeScratch("af-measure-") : await OwnedDir.make(options.baseDir, "af-measure-");
	const root = scratch.path;
	const repoPath = join(root, "repo");
	const originPath = join(root, "origin.git");
	const factoryRoot = join(root, "factory-root");
	const scriptsDir = join(root, "scripts");
	const regimeFile = options.regimeFile ?? join(root, "regime.txt");
	const configFile = join(root, "executor.json");
	for (const dir of [repoPath, factoryRoot, scriptsDir, join(root, "worktrees"), join(root, "raf"), join(root, "release"), join(factoryRoot, "executions")]) mkdirSync(dir, { recursive: true });
	writeFileSync(regimeFile, "idle");

	git(root, "init", "-q", "-b", "main", repoPath);
	for (let i = 0; i < REPO_FILES; i++) {
		const dir = join(repoPath, `d${i % 40}`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `f${i}.txt`), `file ${i}\n${"x".repeat(200)}\n`);
	}
	git(repoPath, "add", "-A");
	git(repoPath, "commit", "-q", "-m", "base");
	git(root, "init", "-q", "--bare", originPath);
	git(repoPath, "remote", "add", "origin", fwd(originPath));
	// The remote holds the project's default branch, as a real project's does: the base check fetches it (temporal.md "The base moved").
	git(repoPath, "push", "-q", "origin", "main");

	const checks: readonly CheckSpec[] = options.checks ?? [{ checkId: "sleep", command: process.execPath, args: [SLEEPER, "120"] }];
	const base = await seedBase(stack.admin, { repositoryUrl: REPO_URL, checks, model: options.model ?? "measure-model", maxRunSeconds: 3600 });
	const proxy = await startApiProxy({ target: stack.apiBase, artifactsDir: join(root, "artifacts-standin") });
	const queue = machineQueue(base.workerId);

	const settingsInput = (heartbeatMs: number): WorkerSettingsInput => ({
		machineId: "measure-m1",
		name: "measure machine",
		api: { baseUrl: proxy.baseUrl },
		temporal: { address: `127.0.0.1:${stack.temporalPort}`, namespace: stack.namespace, tls: null },
		credentials: {},
		rafHomes: [join(root, "raf")],
		worktreesRoot: join(root, "worktrees"),
		repositories: [{ url: REPO_URL, path: repoPath, remotes: { origin: fwd(originPath) }, defaultTarget: "origin" }],
		stopPollMs: 1000,
		heartbeatMs,
	});

	const executorStderrPath = options.runFolder?.path("executor.stderr.log") ?? join(root, "executor.stderr.log");
	let child: ChildProcess | undefined;
	let exited: Promise<void> | undefined;
	const world: MachineWorld = {
		scratch, root, factoryRoot, repoPath, originPath, base, proxy, queue, sampleFile: options.sampleFile, scriptsDir, checks,
		seedExecutions: (count) => seedExecutions(stack.admin, base, count),
		writeScript: (executionId, script) => writeFile(join(scriptsDir, `${executionId}.json`), JSON.stringify(script)),
		setRegime: (regime) => writeFileSync(regimeFile, regime),
		startExecutor: ({ heartbeatMs = 15_000 } = {}) => {
			if (child !== undefined && child.exitCode === null) throw new Error("the executor is already running");
			writeFileSync(configFile, JSON.stringify({ settings: settingsInput(heartbeatMs), factoryRoot, releaseDir: join(root, "release"), token: base.workerToken, sampleFile: options.sampleFile, regimeFile, scriptsDir, version: "measure" }));
			const log = openSync(executorStderrPath, "a");
			const out = options.runFolder === undefined ? "ignore" : openSync(options.runFolder.path("executor.stdout.log"), "a");
			// The IPC channel carries the stop message ("stop"), so a restart never leaves a stop file behind to end the next start at once.
			const started = spawn(process.execPath, [EXECUTOR_MAIN, configFile], { stdio: ["ignore", out, log, "ipc"], windowsHide: true });
			// The child holds its own copies of the descriptors; ours are closed so a run with many restarts does not leak them.
			closeSync(log);
			if (typeof out === "number") closeSync(out);
			child = started;
			options.childWatch?.track("executor", started);
			exited = new Promise<void>((resolve) => started.once("exit", () => resolve()));
			return started;
		},
		stopExecutor: async () => {
			const running = child;
			if (running === undefined || running.exitCode !== null) return;
			options.childWatch?.expectExit("executor");
			running.send("stop");
			const timer = setTimeout(() => { if (running.pid !== undefined) void systemProcessControl.killTree(running.pid).catch(() => undefined); }, 60_000);
			await exited;
			clearTimeout(timer);
		},
		firstPollSeconds: async (since) => {
			for (;;) {
				const answer = await stack.connection.workflowService.describeTaskQueue({ namespace: stack.namespace, taskQueue: { name: queue }, taskQueueType: 2 });
				// Only a poller of THIS process counts: the pollers of the executor that was just stopped stay listed for a while. The SDK names a worker `<pid>@<host>`.
				if (child?.pid !== undefined && (answer.pollers ?? []).some((poller) => (poller.identity ?? "").startsWith(`${child?.pid}@`))) return monotonic() - since;
				if (child !== undefined && child.exitCode !== null) throw new Error(`the executor ended with ${String(child.exitCode)} before it polled`);
				await new Promise<void>((resolve) => setTimeout(resolve, 50));
			}
		},
		executorPid: () => child?.pid,
		executorStderrPath,
		preserveEvidence: () => { if (options.runFolder !== undefined) keepCopy(options.runFolder, join(factoryRoot, "executor.log"), "executor.log"); },
		dispose: async () => {
			await world.stopExecutor().catch(() => undefined);
			await proxy.close().catch(() => undefined);
			world.preserveEvidence();
			await removeScratchFast(scratch, options.say ?? (() => undefined));
		},
	};
	return world;
};
