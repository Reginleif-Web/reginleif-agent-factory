// Test world of the live driver: a virtual clock (time moves only when the driver waits), a fake adapter whose every call takes a
// scripted amount of clock time (or never answers), and fake workspace, stop and engineer ports. No provider program is ever started
// and nothing outside a disposable folder under os.tmpdir() is touched.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { AdapterCapabilities, AgentAdapter, AttachOutcome, CancelResult, CollectedRun, EnvironmentCheck, RunState, RunStatus, StartInput, StartResult, StreamedOutput } from "../adapters/api.ts";
import type { LiveClock } from "../measure/live/clock.ts";
import { runLive, type LiveOptions } from "../measure/live/driver.ts";
import { writeJsonAtomic } from "../measure/live/files.ts";
import { LIVE_RUNS } from "../measure/live/runs.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import type { EngineerPort, EngineerRunReport, PreparedWorkspace, RunSpec, StopInjector, StopTarget, WorkspacePort } from "../measure/live/types.ts";

export class VirtualClock implements LiveClock {
	/** Real file writes of the driver that have started and not ended; time stands still while there is one. */
	writesInFlight = 0;
	private ms = Date.UTC(2026, 0, 1);
	private seq = 0;
	private timers: { at: number; seq: number; fn: () => void }[] = [];

	nowMs(): number {
		return this.ms;
	}
	sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			this.after(ms, resolve);
		});
	}
	after(ms: number, fn: () => void): () => void {
		const timer = { at: this.ms + ms, seq: this.seq++, fn };
		this.timers.push(timer);
		return () => {
			this.timers = this.timers.filter((item) => item !== timer);
		};
	}
	/** Runs `promise` to its end, moving virtual time to the next timer whenever nothing else can make progress. */
	async drive<T>(promise: Promise<T>): Promise<T> {
		let settled = false;
		promise.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		for (;;) {
			// The driver's own work is a microtask, a synchronous write or a real file write (writeFileAtomic): one macrotask turn lets every
			// ready continuation run, and time does not move while a counted file write is still in flight (it would fire a timer the write races).
			do await new Promise<void>((resolve) => setImmediate(resolve)); while (this.writesInFlight > 0);
			if (settled) break;
			const next = [...this.timers].sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
			if (next === undefined) throw new Error("deadlock: nothing is scheduled and the driver has not finished");
			this.timers = this.timers.filter((item) => item !== next);
			this.ms = Math.max(this.ms, next.at);
			next.fn();
		}
		return promise;
	}
}

export interface AdapterCall {
	readonly name: string;
	readonly atMs: number;
	readonly executionId: string | null;
}

/** An AgentAdapter whose calls take scripted clock time. Nothing real behind it. */
export class FakeAdapter implements AgentAdapter {
	readonly calls: AdapterCall[] = [];
	readonly starts: StartInput[] = [];
	readonly cancelled: string[] = [];
	/** Clock milliseconds one call of this name takes (default 0). */
	readonly durationMs: Record<string, number> = {};
	/** Call names that never answer. */
	readonly hang = new Set<string>();
	/** Call names that reject, with the message. */
	readonly fail = new Map<string, string>();
	/** getStatus answers `running` this many times per execution before `exited`; a cancel ends it at once. */
	runningPolls = 2;
	checks: EnvironmentCheck[] = [{ name: "claude", status: "pass" }];
	private readonly polls = new Map<string, number>();
	private readonly gone = new Set<string>();
	private readonly clock: LiveClock;

	constructor(clock: LiveClock) {
		this.clock = clock;
	}

	private async call<T>(name: string, executionId: string | null, result: () => T): Promise<T> {
		this.calls.push({ name, atMs: this.clock.nowMs(), executionId });
		if (this.hang.has(name)) await new Promise<never>(() => undefined);
		await this.clock.sleep(this.durationMs[name] ?? 0);
		const message = this.fail.get(name);
		if (message !== undefined) throw new Error(message);
		return result();
	}

	callsOf(name: string): AdapterCall[] {
		return this.calls.filter((call) => call.name === name);
	}

	validateEnvironment(): Promise<EnvironmentCheck[]> {
		return this.call("validateEnvironment", null, () => this.checks);
	}
	start(input: StartInput): Promise<StartResult> {
		return this.call("start", input.executionId, () => {
			this.starts.push(input);
			return { launchId: "launch", profileRights: [], droppedRights: [] };
		});
	}
	getStatus(executionId: string): Promise<RunStatus> {
		return this.call("getStatus", executionId, () => {
			const count = (this.polls.get(executionId) ?? 0) + 1;
			this.polls.set(executionId, count);
			const state: RunState = this.gone.has(executionId) || count > this.runningPolls ? "exited" : "running";
			return { state, outputBytes: 0, usage: { provider: "fake", model: null, source: "estimated", startedAt: null, endedAt: null, wallSeconds: null }, lastOutputAt: null };
		});
	}
	collectResult(executionId: string): Promise<CollectedRun> {
		return this.call("collectResult", executionId, () => ({
			outcome: { status: "died", reason: "scripted" },
			usage: { provider: "fake", model: "fake-model", source: "estimated", startedAt: null, endedAt: null, wallSeconds: 12.5, tokensIn: 1000, tokensOut: 200, costEstimate: 0.01 },
		}));
	}
	cleanup(executionId: string): Promise<void> {
		return this.call("cleanup", executionId, () => undefined);
	}
	cancel(executionId: string): Promise<CancelResult> {
		return this.call("cancel", executionId, () => {
			this.cancelled.push(executionId);
			this.gone.add(executionId);
			return { endConfirmed: true };
		});
	}
	getCapabilities(): Promise<AdapterCapabilities> {
		throw new Error("not used");
	}
	attach(): Promise<AttachOutcome> {
		throw new Error("not used");
	}
	streamOutput(): Promise<StreamedOutput> {
		throw new Error("not used");
	}
}

export class FakeWorkspace implements WorkspacePort {
	readonly prepared: string[] = [];
	readonly disposed: string[] = [];
	/** What every fake worktree reports as changed; `null` makes the read fail. */
	changed: readonly string[] | null = ["calc.js"];
	private readonly root: string;
	constructor(root: string) {
		this.root = root;
	}
	async prepare(run: RunSpec, attempt: number): Promise<PreparedWorkspace> {
		const path = join(this.root, "ws", `${run.id}-a${attempt}`);
		this.prepared.push(run.id);
		return {
			path,
			changedFiles: async () => {
				if (this.changed === null) throw new Error("the worktree cannot be read");
				return this.changed;
			},
			dispose: async () => {
				this.disposed.push(run.id);
			},
		};
	}
}

/** The stop order: cancels the execution on the fake adapter (as the real injector cancels on the real one), after `stopMs` of clock time. */
export class FakeStop implements StopInjector {
	readonly calls: { runId: string; atMs: number }[] = [];
	stopMs = 0;
	private readonly adapter: FakeAdapter;
	private readonly clock: LiveClock;
	constructor(adapter: FakeAdapter, clock: LiveClock) {
		this.adapter = adapter;
		this.clock = clock;
	}
	async stop(target: StopTarget): Promise<{ endConfirmed: boolean | null }> {
		this.calls.push({ runId: target.runId, atMs: this.clock.nowMs() });
		await this.clock.sleep(this.stopMs);
		return { endConfirmed: (await this.adapter.cancel(target.executionId)).endConfirmed };
	}
}

export class FakeEngineer implements EngineerPort {
	wired = true;
	readonly asked: string[] = [];
	/** Set: the run gives no answer (the steps are still reported). */
	failure: string | undefined;
	private get report(): EngineerRunReport {
		return {
			steps: [
				{ kind: "start", seconds: 1.25, ok: true },
				{ kind: "status", seconds: 0.5, ok: true },
				{ kind: "collect", seconds: 0.75, ok: this.failure === undefined },
			],
			outcome: this.failure === undefined ? "collected" : null,
			usage: null,
			...(this.failure === undefined ? {} : { failure: this.failure }),
		};
	}
	async askRightRequest(model: string): Promise<EngineerRunReport> {
		this.asked.push(`right:${model}`);
		return this.report;
	}
	async answerBlock(model: string): Promise<EngineerRunReport> {
		this.asked.push(`block:${model}`);
		return this.report;
	}
}

export interface Harness {
	readonly dir: string;
	readonly outDir: string;
	readonly clock: VirtualClock;
	readonly adapter: FakeAdapter;
	readonly workspace: FakeWorkspace;
	readonly stop: FakeStop;
	readonly engineer: FakeEngineer;
	options(patch?: Partial<LiveOptions>): LiveOptions;
	run(patch?: Partial<LiveOptions>): ReturnType<typeof runLive>;
	/** Runs the driver to its end on virtual time. */
	drive(patch?: Partial<LiveOptions>): ReturnType<typeof runLive>;
	cleanup(): Promise<void>;
}

/** A disposable folder under os.tmpdir() (TEMP points into the project's .tmp); `cleanup` removes it. */
export async function makeHarness(): Promise<Harness> {
	const scratch = await makeScratch("measure-live-test-");
	const dir = scratch.path;
	const outDir = join(dir, "out");
	mkdirSync(outDir, { recursive: true });
	const clock = new VirtualClock();
	const adapter = new FakeAdapter(clock);
	const workspace = new FakeWorkspace(dir);
	const stop = new FakeStop(adapter, clock);
	const engineer = new FakeEngineer();
	const options = (patch: Partial<LiveOptions> = {}): LiveOptions => ({
		adapter,
		engineer,
		workspace,
		stop,
		clock,
		env: { FACTORY_LIVE: "1" },
		outDir,
		writeJson: async (path, value) => {
				clock.writesInFlight += 1;
				try {
					await writeJsonAtomic(path, value);
				} finally {
					clock.writesInFlight -= 1;
				}
			},
			models: { haiku: "haiku-test", engineer: "engineer-test" },
		runs: LIVE_RUNS,
		...patch,
	});
	return {
		dir,
		outDir,
		clock,
		adapter,
		workspace,
		stop,
		engineer,
		options,
		run: (patch) => runLive(options(patch)),
		drive: (patch) => clock.drive(runLive(options(patch))),
		cleanup: () => disposeScratch(scratch),
	};
}

export const runsById = (ids: readonly string[]): RunSpec[] => LIVE_RUNS.filter((run) => ids.includes(run.id));
