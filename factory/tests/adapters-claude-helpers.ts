// Shared test world of the Claude adapter tests: a disposable folder (mkdtemp, removed by `dispose`), an in-memory stand-in
// for the runner's execution folder, and test programs standing in for `claude`, `rig` and `git`. No real provider
// program is ever started, and nothing outside the disposable folder is touched.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { AgentAdapter, Clock, CommandRunner, StartInput } from "../adapters/api.ts";
import { createClaudeAdapter, type ClaudeAdapterDeps } from "../adapters/claude/adapter.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { parseClaudeSettings, type ClaudeSettings } from "../adapters/claude/settings.ts";
import type { ExecutionState, ExecutionStore, ExitRecord, LaunchSpec, OutputRead, ProcessIdentity, Read, RunnerLauncher, RunnerMarker, StreamName } from "../adapters/runner-boundary.ts";

export const NOW = new Date("2026-01-10T12:00:00.000Z");

export class MemoryStore implements ExecutionStore {
	readonly dir: string;
	spec: LaunchSpec | null = null;
	launchId: string | null = null;
	marker: RunnerMarker | null = null;
	exit: ExitRecord | null = null;
	/** The runner's process is gone: a marker without an exit is then `died`. */
	gone = false;
	unclear: string | null = null;
	leader: ProcessIdentity | null = null;
	stdout: Buffer = Buffer.alloc(0);
	stderr: Buffer = Buffer.alloc(0);
	stopRequests = 0;
	writes: string[] = [];
	outputTime: Date | null = null;

	constructor(dir: string) {
		this.dir = dir;
	}

	async writeSpec(spec: LaunchSpec): Promise<void> {
		this.writes.push("spec");
		this.spec = spec;
	}
	async readSpec(): Promise<Read<LaunchSpec>> {
		return this.spec === null ? { kind: "absent" } : { kind: "ok", value: this.spec };
	}
	async readMarker(): Promise<Read<RunnerMarker>> {
		return this.marker === null ? { kind: "absent" } : { kind: "ok", value: this.marker };
	}
	async readExit(): Promise<Read<ExitRecord>> {
		return this.exit === null ? { kind: "absent" } : { kind: "ok", value: this.exit };
	}
	private bytesOf(stream: StreamName): Buffer {
		return stream === "stdout" ? this.stdout : this.stderr;
	}
	async readOutput(stream: StreamName, offset: number, maxBytes = 1 << 20): Promise<OutputRead> {
		const all = this.bytesOf(stream);
		if (all.length === 0 && stream === "stderr") return { kind: "absent" };
		const bytes = all.subarray(offset, Math.min(all.length, offset + maxBytes));
		return { kind: "ok", bytes, offset, nextOffset: offset + bytes.length, size: all.length };
	}
	async outputSize(stream: StreamName): Promise<number> {
		return this.bytesOf(stream).length;
	}
	async outputModifiedAt(): Promise<Date | null> {
		return this.outputTime;
	}
	async requestStop(): Promise<void> {
		this.stopRequests += 1;
	}
	async classify(): Promise<ExecutionState> {
		if (this.unclear !== null) return { state: "unclear", reason: this.unclear };
		if (this.exit !== null) return { state: "finished", exit: this.exit };
		if (this.marker === null) return { state: "not-started" };
		return this.gone ? { state: "died", marker: this.marker, unit: null } : { state: "running", marker: this.marker };
	}
	async unitLeader(): Promise<ProcessIdentity | null> {
		return this.leader;
	}
	async readLaunchId(): Promise<string | null> {
		return this.launchId;
	}
	async writeLaunchId(launchId: string): Promise<void> {
		this.writes.push("launchId");
		this.launchId = launchId;
	}

	// test controls
	startRunner(pid = 4242): void {
		this.marker = { executionId: path.basename(this.dir), pid, createdAt: "created-1", startedAt: "2026-01-10T11:50:00.000Z" };
	}
	finish(exitCode: number | null = 0, reason: ExitRecord["reason"] = "exited"): void {
		if (this.marker === null) this.startRunner();
		this.exit = { executionId: path.basename(this.dir), reason, exitCode, signal: null, endedAt: "2026-01-10T11:59:00.000Z" };
	}
	write(text: string, stream: StreamName = "stdout"): void {
		const bytes = Buffer.from(text, "utf8");
		if (stream === "stdout") this.stdout = Buffer.concat([this.stdout, bytes]);
		else this.stderr = Buffer.concat([this.stderr, bytes]);
	}
	writeBytes(bytes: Buffer): void {
		this.stdout = Buffer.concat([this.stdout, bytes]);
	}
}

export class FakeLauncher implements RunnerLauncher {
	launched: { executionId: string; specAtLaunch: LaunchSpec | null; writesAtLaunch: string[] }[] = [];
	stops: string[] = [];
	probeResult: { launchId: string; alive: boolean } | null = null;
	probeFails = false;
	/** Waits inside `launch`, so a second call can race the first. */
	gate: Promise<void> | null = null;
	private readonly stores: Map<string, MemoryStore>;
	constructor(stores: Map<string, MemoryStore>) {
		this.stores = stores;
	}

	async launch(executionId: string): Promise<string> {
		const store = this.stores.get(executionId);
		this.launched.push({ executionId, specAtLaunch: store?.spec ?? null, writesAtLaunch: [...(store?.writes ?? [])] });
		if (this.gate !== null) await this.gate;
		const launchId = `rig-run-${this.launched.length}`;
		// A `rig exec` record exists as soon as the launch returned, and its runner is alive until a test says otherwise.
		this.probeResult = { launchId, alive: true };
		return launchId;
	}
	/** How many times the records were asked for: in production every probe is one `raf exec list` process. */
	probes = 0;
	async probe(): Promise<{ launchId: string; alive: boolean } | null> {
		this.probes += 1;
		if (this.probeFails) throw new Error("rig exec records unreadable");
		return this.probeResult;
	}
	async stop(launchId: string): Promise<void> {
		this.stops.push(launchId);
	}
}

export class FakeClock implements Clock {
	elapsedMs = 0;
	/** Called on every sleep, after the time moved: lets a test make the run end at a chosen moment. */
	onSleep: ((elapsedMs: number) => void) | null = null;
	now(): Date {
		return new Date(NOW.getTime() + this.elapsedMs);
	}
	async sleep(ms: number): Promise<void> {
		this.elapsedMs += ms;
		this.onSleep?.(this.elapsedMs);
	}
}

export type CommandAnswer = { code: number; stdout?: string; stderr?: string };

/** Answers by `<program name> <arguments>`; every call is recorded. A program with no answer is "not found" (code -1). */
export class FakeCommands implements CommandRunner {
	calls: string[] = [];
	answers = new Map<string, CommandAnswer>();
	/**
	 * For a test of questions that must be asked together: every call waits until this many calls are open at once, then all go on.
	 * Questions asked one after another never get past the first (the test times out), whatever the machine's speed.
	 */
	meetAt = 0;
	private meeting: (() => void)[] = [];
	async run(file: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
		const key = `${path.basename(file).replace(/\.[a-z]+$/u, "")} ${args.join(" ")}`;
		this.calls.push(key);
		if (this.meetAt > 0) {
			await new Promise<void>((resolve) => {
				this.meeting.push(resolve);
				if (this.meeting.length < this.meetAt) return;
				const all = this.meeting;
				this.meeting = [];
				for (const release of all) release();
			});
		}
		const answer = this.answers.get(key);
		return answer === undefined ? { code: -1, stdout: "", stderr: "not found" } : { code: answer.code, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
	}
}

export interface World {
	readonly root: string;
	readonly settings: ClaudeSettings;
	readonly worktree: string;
	readonly stores: Map<string, MemoryStore>;
	readonly launcher: FakeLauncher;
	readonly commands: FakeCommands;
	readonly clock: FakeClock;
	readonly kills: ProcessIdentity[];
	killFails: boolean;
	/** What a kill does in the test world (the runner's process ends, or not). */
	onKill: ((identity: ProcessIdentity) => void) | null;
	serverTime: () => Promise<Date>;
	freeBytes: number;
	diskFails: boolean;
	readonly adapter: AgentAdapter;
	store(executionId: string): MemoryStore;
	dispose(): Promise<void>;
	/** Takes a file or folder of the world's own tree away on purpose (a scenario), by the identity recorded just now; never by a path alone. */
	take(target: string): Promise<void>;
}

const GIB = 1024 ** 3;

export async function makeWorld(overrides: Partial<Record<keyof ClaudeSettings, unknown>> = {}): Promise<World> {
	const owned = await makeScratch("claude-adapter-");
	const root = owned.path;
	const executionsRoot = path.join(root, "executions");
	const worktree = path.join(root, "worktrees", "task-1");
	await fs.mkdir(executionsRoot, { recursive: true });
	await fs.mkdir(worktree, { recursive: true });
	const claudePath = path.join(root, "bin", "claude.exe");
	const rigPath = path.join(root, "bin", "rig.exe");
	await fs.mkdir(path.dirname(claudePath), { recursive: true });
	await fs.writeFile(claudePath, "");
	await fs.writeFile(rigPath, "");
	const settings = parseClaudeSettings({
		claudePath,
		rigPath,
		gitPath: path.join(root, "bin", "git.exe"),
		allowedAccounts: ["owner@example.invalid"],
		allowedModels: ["model-a", "model-b"],
		nodePath: process.execPath,
		hookScriptPath: path.join(root, "release", "permission-hook.ts"),
		executionsRoot,
		protectedPaths: [path.join(root, "home", ".claude"), path.join(root, "home", ".agent-rig")],
		minFreeGb: 5,
		maxClockSkewSeconds: 30,
		prices: { version: "prices-1", inputPerMillionTokens: 3, outputPerMillionTokens: 15 },
		...overrides,
	});
	const stores = new Map<string, MemoryStore>();
	const commands = new FakeCommands();
	const clock = new FakeClock();
	const launcher = new FakeLauncher(stores);
	const kills: ProcessIdentity[] = [];
	const world: World = {
		root,
		settings,
		worktree,
		stores,
		launcher,
		commands,
		clock,
		kills,
		killFails: false,
		onKill: null,
		serverTime: async () => clock.now(),
		freeBytes: 100 * GIB,
		diskFails: false,
		adapter: undefined as unknown as AgentAdapter,
		store: (executionId) => {
			let existing = stores.get(executionId);
			if (existing === undefined) {
				existing = new MemoryStore(path.join(executionsRoot, executionId));
				stores.set(executionId, existing);
			}
			return existing;
		},
		dispose: () => disposeScratch(owned),
		take: async (target) => {
			assert.deepEqual(await owned.removeBelow(target), []);
		},
	};
	const deps: ClaudeAdapterDeps = {
		settings,
		openFolder: (executionId) => world.store(executionId),
		launcher,
		killer: {
			killTree: async (identity) => {
				kills.push(identity);
				if (world.killFails) throw new Error("kill failed");
				world.onKill?.(identity);
			},
		},
		commands,
		clock,
		serverTime: () => world.serverTime(),
		freeDiskBytes: async () => {
			if (world.diskFails) throw new Error("volume unreadable");
			return world.freeBytes;
		},
	};
	(world as { adapter: AgentAdapter }).adapter = createClaudeAdapter(deps);
	healthy(world);
	return world;
}

/** The test programs all answer as a healthy machine would. */
export function healthy(world: World): void {
	const { commands } = world;
	commands.answers.set("claude --version", { code: 0, stdout: "9.9.9 (test program)\n" });
	commands.answers.set("claude auth status", { code: 0, stdout: JSON.stringify({ loggedIn: true, email: "Owner@Example.invalid" }) });
	commands.answers.set("rig exec list", { code: 0, stdout: JSON.stringify({ runs: [] }) });
	commands.answers.set("git --version", { code: 0, stdout: "git version 2.47.1.windows.1\n" });
}

export const startInput = (world: World, patch: Partial<StartInput> = {}): StartInput => ({
	executionId: "exec-1",
	role: "implement",
	agentId: "agent-1",
	worktreePath: world.worktree,
	prompt: "Add a function that doubles a number.",
	model: "model-a",
	rights: [
		{ action: "tool", target: "Edit", conditions: null },
		{ action: "tool", target: "Write", conditions: null },
		{ action: "tool", target: "Bash", conditions: { commands: ["npm test", "git status"] } },
	],
	maxSeconds: 3600,
	extraNetworkHosts: [],
	...patch,
});

export const event = (value: unknown): string => `${JSON.stringify(value)}\n`;

export const initEvent = event({ type: "system", subtype: "init", session_id: "11111111-2222-4333-8444-555555555555", model: "model-a", extra_unknown_field: { nested: true } });

export const assistantEvent = (id: string, input: number, output: number): string =>
	event({ type: "assistant", message: { id, model: "model-a", usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0 } }, parent_tool_use_id: null });

export const resultEvent = (text: string, extra: Record<string, unknown> = {}): string =>
	event({ type: "result", subtype: "success", is_error: false, result: text, session_id: "11111111-2222-4333-8444-555555555555", total_cost_usd: 0.5, duration_ms: 1000, usage: { input_tokens: 1000, output_tokens: 200 }, brand_new_field: [1, 2, 3], ...extra });

export const fenced = (value: unknown): string => `Done.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;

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
