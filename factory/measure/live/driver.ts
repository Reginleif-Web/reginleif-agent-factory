// The live driver: runs the listed runs one at a time through an AgentAdapter (or the chief engineer port), times every step
// separately, and saves what it measured as it goes: one JSON file per run (`<out>/runs/<id>.json`, atomic), one JSON line per
// step (`<out>/steps.jsonl`, for the stats module), a budget counter file and a progress file a Monitor can tail.
// It starts nothing by itself: the adapter, the workspace, the stop injector and the engineer are ports, so a test drives it with a
// fake adapter and a virtual clock, and only the CLI (main.ts, compose.ts) wires the real ones. Order of one run: workspace, budget
// spend (before anything starts), validateEnvironment, start, getStatus polls, collectResult, cleanup. The driver stops at the first
// watchdog, the first failed run and the first refused start; a rerun on the same out directory skips runs that have a result.
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";

import type { AgentAdapter, CollectedRun, RunRole, UsageReport } from "../../adapters/api.ts";
import { isoOf, secondsBetween, type LiveClock } from "./clock.ts";
import { BudgetExhausted, openBudget, type Budget } from "./budget.ts";
import { bounded, openRunFolder, writeInFlightDump, type ChildState, type RunFolder } from "../evidence.ts";
import { appendJsonLine, appendLine, writeJsonAtomic } from "./files.ts";
import { createProgress } from "./progress.ts";
import type { ActivityFamily, EngineerPort, PreparedWorkspace, RunResult, RunSpec, RunStatusSaved, StepKind, StepTiming, StopInjector, UsageSummary, WorkspacePort } from "./types.ts";
import { CANCEL_WATCHDOG_MS, createWatchdog, WATCHDOG_MS, WatchdogTimeout } from "./watchdog.ts";

/** How often the driver looks at a run: the default `monitorPollMs` of the worker (worker/settings.ts), so the status steps are timed at the real pace. */
export const POLL_INTERVAL_MS = 2000;
/** How long the watchdog dump waits for the pending-workflow probe: the system may be what hung. Chosen, not measured. */
const PENDING_PROBE_MS = 10_000;
/** A run still going this long after its own `maxSeconds` is cancelled and saved as failed (the runner should have stopped it). Chosen, not measured. */
export const OVERRUN_GRACE_SECONDS = 120;

/** The run was not started at all: nothing was spent and nothing was written for it. */
export class LiveRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LiveRefused";
	}
}

export interface LiveOptions {
	readonly adapter: AgentAdapter;
	readonly engineer: EngineerPort;
	readonly workspace: WorkspacePort;
	readonly stop: StopInjector;
	readonly clock: LiveClock;
	/** The process environment (injected): `FACTORY_LIVE=1` must be in it. */
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly outDir: string;
	/** Where the budget counter lives; default `<out>/budget.json`. */
	readonly budgetFile?: string;
	/** How a result and the budget are written (an atomic file write); a test counts the writes in flight so its virtual clock stands still during one. */
	readonly writeJson?: typeof writeJsonAtomic;
	/** `haiku`: model of every role but the chief engineer. `engineer`: the owner's choice, no default; absent refuses the engineer runs. */
	readonly models: { readonly haiku: string; readonly engineer?: string | undefined };
	readonly runs: readonly RunSpec[];
	/** Run again the runs that were started without a saved result, or saved as failed or watchdog (each spends budget again). */
	readonly retryInterrupted?: boolean;
	readonly agentId?: string;
	/** What the watchdog dump may ask the composition for: the children it spawned and the workflows/activities that are pending. Both optional. */
	readonly inFlight?: {
		readonly children?: () => readonly ChildState[];
		readonly pending?: () => Promise<unknown>;
	};
	/** The folder of this run for evidence (default: a new `<out>/runs/<start stamp>/`; a rerun opens another one). */
	readonly runFolder?: RunFolder;
}

export interface LiveSummary {
	/** Results of the runs executed by this call, in order. */
	readonly results: readonly RunResult[];
	/** Runs that already had a result and were not started again. */
	readonly skipped: readonly string[];
	/** The saved status of every listed run after this call; `missing` for a run with no result. */
	readonly final: Readonly<Record<string, RunStatusSaved | "missing">>;
	readonly stoppedBy: "watchdog" | "budget" | "failed" | null;
	/** The evidence folder of this call. */
	readonly runFolder: string;
	readonly budgetSpent: number;
	readonly budgetLeft: number;
}

export const resultPathOf = (outDir: string, runId: string): string => join(outDir, "runs", `${runId}.json`);
export const stepsPathOf = (outDir: string): string => join(outDir, "steps.jsonl");
export const progressPathOf = (outDir: string): string => join(outDir, "progress.log");
export const budgetPathOf = (outDir: string): string => join(outDir, "budget.json");

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function readResult(outDir: string, runId: string): RunResult | null {
	const path = resultPathOf(outDir, runId);
	if (!existsSync(path)) return null;
	return JSON.parse(readFileSync(path, "utf8")) as RunResult;
}

/** A started run with no result file: it counts as spent and is reported as interrupted. */
export function interruptedRuns(outDir: string, budget: Budget, runs: readonly RunSpec[]): string[] {
	return runs.filter((run) => readResult(outDir, run.id) === null && budget.startsOf(run.id) > 0).map((run) => run.id);
}

export const summarizeUsage = (usage: UsageReport): UsageSummary => ({
	provider: usage.provider,
	model: usage.model,
	source: usage.source,
	wallSeconds: usage.wallSeconds,
	...(usage.tokensIn === undefined ? {} : { tokensIn: usage.tokensIn }),
	...(usage.tokensOut === undefined ? {} : { tokensOut: usage.tokensOut }),
	...(usage.costEstimate === undefined ? {} : { costEstimate: usage.costEstimate }),
});

/**
 * The activity a timed step is a sample of. The driver times adapter calls (start, getStatus, collectResult, stop), which are only one part
 * of the worker's activities of those names (StartAgentExecution also fetches the brief and looks the run up; CollectResults also verifies
 * the unit through the Git gate, commits the leftovers and reads the changes from Git), so none of them is labeled with an activity: a measured
 * act.* value times the whole activity (machine-cases.ts). Only the engineer steps, which call the real activity, carry a family.
 */
const FAMILY_OF_STEP: Partial<Record<StepKind, ActivityFamily>> = {};

export async function runLive(options: LiveOptions): Promise<LiveSummary> {
	const { adapter, engineer, workspace, stop, clock, env, outDir, models, runs } = options;
	if (env.FACTORY_LIVE !== "1") throw new LiveRefused("FACTORY_LIVE=1 is not set: the live driver starts real, paid runs and refuses without it");
	if (runs.length === 0) throw new LiveRefused("no run is selected");
	if (new Set(runs.map((run) => run.id)).size !== runs.length) throw new LiveRefused("a run id is listed twice");
	if (runs.some((run) => run.role === "chief_engineer")) {
		if (models.engineer === undefined || models.engineer.trim() === "") throw new LiveRefused("no chief engineer model is given (--engineer-model): the engineer runs have no default model");
		if (!engineer.wired) throw new LiveRefused("the engineer port is not wired: the engineer runs cannot start (use --without-engineer or wire it)");
	}

	const writeJson = options.writeJson ?? writeJsonAtomic;
	const budget = openBudget(options.budgetFile ?? budgetPathOf(outDir), writeJson);
	const retry = options.retryInterrupted === true;
	const interrupted = interruptedRuns(outDir, budget, runs);
	if (interrupted.length > 0 && !retry) {
		throw new LiveRefused(`interrupted runs (started, no saved result, budget already spent): ${interrupted.join(", ")}; look at them, then start again with --retry-interrupted to run them again (spends budget again)`);
	}

	const stepsFile = stepsPathOf(outDir);
	const runFolder = options.runFolder ?? openRunFolder(outDir, new Date(clock.nowMs()));
	let currentRunId = "-";
	// Before the driver stops at a watchdog, what is in flight goes to the run folder: the case and call, how long, the pending workflows and the children.
	const watchdog = createWatchdog(clock, async (fired) => {
		const pending = options.inFlight?.pending === undefined ? null : await bounded(options.inFlight.pending, PENDING_PROBE_MS, clock.after.bind(clock));
		const file = writeInFlightDump(runFolder, { firedAt: isoOf(clock.nowMs()), caseName: currentRunId, call: fired.call, callNumber: fired.callNumber, elapsedMs: fired.elapsedMs, limitMs: fired.limitMs, pending, children: options.inFlight?.children?.() ?? [] });
		appendLine(progressPathOf(outDir), `${isoOf(clock.nowMs())} DUMP in-flight state of the call that took too long: ${file}`);
	});
	const progress = createProgress({ clock, file: progressPathOf(outDir) });
	appendLine(progressPathOf(outDir), `${isoOf(clock.nowMs())} RUNFOLDER ${runFolder.dir}`);
	const agentId = options.agentId ?? "measure-agent";
	const results: RunResult[] = [];
	const skipped: string[] = [];
	let stoppedBy: LiveSummary["stoppedBy"] = null;
	let finishedCount = 0;
	progress.note({ total: runs.length, finished: 0 });
	progress.start();

	const executeRun = async (run: RunSpec, attempt: number, model: string): Promise<RunResult> => {
		const startedMs = clock.nowMs();
		currentRunId = run.id;
		const steps: StepTiming[] = [];
		const record = (kind: StepKind, family: ActivityFamily | null, seconds: number, ok: boolean): void => {
			const step: StepTiming = { runId: run.id, kind, family, seconds, ok, at: isoOf(clock.nowMs()) };
			steps.push(step);
			appendJsonLine(stepsFile, step);
		};
		/** One adapter call under the watchdog, timed by the clock; a failed call is still recorded (ok false), never counted as a healthy sample. */
		const timed = async <T>(kind: StepKind, call: string, fn: () => Promise<T>, limitMs?: number): Promise<T> => {
			progress.note({ runId: run.id, step: kind });
			const before = clock.nowMs();
			try {
				const value = await watchdog.guard(call, fn, limitMs);
				record(kind, FAMILY_OF_STEP[kind] ?? null, secondsBetween(before, clock.nowMs()), true);
				return value;
			} catch (error) {
				record(kind, FAMILY_OF_STEP[kind] ?? null, secondsBetween(before, clock.nowMs()), false);
				throw error;
			}
		};

		const isEngineer = run.role === "chief_engineer";
		const executionId = isEngineer ? null : `measure-${run.id}-a${attempt}`;
		let prepared: PreparedWorkspace | null = null;
		let launched = false;
		let collected = false;
		let status: RunStatusSaved = "finished";
		let error: string | null = null;
		let watchdogCall: string | null = null;
		let outcome: string | null = null;
		let usage: UsageSummary | null = null;
		let statusCalls = 0;
		let stopResult: RunResult["stop"] = null;
		let stopMissed = false;

		try {
			if (isEngineer) {
				const family = run.families[0] as ActivityFamily;
				const report = await watchdog.guard(`engineer.${run.engineerStep}`, () => (run.engineerStep === "rightRequest" ? engineer.askRightRequest(model) : engineer.answerBlock(model)));
				for (const step of report.steps) record(step.kind, family, step.seconds, step.ok);
				outcome = report.outcome;
				usage = report.usage;
				if (report.failure !== undefined) throw new Error(report.failure);
			} else {
				const id = executionId as string;
				progress.note({ runId: run.id, step: "workspace" });
				prepared = await watchdog.guard("prepareWorkspace", () => workspace.prepare(run, attempt));
				const worktreePath = prepared.path;
				const checks = await timed("validate", "validateEnvironment", () => adapter.validateEnvironment({ model, repositoryPath: worktreePath }));
				const failing = checks.filter((check) => check.status === "fail");
				if (failing.length > 0) throw new Error(`the environment check failed: ${failing.map((check) => `${check.name}${check.detail === undefined ? "" : ` (${check.detail})`}`).join(", ")}`);

				await timed("start", "start", () => adapter.start({ executionId: id, role: run.role as RunRole, agentId, worktreePath, prompt: run.prompt, model, rights: run.rights, maxSeconds: run.maxSeconds }));
				launched = true;
				const startedRunMs = clock.nowMs();
				const stopAtMs = run.stopAfterSeconds === null ? null : startedRunMs + run.stopAfterSeconds * 1000;
				const overrunAtMs = startedRunMs + (run.maxSeconds + OVERRUN_GRACE_SECONDS) * 1000;
				let stopDone = false;

				for (;;) {
					if (stopAtMs !== null && !stopDone && clock.nowMs() >= stopAtMs) {
						stopDone = true;
						const before = clock.nowMs();
						const answer = await timed("stop", "stop", () => stop.stop({ runId: run.id, executionId: id }));
						stopResult = { afterSeconds: secondsBetween(startedRunMs, before), seconds: secondsBetween(before, clock.nowMs()), endConfirmed: answer.endConfirmed };
					}
					if (clock.nowMs() > overrunAtMs) throw new Error(`the run did not end within maxSeconds (${run.maxSeconds} s) plus ${OVERRUN_GRACE_SECONDS} s`);
					const state = (await timed("status", "getStatus", () => adapter.getStatus(id))).state;
					statusCalls += 1;
					if (state === "exited" || state === "lost") break;
					const untilStop = stopAtMs === null || stopDone ? POLL_INTERVAL_MS : Math.max(0, stopAtMs - clock.nowMs());
					await clock.sleep(Math.min(POLL_INTERVAL_MS, untilStop));
				}
				stopMissed = run.stopAfterSeconds !== null && !stopDone;

				const result: CollectedRun = await timed("collect", "collectResult", () => adapter.collectResult(id));
				collected = true;
				outcome = result.outcome.status;
				usage = summarizeUsage(result.usage);
				await timed("cleanup", "cleanup", () => adapter.cleanup(id));
			}
		} catch (caught) {
			error = errorText(caught);
			if (caught instanceof WatchdogTimeout) {
				status = "watchdog";
				watchdogCall = caught.call;
			} else {
				status = "failed";
			}
		}

		// A run that was launched and not collected may still be running: ask the adapter to stop it, once, without waiting long.
		if (status !== "finished" && launched && !collected && executionId !== null) {
			try {
				await timed("cancel", "cancel", () => adapter.cancel(executionId), CANCEL_WATCHDOG_MS);
			} catch {
				// Best effort: the failure is in the steps (ok false); the run is already saved as failed or watchdog.
			}
		}
		// The worktree of a hung run is kept (the agent may still be using it); every other one is removed.
		let workspacePath: string | null = null;
		let changedFiles: readonly string[] | null = null;
		if (prepared !== null) {
			// The evidence that the agent wrote its files is read before the worktree goes away; a failed read is null, never an empty list.
			try {
				changedFiles = await prepared.changedFiles();
			} catch {
				changedFiles = null;
			}
			if (status === "watchdog") workspacePath = prepared.path;
			else {
				try {
					await prepared.dispose();
				} catch (caught) {
					error = error ?? `the workspace was not removed: ${errorText(caught)}`;
					workspacePath = prepared.path;
				}
			}
		}

		const endedMs = clock.nowMs();
		return {
			runId: run.id,
			role: run.role,
			status,
			attempt,
			model,
			executionId,
			startedAt: isoOf(startedMs),
			endedAt: isoOf(endedMs),
			wallSeconds: secondsBetween(startedMs, endedMs),
			families: run.families,
			steps,
			statusCalls,
			outcome,
			usage,
			stop: stopResult,
			stopMissed,
			workspacePath,
			changedFiles,
			error,
			watchdogCall,
		};
	};

	try {
		for (const run of runs) {
			const existing = readResult(outDir, run.id);
			if (existing !== null && !(retry && existing.status !== "finished")) {
				skipped.push(run.id);
				finishedCount += 1;
				progress.note({ finished: finishedCount });
				continue;
			}
			let attempt: number;
			try {
				attempt = await budget.spend(run.id, isoOf(clock.nowMs()));
			} catch (error) {
				if (!(error instanceof BudgetExhausted)) throw error;
				stoppedBy = "budget";
				progress.terminal("BUDGET", `spent=${error.spent} limit=${error.limit} next=${run.id} finished=${finishedCount}/${runs.length}`);
				break;
			}
			if (existing !== null) {
				// A retry of a failed or abandoned run: the old result is kept aside, never overwritten.
				mkdirSync(join(outDir, "runs-old"), { recursive: true });
				renameSync(resultPathOf(outDir, run.id), join(outDir, "runs-old", `${run.id}.a${existing.attempt}-${existing.status}.json`));
			}
			const model = run.modelFrom === "haiku" ? models.haiku : (models.engineer as string);
			const result = await executeRun(run, attempt, model);
			await writeJson(resultPathOf(outDir, run.id), result);
			results.push(result);
			if (result.status === "watchdog") {
				stoppedBy = "watchdog";
				progress.terminal("WATCHDOG", `run=${run.id} call=${result.watchdogCall ?? "?"} limit=${WATCHDOG_MS / 1000}s`);
				break;
			}
			if (result.status === "failed") {
				stoppedBy = "failed";
				progress.terminal("FAILED", `run=${run.id} reason=${result.error ?? "unknown"}`);
				break;
			}
			finishedCount += 1;
			progress.note({ runId: null, step: "idle", finished: finishedCount });
		}
		if (stoppedBy === null) progress.terminal("DONE", `finished=${finishedCount}/${runs.length} skipped=${skipped.length}`);
	} finally {
		progress.stop();
	}

	const final: Record<string, RunStatusSaved | "missing"> = {};
	for (const run of runs) final[run.id] = readResult(outDir, run.id)?.status ?? "missing";
	return { results, skipped, final, stoppedBy, runFolder: runFolder.dir, budgetSpent: budget.spent(), budgetLeft: budget.left() };
}
