// Shared pieces of the executor tests: a world in a scratch directory (the factory root, a worktrees folder, settings), a fake
// API that records what the worker sends it, fake Git operations that record their order, a launcher that starts the real
// runner as a detached process (what `raf exec` does for a run), and an adapter that drives the real runner folder with the
// stand-in agent. Real processes are the runner and the agent; the provider programs and the server are test programs.
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";

import type { AdapterCapabilities, AgentAdapter, CollectedRun, RunStatus, StartInput } from "../adapters/api.ts";
import type { ExecutionStore, RunnerLauncher } from "../adapters/runner-boundary.ts";
import { AgentReport } from "../contracts/machine-activities.ts";
import { systemProcessControl, systemProcessTable } from "../runner/identity.ts";
import { OwnedDir } from "../deploy/owned.ts";
import { writeFileAtomic } from "../deploy/owned-write.ts";
import type { MachineDeps } from "../worker/activities/deps.ts";
import type { ArtifactUpload, RunBrief, RunToken, WorkerApi } from "../worker/client.ts";
import { memoryCredentials } from "../worker/credentials.ts";
import type { GitOps } from "../worker/git-gate.ts";
import type { PullRequestRequest, PullRequests } from "../worker/pull-requests.ts";
import { createMachine, type Machine, type MachinePorts } from "../worker/machine.ts";
import { createProcessKiller, openExecutionStore } from "../worker/runner-wiring.ts";
import { parseWorkerSettings, type WorkerSettings } from "../worker/settings.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { FAKE_AGENT } from "./runner-harness.ts";
import { eventuallyDead, isAlive } from "./runner-wait.ts";

export const RUNNER_MAIN = fileURLToPath(new URL("../runner/main.ts", import.meta.url));
export const REPO_URL = "https://example.invalid/owner/repo.git";

/** Values that must appear nowhere but the sink they were given to (the credential store, or the API's own Authorization header). */
export const CANARY = {
	token: "canary-token-7f3a91",
	certificate: "canary-certificate-5be2c0",
	key: "canary-key-1d84aa",
	git: "canary-git-secret-90cc17",
} as const;

export interface World {
	readonly root: OwnedDir;
	readonly factoryRoot: string;
	readonly releaseDir: string;
	readonly worktrees: string;
	readonly settings: WorkerSettings;
	readonly api: FakeApi;
	readonly git: FakeGit;
	readonly pullRequests: FakePullRequests;
	readonly launcher: DetachedLauncher;
	readonly credentials: ReturnType<typeof memoryCredentials>;
	/** Builds a machine over this world: every call is a new worker process over the same folders (a restart). */
	machine(ports?: Partial<MachinePorts>): Machine;
	/** The ports `machine` builds from (the executor takes the same ones). */
	ports(): MachinePorts;
	/** The scripted agent of an execution: its steps and the report it ends with. */
	script(executionId: string, steps: unknown[], report?: unknown): void;
	runnerAdapter(): AgentAdapter;
	dispose(): Promise<void>;
}

export class FakeApi implements WorkerApi {
	readonly briefs = new Map<string, RunBrief>();
	readonly uploads: { runId: string; upload: ArtifactUpload }[] = [];
	readonly registers: number[] = [];
	failBrief = false;
	async register(): Promise<{ workerId: string; status: "online"; contractRange: { min: string; max: string } }> {
		this.registers.push(Date.now());
		return { workerId: "worker-1", status: "online", contractRange: { min: "3", max: "4" } };
	}
	async heartbeat(): Promise<{ serverTime: Date; tokenExpiresAt: Date | null }> {
		return { serverTime: new Date(), tokenExpiresAt: null };
	}
	async brief(executionId: string): Promise<RunBrief> {
		if (this.failBrief) throw new Error("the API is not there");
		const brief = this.briefs.get(executionId);
		if (brief === undefined) throw new Error(`no brief for ${executionId}`);
		return brief;
	}
	/** The executions a registry token was asked for, in order: a Claude start asks once, a Codex start never. */
	readonly tokenRequests: string[] = [];
	async runToken(executionId: string): Promise<RunToken> {
		this.tokenRequests.push(executionId);
		return { runId: `run-of-${executionId}`, token: `afk_fake_token-${this.tokenRequests.length}`, expiresAt: new Date(Date.UTC(2030, 0, 1)) };
	}
	async uploadArtifact(runId: string, upload: ArtifactUpload): Promise<string> {
		this.uploads.push({ runId, upload });
		return `artifact-${this.uploads.length}`;
	}
}

export const briefOf = (executionId: string, patch: Partial<RunBrief> = {}): RunBrief => ({
	runId: executionId,
	taskId: "task-1",
	role: "implement",
	agentId: "agent-1",
	provider: "claude",
	branch: `task/${executionId}`,
	prompt: "do the work",
	model: "test-model",
	rights: [],
	maxSeconds: 120,
	extraNetworkHosts: [],
	checks: [],
	...patch,
});

/** Git that records its calls in `events` (shared with the kill log, so order can be asserted) and makes plain folders as worktrees. */
export class FakeGit implements GitOps {
	readonly events: string[] = [];
	/** The head `baseline` reports: a test moves it to say that commits were made after a publish. */
	head = "base-1";
	private readonly root: string;
	constructor(root: string) {
		this.root = root;
	}
	worktreePathFor(key: string): string {
		return join(this.root, key);
	}
	async prepare(_repo: string, request: { key: string; branch: string; baseRef: string; detached?: boolean }): ReturnType<GitOps["prepare"]> {
		this.events.push(`git:prepare:${request.key}`);
		const worktreePath = this.worktreePathFor(request.key);
		await mkdir(worktreePath, { recursive: true });
		return { worktreePath, branch: request.branch, baseCommit: "base-1", created: true, baseline: { head: "base-1", branch: request.branch, porcelain: [], untracked: [] } };
	}
	async baseline(_repo: string, worktreePath: string): ReturnType<GitOps["baseline"]> {
		this.events.push(`git:baseline:${worktreePath}`);
		return { head: this.head, branch: "b", porcelain: [], untracked: [] };
	}
	/** Protected paths the fake finds changed (the real layer reads them from Git); the allow lists it was called with. */
	refused: readonly string[] = [];
	readonly allowSeen: (readonly string[] | undefined)[] = [];
	async commitLeftovers(_repo: string, request: { worktreePath: string; message: string; allowProtected?: readonly string[] }): ReturnType<GitOps["commitLeftovers"]> {
		this.events.push(`git:commit:${request.worktreePath}`);
		this.allowSeen.push(request.allowProtected);
		return this.refused.length > 0 ? { committed: false, head: "base-1", refused: this.refused } : { committed: false, head: "base-1" };
	}
	async changes(_repo: string, worktreePath: string, baseline: Parameters<GitOps["changes"]>[2]): ReturnType<GitOps["changes"]> {
		this.events.push(`git:changes:${worktreePath}`);
		return { commits: [{ sha: "c1", subject: "work" }], changedFiles: ["a.txt"], after: baseline };
	}
	async publish(_repo: string, request: { worktreePath: string; branch: string; target: string }): ReturnType<GitOps["publish"]> {
		this.events.push(`git:publish:${request.worktreePath}`);
		return { branch: request.branch, target: request.target, remoteHead: "c1", created: true, pushed: true };
	}
	/** What `checkBase` answers: a test sets a conflict or an error to see how the activity passes it on; the calls are recorded. */
	baseCheck: Awaited<ReturnType<GitOps["checkBase"]>> | Error = { status: "clean", tip: "tip-1" };
	readonly baseChecks: { branch: string; target: string }[] = [];
	async checkBase(_repo: string, request: { worktreePath: string; branch: string; target: string }): ReturnType<GitOps["checkBase"]> {
		this.events.push(`git:checkBase:${request.worktreePath}`);
		this.baseChecks.push({ branch: request.branch, target: request.target });
		if (this.baseCheck instanceof Error) throw this.baseCheck;
		return this.baseCheck;
	}
	async cleanup(_repo: string, worktreePath: string): ReturnType<GitOps["cleanup"]> {
		this.events.push(`git:cleanup:${worktreePath}`);
		return { status: "removed" };
	}
	defaultTarget(): string {
		return "origin";
	}
}

/** A pull request system that holds one request per branch and base, as GitHub does; it records what the activity asked. */
export class FakePullRequests implements PullRequests {
	readonly requests: PullRequestRequest[] = [];
	private readonly opened = new Map<string, string>();
	async ensure(request: PullRequestRequest): ReturnType<PullRequests["ensure"]> {
		this.requests.push(request);
		const key = `${request.branch}@${request.base}`;
		const known = this.opened.get(key);
		if (known !== undefined) return { url: known, created: false };
		const url = `https://example.invalid/owner/repo/pull/${this.opened.size + 1}`;
		this.opened.set(key, url);
		return { url, created: true };
	}
	get count(): number {
		return this.opened.size;
	}
}

export interface LaunchedRun {
	readonly executionId: string;
	readonly launchId: string;
	readonly pid: number | undefined;
}

/** Starts the real runner as a detached process, as `raf exec` would. Counts launches: a second one for an execution is a second agent. */
export class DetachedLauncher implements RunnerLauncher {
	readonly runs: LaunchedRun[] = [];
	private readonly executionsRoot: string;
	private readonly env: NodeJS.ProcessEnv;
	constructor(executionsRoot: string, env: NodeJS.ProcessEnv) {
		this.executionsRoot = executionsRoot;
		this.env = env;
	}
	async launch(executionId: string): Promise<string> {
		const child = spawn(process.execPath, [RUNNER_MAIN, "--execution", executionId, "--root", this.executionsRoot], { detached: true, stdio: "ignore", windowsHide: true, env: this.env });
		child.unref();
		const launchId = `launch-${this.runs.length + 1}`;
		this.runs.push({ executionId, launchId, pid: child.pid });
		return launchId;
	}
	async probe(executionId: string): Promise<{ launchId: string; alive: boolean } | null> {
		const run = this.runs.find((item) => item.executionId === executionId);
		return run === undefined ? null : { launchId: run.launchId, alive: run.pid !== undefined && isAlive(run.pid) };
	}
	async stop(): Promise<void> {}
	launchesOf(executionId: string): number {
		return this.runs.filter((run) => run.executionId === executionId).length;
	}
}

/** An adapter over the real runner folder with the stand-in agent. It has no lookup of its own: the worker's table must stop a second start. */
function runnerAdapter(world: { open: (id: string) => ExecutionStore & { folder: ReturnType<typeof openExecutionStore>["folder"] }; launcher: RunnerLauncher; scripts: Map<string, { steps: unknown[]; report: unknown }> }): AgentAdapter {
	const capabilities: AdapterCapabilities = { roles: ["implementer"], tools: [], kinds: ["implement"], resume: false, cancel: true, usage: "estimated", verified: [], unverified: [] };
	const usage = { provider: "test", model: null, source: "estimated" as const, startedAt: null, endedAt: null, wallSeconds: null };
	return {
		getCapabilities: async () => capabilities,
		validateEnvironment: async () => [],
		async start(input: StartInput) {
			const script = world.scripts.get(input.executionId) ?? { steps: [], report: null };
			const store = world.open(input.executionId);
			await store.writeSpec({ executionId: input.executionId, command: process.execPath, args: [FAKE_AGENT, JSON.stringify(script.steps)], cwd: input.worktreePath, env: {}, envAllow: [], maxSeconds: input.maxSeconds });
			const launchId = await world.launcher.launch(input.executionId);
			await store.writeLaunchId(launchId);
			return { launchId, profileRights: [], droppedRights: [] };
		},
		async attach(executionId) {
			const state = await world.open(executionId).classify();
			if (state.state === "finished") return "collect";
			if (state.state === "running") return "attach";
			if (state.state === "died") return "died";
			if (state.state === "unclear") return "unclear";
			const probe = await world.launcher.probe(executionId);
			return probe !== null && probe.alive ? "attach" : "start";
		},
		async getStatus(executionId): Promise<RunStatus> {
			const store = world.open(executionId);
			const state = await store.classify();
			const mapped = state.state === "not-started" ? "starting" : state.state === "running" ? "running" : state.state === "finished" ? "exited" : "lost";
			return { state: mapped, outputBytes: await store.outputSize("stdout"), usage, lastOutputAt: null };
		},
		streamOutput: async (_id, fromOffset) => ({ chunks: [], nextOffset: fromOffset }),
		async cancel(executionId) {
			const store = world.open(executionId);
			await store.requestStop("cancel");
			for (let i = 0; i < 200; i++) {
				if ((await store.classify()).state === "finished") return { endConfirmed: true };
				await new Promise<void>((resolve) => setTimeout(resolve, 25));
			}
			return { endConfirmed: false };
		},
		async collectResult(executionId): Promise<CollectedRun> {
			const store = world.open(executionId);
			const state = await store.classify();
			if (state.state === "died") return { outcome: { status: "died", reason: "the runner is gone" }, usage };
			if (state.state !== "finished") throw new Error(`collect before the end: ${state.state}`);
			const report = world.scripts.get(executionId)?.report ?? null;
			const parsed = AgentReport.safeParse(report);
			return { outcome: parsed.success && state.exit.exitCode === 0 ? { status: "collected", report: parsed.data } : { status: "died", reason: `the agent ended with ${String(state.exit.exitCode)}` }, usage };
		},
		cleanup: async () => undefined,
	};
}

export const REPORT: unknown = { actions: ["did it"], changedFiles: ["claimed.txt"], commits: [], testResults: [], artifacts: [], problems: [], uncheckedScenarios: [], requirementDeviations: [], finalStatus: "done" };

/**
 * A world in a scratch directory. `t.after` ends every process the world started (by pid only, runners and unit leaders as
 * recorded) and then removes the directory by the identities recorded at creation.
 */
export async function makeWorld(t: TestContext, options: { env?: NodeJS.ProcessEnv; settings?: Partial<Record<string, unknown>> } = {}): Promise<World> {
	const root = await makeScratch("af-worker-");
	const factoryRoot = join(root.path, "factory-root");
	const releaseDir = join(root.path, "release");
	const worktrees = join(root.path, "worktrees");
	await mkdir(join(factoryRoot, "executions"), { recursive: true });
	await mkdir(worktrees, { recursive: true });
	const settings = parseWorkerSettings({
		machineId: "m1",
		name: "test machine",
		api: { baseUrl: "http://127.0.0.1:1" },
		temporal: { address: "127.0.0.1:1", tls: null },
		credentials: {},
		rafHomes: [join(root.path, "raf")],
		worktreesRoot: worktrees,
		repositories: [{ url: REPO_URL, path: join(root.path, "repo"), remotes: { origin: REPO_URL } }],
		monitorPollMs: 10,
		stopPollMs: 20,
		heartbeatMs: 1000,
		...options.settings,
	});
	const executionsRoot = join(factoryRoot, "executions");
	const launcher = new DetachedLauncher(executionsRoot, options.env ?? process.env);
	const api = new FakeApi();
	const git = new FakeGit(worktrees);
	const pullRequests = new FakePullRequests();
	const credentials = memoryCredentials({ "worker-token": CANARY.token, "worker-certificate": CANARY.certificate, "worker-key": CANARY.key, "git:example.invalid": JSON.stringify({ username: "u", secret: CANARY.git }) });
	const scripts = new Map<string, { steps: unknown[]; report: unknown }>();
	const open = (id: string) => openExecutionStore(executionsRoot, id, systemProcessTable);
	const killed: number[] = [];

	const world: World = {
		root,
		factoryRoot,
		releaseDir,
		worktrees,
		settings,
		api,
		git,
		pullRequests,
		launcher,
		credentials,
		ports: (): MachinePorts => ({
			credentials,
			api,
			launcher,
			killer: createProcessKiller(systemProcessTable, { killTree: async (pid) => { killed.push(pid); git.events.push(`kill:${pid}`); await systemProcessControl.killTree(pid); } }),
			adapters: { claude: runnerAdapter({ open, launcher, scripts }) },
			gitOps: git,
			pullRequests,
			clock: { now: () => new Date(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
			control: { killTree: async (pid) => { killed.push(pid); git.events.push(`kill:${pid}`); await systemProcessControl.killTree(pid); } },
			runtime: () => ({ heartbeat: () => undefined, signal: undefined, previousDetails: () => undefined }),
			wait: async () => undefined,
			processEnv: options.env ?? process.env,
				// The scratch world is under os.tmpdir() and runs scripted runners, no real agent: the temp-root check is off here only.
				tempRoots: [],
		}),
		machine: (ports = {}) => createMachine({ settings, factoryRoot, releaseDir, version: "test" }, { ...world.ports(), ...ports }),
		script: (executionId, steps, report = REPORT) => {
			scripts.set(executionId, { steps, report });
		},
		runnerAdapter: () => runnerAdapter({ open, launcher, scripts }),
		dispose: async () => {
			// End what the world started, by pid: the runner, and the leader of the unit it recorded (which holds the agent).
			for (const run of launcher.runs) {
				const folder = open(run.executionId).folder;
				const leader = await folder.unitLeader();
				for (const pid of [leader?.pid, run.pid]) {
					if (pid !== undefined && pid !== process.pid && isAlive(pid)) {
						await systemProcessControl.killTree(pid).catch(() => undefined);
						await eventuallyDead(pid);
					}
				}
			}
			await disposeScratch(root);
		},
	};
	t.after(() => world.dispose());
	return world;
}

/** The text of every file under `dir` joined, for the canary scan; unreadable entries are skipped. */
export async function everyFileText(dir: string): Promise<string> {
	const { readdir } = await import("node:fs/promises");
	const parts: string[] = [];
	const walk = async (current: string): Promise<void> => {
		for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) await walk(path);
			else parts.push(await readFile(path, "utf8").catch(() => ""));
		}
	};
	await walk(dir);
	return parts.join("\n");
}

export const writeGate = (path: string): Promise<string> => writeFileAtomic(path, "go");
export type { MachineDeps };
