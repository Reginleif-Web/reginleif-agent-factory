// Shared test world of the Codex adapter tests: a disposable folder (mkdtemp, removed by `dispose`), an in-memory stand-in
// for `codex-run.py` that keeps its job folders on disk the way the supervisor does (state in memory, events and the final
// report as files), and test programs standing in for `git` and the repository check. No real `codex`, `claude` or
// `codex-run.py` is started, and nothing outside the disposable folder is touched.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { AgentAdapter, StartInput } from "../adapters/api.ts";
import { createCodexAdapter, type CodexAdapterDeps, type CodexExecutionStore } from "../adapters/codex/adapter.ts";
import { CodexRunError, type CheckFacts, type CodexRunClient, type JobView, type ListFilter, type StartJobInput } from "../adapters/codex/client.ts";
import type { RepositoryVisibility, VisibilityAnswer } from "../adapters/codex/repository.ts";
import { parseCodexSettings, type CodexSettings } from "../adapters/codex/settings.ts";
import { OwnedDir } from "../deploy/owned.ts";
import { FakeClock, FakeCommands, NOW } from "./adapters-claude-helpers.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

export { NOW };

/** A job as `codex-run.py status --json` reports it; every field has a value of a fresh, running job. */
export function viewOf(jobsDir: string, job: string, patch: Partial<JobView> = {}): JobView {
	return {
		job,
		status: "running",
		recorded_status: "running",
		terminal: false,
		lost: false,
		error: null,
		report_error: null,
		line: "terra",
		slug: "gpt-6.1-terra",
		effort: "high",
		read_only: false,
		cwd: null,
		job_dir: path.join(jobsDir, job),
		tag: null,
		factory: true,
		run_seconds: 3600,
		session_id: null,
		restarts: 0,
		exit_code: null,
		limit_reset: null,
		limit_reset_epoch: null,
		created: NOW.getTime() / 1000 - 600,
		started: NOW.getTime() / 1000 - 590,
		ended: null,
		updated: NOW.getTime() / 1000 - 5,
		supervisor: { pid: 4242, created: 1000, alive: true },
		codex: { pid: 4343, created: 1001, alive: true },
		last_path: null,
		events_path: null,
		...patch,
	};
}

const TERMINAL = ["done", "question", "blocked", "malformed", "cancelled", "orphaned", "limit"];

export interface Finish {
	readonly status: string;
	readonly report?: string;
	readonly error?: string | null;
	readonly reportError?: string | null;
	readonly limitReset?: string | null;
	readonly limitResetEpoch?: number | null;
	/** The supervisor was found dead: `status` is what `wait` would make of the job. */
	readonly lost?: boolean;
	readonly events?: string;
}

/** `codex-run.py` as the adapter sees it, in memory. Its job folders are real folders in the test's jobs folder. */
export class FakeJobs implements CodexRunClient {
	readonly jobs = new Map<string, JobView>();
	readonly startInputs: StartJobInput[] = [];
	/** Files that existed in the execution folder at the moment of each start (intent before launch). */
	readonly filesAtStart: string[][] = [];
	readonly cancels: string[] = [];
	readonly cleanups: string[] = [];
	readonly calls: string[] = [];
	unreadable: string[] = [];
	cancelConfirms = true;
	startFails: CodexRunError | null = null;
	checkFails: CodexRunError | null = null;
	statusFails: CodexRunError | null = null;
	listFails: CodexRunError | null = null;
	cleanupFails: CodexRunError | null = null;
	facts: CheckFacts;
	/** Waits inside `start`, so a second call can race the first. */
	gate: Promise<void> | null = null;
	onStart: ((input: StartJobInput) => Promise<void>) | null = null;
	private counter = 0;
	// The job folders this fake made (what the supervisor does), by name: its cleanup removes them by the identity recorded then.
	private readonly made = new Map<string, OwnedDir>();
	readonly jobsDir: string;
	readonly executionsRoot: string;

	constructor(jobsDir: string, executionsRoot: string) {
		this.jobsDir = jobsDir;
		this.executionsRoot = executionsRoot;
		this.facts = {
			account: { allowed: true, reason: "" },
			models: { luna: { slug: "gpt-6-luna", efforts: ["low", "medium", "high", "xhigh"] }, terra: { slug: "gpt-6.1-terra", efforts: ["low", "medium", "high"] }, sol: { slug: "gpt-6.1-sol", efforts: ["medium", "high"] } },
			models_error: null,
			codex_program: null,
			jobs_dir: jobsDir,
			jobs_dir_writable: true,
			identity_readable: true,
		};
	}

	async check(): Promise<CheckFacts> {
		this.calls.push("check");
		if (this.checkFails !== null) throw this.checkFails;
		return this.facts;
	}

	async start(input: StartJobInput): Promise<JobView> {
		this.calls.push("start");
		this.startInputs.push(input);
		const executionDirs = await fs.readdir(this.executionsRoot).catch(() => []);
		const files: string[] = [];
		for (const dir of executionDirs) for (const name of await fs.readdir(path.join(this.executionsRoot, dir, "codex")).catch(() => [])) files.push(`${dir}/${name}`);
		this.filesAtStart.push(files);
		await this.onStart?.(input);
		if (this.gate !== null) await this.gate;
		if (this.startFails !== null) throw this.startFails;
		this.counter += 1;
		const job = `20260110-120000-${String(this.counter).padStart(4, "0")}`;
		this.made.set(job, await OwnedDir.create(path.join(this.jobsDir, job)));
		const view = viewOf(this.jobsDir, job, { status: "starting", recorded_status: "starting", tag: input.tag, line: input.line, effort: input.effort, read_only: input.readOnly, cwd: input.cwd, run_seconds: input.runSeconds });
		this.jobs.set(job, view);
		return view;
	}

	async status(job: string): Promise<JobView | null> {
		this.calls.push("status");
		if (this.statusFails !== null) throw this.statusFails;
		return this.jobs.get(job) ?? null;
	}

	async list(filter: ListFilter): Promise<{ jobs: readonly JobView[]; unreadable: readonly string[] }> {
		this.calls.push("list");
		if (this.listFails !== null) throw this.listFails;
		let jobs = [...this.jobs.values()];
		if (filter.tag !== undefined) jobs = jobs.filter((job) => job.tag === filter.tag);
		if (filter.active === true) jobs = jobs.filter((job) => !job.terminal);
		return { jobs, unreadable: this.unreadable };
	}

	async cancel(job: string): Promise<{ state: JobView; endConfirmed: boolean }> {
		this.calls.push("cancel");
		this.cancels.push(job);
		const view = this.jobs.get(job);
		if (view === undefined) throw new CodexRunError("no_job", `no job ${job}`);
		if (!this.cancelConfirms) return { state: view, endConfirmed: false };
		const ended = { ...view, status: "cancelled", recorded_status: "cancelled", terminal: true, supervisor: { ...view.supervisor, alive: false }, codex: { ...view.codex, alive: false } };
		this.jobs.set(job, ended);
		return { state: ended, endConfirmed: true };
	}

	async cleanup(job: string): Promise<boolean> {
		this.calls.push("cleanup");
		this.cleanups.push(job);
		if (this.cleanupFails !== null) throw this.cleanupFails;
		const existed = this.jobs.delete(job);
		const dir = this.made.get(job);
		this.made.delete(job);
		if (dir !== undefined) {
			await dir.adoptChildren();
			assert.deepEqual(await dir.remove(), []);
		}
		return existed;
	}

	// test controls

	/** A job somebody else started (an interactive one): it is in the folder and has no tag. */
	async addForeign(job: string, patch: Partial<JobView> = {}): Promise<void> {
		this.made.set(job, await OwnedDir.create(path.join(this.jobsDir, job)));
		this.jobs.set(job, viewOf(this.jobsDir, job, { factory: false, ...patch }));
	}

	/** The state of a started job changes, and its files appear: events as written by Codex, the final report as `last.md`. */
	async finish(job: string, how: Finish): Promise<void> {
		const view = this.jobs.get(job);
		if (view === undefined) throw new Error(`no job ${job}`);
		const dir = path.join(this.jobsDir, job);
		if (how.events !== undefined) await fs.writeFile(path.join(dir, "events.jsonl"), how.events);
		if (how.report !== undefined) await fs.writeFile(path.join(dir, "last.md"), how.report);
		const terminal = TERMINAL.includes(how.status);
		this.jobs.set(job, {
			...view,
			status: how.status,
			recorded_status: how.lost === true ? "running" : how.status,
			terminal,
			lost: how.lost === true,
			error: how.error ?? null,
			report_error: how.reportError ?? null,
			limit_reset: how.limitReset ?? null,
			limit_reset_epoch: how.limitResetEpoch ?? null,
			ended: terminal ? NOW.getTime() / 1000 - 10 : null,
			supervisor: { ...view.supervisor, alive: !terminal },
			codex: { ...view.codex, alive: !terminal },
			last_path: how.report !== undefined ? path.join(dir, "last.md") : null,
			events_path: how.events !== undefined ? path.join(dir, "events.jsonl") : null,
		});
	}

	setRunning(job: string): void {
		const view = this.jobs.get(job);
		if (view === undefined) throw new Error(`no job ${job}`);
		this.jobs.set(job, { ...view, status: "running", recorded_status: "running" });
	}
}

export class CodexStore implements CodexExecutionStore {
	launchId: string | null = null;
	readonly dir: string;
	constructor(dir: string) {
		this.dir = dir;
	}
	async readLaunchId(): Promise<string | null> {
		return this.launchId;
	}
	async writeLaunchId(launchId: string): Promise<void> {
		this.launchId = launchId;
	}
}

export class FakeVisibility implements RepositoryVisibility {
	answer: VisibilityAnswer = { visibility: "private", detail: "owner/repo" };
	readonly asked: string[] = [];
	async check(worktreePath: string): Promise<VisibilityAnswer> {
		this.asked.push(worktreePath);
		return this.answer;
	}
}

export interface CodexWorld {
	readonly root: string;
	readonly settings: CodexSettings;
	readonly worktree: string;
	readonly jobsDir: string;
	readonly jobs: FakeJobs;
	readonly commands: FakeCommands;
	readonly clock: FakeClock;
	readonly visibility: FakeVisibility;
	readonly stores: Map<string, CodexStore>;
	serverTime: () => Promise<Date>;
	freeBytes: number;
	readonly adapter: AgentAdapter;
	store(executionId: string): CodexStore;
	dispose(): Promise<void>;
	/** Takes a file or folder of the world's own tree away on purpose (a scenario), by the identity recorded just now; never by a path alone. */
	take(target: string): Promise<void>;
}

const GIB = 1024 ** 3;

export async function makeWorld(overrides: Partial<Record<keyof CodexSettings, unknown>> = {}): Promise<CodexWorld> {
	const owned = await makeScratch("codex-adapter-");
	const root = owned.path;
	const executionsRoot = path.join(root, "executions");
	const jobsDir = path.join(root, "home", ".claude", "codex-jobs");
	const worktree = path.join(root, "worktrees", "task-1");
	await fs.mkdir(executionsRoot, { recursive: true });
	await fs.mkdir(jobsDir, { recursive: true });
	await fs.mkdir(path.join(worktree, ".git"), { recursive: true });
	const bin = path.join(root, "bin");
	await fs.mkdir(bin, { recursive: true });
	const codexPath = path.join(bin, "codex.exe");
	await fs.writeFile(codexPath, "");
	const settings = parseCodexSettings({
		pythonPath: path.join(bin, "python.exe"),
		codexRunPath: path.join(root, "rig", "features", "codex", "tools", "codex-run.py"),
		codexPath,
		jobsDir,
		gitPath: path.join(bin, "git.exe"),
		ghPath: path.join(bin, "gh.exe"),
		allowedModels: ["luna", "terra"],
		defaultEffort: "medium",
		executionsRoot,
		protectedPaths: [path.join(root, "home", ".codex"), path.join(root, "home", ".agent-rig")],
		minFreeGb: 5,
		maxClockSkewSeconds: 30,
		prices: { version: "prices-1", inputPerMillionTokens: 2, outputPerMillionTokens: 10 },
		...overrides,
	});
	const stores = new Map<string, CodexStore>();
	const commands = new FakeCommands();
	const clock = new FakeClock();
	const visibility = new FakeVisibility();
	const jobs = new FakeJobs(jobsDir, executionsRoot);
	const world: CodexWorld = {
		root,
		settings,
		worktree,
		jobsDir,
		jobs,
		commands,
		clock,
		visibility,
		stores,
		serverTime: async () => clock.now(),
		freeBytes: 100 * GIB,
		adapter: undefined as unknown as AgentAdapter,
		store: (executionId) => {
			let existing = stores.get(executionId);
			if (existing === undefined) {
				existing = new CodexStore(path.join(executionsRoot, executionId));
				stores.set(executionId, existing);
			}
			return existing;
		},
		dispose: () => disposeScratch(owned),
		take: async (target) => {
			assert.deepEqual(await owned.removeBelow(target), []);
		},
	};
	const deps: CodexAdapterDeps = {
		settings,
		openFolder: (executionId) => world.store(executionId),
		client: jobs,
		visibility,
		commands,
		clock,
		serverTime: () => world.serverTime(),
		freeDiskBytes: async () => world.freeBytes,
	};
	(world as { adapter: AgentAdapter }).adapter = createCodexAdapter(deps);
	healthy(world);
	return world;
}

/** The test programs all answer as a healthy machine would. */
export function healthy(world: CodexWorld): void {
	world.commands.answers.set("git --version", { code: 0, stdout: "git version 2.47.1.windows.1\n" });
}

/** The right that chooses the writing sandbox, as the server sends it for an implementer. */
export const WRITE_RIGHT = { action: "sandbox", target: "workspace-write", conditions: null } as const;

export const startInput = (world: { readonly worktree: string }, patch: Partial<StartInput> = {}): StartInput => ({
	executionId: "exec-1",
	role: "implement",
	agentId: "agent-1",
	worktreePath: world.worktree,
	prompt: "Add a function that doubles a number.",
	model: "terra:high",
	rights: [WRITE_RIGHT],
	maxSeconds: 3600,
	extraNetworkHosts: [],
	...patch,
});

export const event = (value: unknown): string => `${JSON.stringify(value)}\n`;

export const threadEvent = event({ type: "thread.started", thread_id: "thread-1", extra_unknown_field: { nested: true } });
export const turnEvent = (input: number, output: number): string => event({ type: "turn.completed", usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output }, brand_new_field: [1] });

export const goodReport = {
	actions: ["added double()"],
	changedFiles: ["src/double.ts"],
	commits: [{ hash: "abc123", subject: "feat: double" }],
	testResults: [{ checkId: "unit", command: "npm test", exitCode: 0, status: "passed", logRef: "log-1" }],
	artifacts: [],
	problems: [],
	uncheckedScenarios: [],
	requirementDeviations: [],
	finalStatus: "done",
};

/** A final message as the factory prompt asks for it: the JSON object in a fence, then the status block of the supervisor. */
export const finalMessage = (value: unknown, status = "done", tail = ""): string => `Finished.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nSTATUS: ${status}\nDone: - see the JSON\n${tail}`;
