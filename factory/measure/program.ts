// The test program of the measuring phase (package 11): the 28 measurements that need no model, on one disposable stack.
//   node measure/program.ts --out <dir> [--phases local,machine,gaps,restart,stop] [--scale 1] [--report-id <id>] [--engine-only]
// Order: pre-flight (refuses battery power and another test or measurement run; records the working load) -> stack -> local activities (idle, then busy) -> machine activities -> heartbeat gaps and
// liveness jitter -> restart to first poll -> stop orders -> the rules (rules.ts) -> the report draft. Every sample is appended to
// `<out>/samples.jsonl` as it happens and every finished case writes its window to `<out>/windows.jsonl`, so a rerun with the same
// `--out` resumes at the first case without a window. A progress line goes to `<out>/progress.log` every 30 s, and a call older than 6
// minutes stops the program (watchdog). The stack and everything the program started is removed at the end, also after a failure.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createRepo } from "../db/repo/index.ts";
import { createControlActivities } from "../control/activities/index.ts";
import { createMachineOrders } from "../control/machine-orders.ts";
import { createStopRunEffect, stopConfirmation, temporalStop } from "../control/stop-run-effect.ts";
import { CONTRACT_VERSION } from "../contracts/contract-version.ts";
import { parseWorkerSettings } from "../worker/settings.ts";
import { startControlChild, writeStackSettings, type ControlChild } from "./control-child.ts";
import { bounded, createChildWatch, keepCopy, openRunFolder, pendingWorkflowsOf, writeInFlightDump, type ChildWatch, type RunFolder, type WorkflowServiceLike } from "./evidence.ts";
import { systemLiveClock } from "./live/clock.ts";
import { recordLoad, startCaseLoad } from "./case-load.ts";
import { startLoad, type Load } from "./load.ts";
import { localCases, type LocalCase } from "./local-cases.ts";
import { SLEEPER, createMachineWorld, machineWorkDirOf, type MachineWorld } from "./machine-world.ts";
import { machineCases, type MachineCase } from "./machine-cases.ts";
import { PreflightRefused, collectFacts, judge } from "./preflight.ts";
import { regimeFromFile, monotonicSeconds } from "./recorder.ts";
import { computeValues, MACHINE_WORLD_ACTIVITIES, OWNER_INPUTS, type MeasuredInputs } from "./rules.ts";
import { createSampleSink, readSamples, secondsOf, type Regime, type SampleSink } from "./samples.ts";
import { startMeasureStack, type MeasureStack } from "./stack.ts";
import { hasWindow, readWindows, recordWindow, secondsInWindows } from "./windows.ts";
import { createMeasureWorkers, type MeasureWorkers } from "./workers.ts";
import { writeReport } from "./report.ts";

export const PHASES = ["local", "machine", "gaps", "restart", "stop"] as const;
export type Phase = (typeof PHASES)[number];

/** A call that takes longer than this stops the program (measurement-runs rule). */
export const WATCHDOG_MS = 6 * 60 * 1000;
/** A failed sample is a finding; more than this share of failed samples in one case stops the case (the activity does not work). */
const MAX_FAILED_SHARE = 0.05;

export interface ProgramOptions {
	readonly out: string;
	readonly phases: readonly Phase[];
	/** 1 for a real measurement; smaller values only exercise the harness. */
	readonly scale: number;
	readonly reportId: string;
	/** Only these cases of the machine phase (by name), e.g. to measure again the activities whose driver was fixed; absent = all. */
	readonly cases?: readonly string[];
	/** Skips the pre-flight: only for the harness's own tests, never for a real measurement. */
	readonly skipPreflight?: boolean;
	/** Where the report goes; the default is docs/reports/act-measurement.md. A harness trial writes elsewhere so it never replaces a real report. */
	readonly reportPath?: string;
}

interface Context {
	readonly options: ProgramOptions;
	readonly files: { samples: string; windows: string; progress: string; regime: string; findings: string; loads: string; preflight: string };
	readonly sink: SampleSink;
	stack: MeasureStack;
	world: MachineWorld;
	workers: MeasureWorkers;
	progress: { phase: string; item: string };
	setRegime(regime: Regime): void;
	load: Load | undefined;
	extra: Record<string, unknown>;
	/** Every case of the phases built so far, to check `--cases` names against. */
	readonly known: { readonly name: string }[];
	/** The run folder and what the watchdog dump reads (evidence.ts). */
	evidence: { readonly folder: RunFolder; readonly watch: ChildWatch; calls: number; pending?: () => Promise<unknown> };
}

const log = (context: Pick<Context, "files">, line: string): void => {
	appendFileSync(context.files.progress, `${new Date().toISOString()} ${line}\n`);
	console.log(line);
};
const finding = (context: Pick<Context, "files">, line: string): void => {
	appendFileSync(context.files.findings, `${line}\n`);
	log(context, `FINDING ${line}`);
};

/** How long the watchdog dump waits for the Temporal probe: the system may be what hung, and the dump must not hang with it. */
const PENDING_PROBE_MS = 10_000;

/** What is in flight, to the run folder, before the watchdog stops the program. Never throws: the program has to stop either way. */
const dumpInFlight = async (context: Pick<Context, "files" | "evidence" | "progress">, label: string, callNumber: number, elapsedMs: number, limitMs: number): Promise<void> => {
	try {
		const { evidence } = context;
		const pending = evidence.pending === undefined ? null : await bounded(evidence.pending, PENDING_PROBE_MS, systemLiveClock.after);
		const file = writeInFlightDump(evidence.folder, { firedAt: new Date().toISOString(), caseName: `${context.progress.phase}: ${context.progress.item}`, call: label, callNumber, elapsedMs: Math.round(elapsedMs), limitMs, pending, children: evidence.watch.states() });
		log(context, `in-flight dump of the call that took too long: ${file}`);
	} catch (error) {
		log(context, `the in-flight dump could not be written: ${error instanceof Error ? error.message : String(error)}`);
	}
};

/** Watchdog: a call that does not settle within WATCHDOG_MS writes what is in flight, then stops the program with a line a Monitor greps for. */
export const guarded = async <T>(context: Pick<Context, "files" | "evidence" | "progress">, label: string, work: Promise<T>, limitMs = WATCHDOG_MS, after: (ms: number, fn: () => void) => () => void = systemLiveClock.after): Promise<T> => {
	let cancel: (() => void) | undefined;
	const callNumber = ++context.evidence.calls;
	const startedMs = performance.now();
	const expired = new Promise<never>((_, reject) => { cancel = after(limitMs, () => { void dumpInFlight(context, label, callNumber, performance.now() - startedMs, limitMs).then(() => reject(new Error(`WATCHDOG: ${label} took longer than ${limitMs / 1000} s`))); }); });
	try {
		return await Promise.race([work, expired]);
	} finally {
		cancel?.();
	}
};

/** Runs one case in one regime: `samples` calls, a window recorded at the end. A case with a window in this regime is skipped (resume). */
const runCase = async (context: Context, regime: Regime, item: { name: string; samples: number; prepare(): Promise<void>; run(i: number): Promise<unknown> }, offset: number): Promise<void> => {
	if (hasWindow(readWindows(context.files.windows), item.name, regime)) { log(context, `skip ${item.name} ${regime}: already measured`); return; }
	context.setRegime(regime);
	context.progress = { phase: context.progress.phase, item: `${item.name} ${regime}` };
	const meter = await startCaseLoad();
	const from = new Date().toISOString();
	let failed = 0;
	try {
		for (let k = 0; k < item.samples; k++) {
			context.progress = { ...context.progress, item: `${item.name} ${regime} ${k + 1}/${item.samples}` };
			try {
				await guarded(context, `${item.name} sample ${k}`, item.run(offset + k));
			} catch (error) {
				if (String(error).startsWith("Error: WATCHDOG")) throw error;
				failed += 1;
				finding(context, `${item.name} (${regime}) sample ${k} failed: ${error instanceof Error ? error.message : String(error)}`);
				if (failed > Math.max(2, item.samples * MAX_FAILED_SHARE)) throw new Error(`${item.name}: ${failed} of ${k + 1} samples failed, the case does not work`);
			}
		}
	} catch (error) {
		await meter.finish().catch(() => undefined);
		throw error;
	}
	const to = new Date().toISOString();	recordLoad(context.files.loads, { label: item.name, regime, from, to, load: await meter.finish() });
	recordWindow(context.files.windows, { case: item.name, regime, from, to });
	log(context, `done ${item.name} ${regime}: ${item.samples - failed} samples`);
};

/**
 * Each case idle first, then busy, one case after the other (a case may change the shared records the next one reads, e.g. the liveness
 * pass flips the workers offline, so the idle and the busy run of a case must see the same state). The busy load runs only while a busy case does.
 */
const runBothRegimes = async (context: Context, cases: readonly { name: string; samples: number; prepare(): Promise<void>; run(i: number): Promise<unknown> }[]): Promise<void> => {
	for (const item of cases) {
		// A resumed run does not seed a case it has measured in both regimes.
		const windows = readWindows(context.files.windows);
		if (hasWindow(windows, item.name, "idle") && hasWindow(windows, item.name, "busy")) { log(context, `skip ${item.name}: already measured`); continue; }
		await item.prepare();
		await runCase(context, "idle", item, 0);
		context.load = startLoad({ pgUrl: context.stack.urls.migrator });
		try {
			await runCase(context, "busy", item, item.samples);
		} finally {
			await context.load.stop();
			context.load = undefined;
			context.setRegime("idle");
		}
	}
};

/** The cases a `--cases` list names (all of them when it is absent): one filter for the local and the machine phase, so a re-measurement names any activity. */
export const pickCases = <T extends { readonly name: string }>(items: readonly T[], wanted: readonly string[] | undefined): T[] => items.filter((item) => wanted === undefined || wanted.includes(item.name));
/** Names of `wanted` that no case in `items` has: a typo must stop the run, not measure nothing. */
export const unknownCases = (items: readonly { readonly name: string }[], wanted: readonly string[] | undefined): string[] => (wanted ?? []).filter((name) => !items.some((item) => item.name === name));

/** A `--cases` name no case of the phases built so far has stops the run before it measures anything else. */
const rejectUnknownCases = (context: Context): void => {
	const missing = unknownCases(context.known, context.options.cases);
	if (missing.length > 0) throw new Error(`--cases: no case named ${missing.join(", ")}`);
};

const localPhase = async (context: Context): Promise<void> => {
	const sql = postgres(context.stack.urls.control, { max: 4 });
	context.stack.cleanups.add(() => sql.end());
	const db = drizzle(sql);
	const repo = createRepo(db);
	const everyLocal: LocalCase[] = localCases({ admin: context.stack.admin, repo, db });
	context.known.push(...everyLocal);
	// With the machine phase to follow, a machine case's name is checked there, against both lists.
	if (!context.options.phases.includes("machine")) rejectUnknownCases(context);
	const cases = pickCases(everyLocal, context.options.cases);
	const activities = { ...createControlActivities(repo, db) } as Record<string, (input: never) => Promise<unknown>>;
	// The local activities are served by the driver's worker; the machine phases do not need them, so this phase builds its own.
	context.workers = await createMeasureWorkers(context.stack, activities, context.sink, regimeFromFile(context.files.regime));
	context.stack.cleanups.add(() => context.workers.close());
	await runBothRegimes(context, cases.map((item) => ({ name: item.name, samples: item.samples, prepare: () => item.prepare(), run: async (i: number) => { await context.workers.local(item.name, item.input(i)); } })));
	await context.workers.close();
};

const machinePhase = async (context: Context): Promise<void> => {
	context.workers = await createMeasureWorkers(context.stack, {}, context.sink, regimeFromFile(context.files.regime));
	context.stack.cleanups.add(() => context.workers.close());
	context.world.startExecutor();
	await guarded(context, "first poll of the executor", context.world.firstPollSeconds(monotonicSeconds()));
	const wanted = context.options.cases;
	const everyMachine: MachineCase[] = machineCases(context.world, context.workers, { scale: context.options.scale });
	context.known.push(...everyMachine);
	rejectUnknownCases(context);
	const cases = pickCases(everyMachine, wanted);
	await runBothRegimes(context, cases);
	if (wanted === undefined) await concurrentPrepareProbe(context);
};

/**
 * A probe of a recurring question, kept as code: two PrepareWorkspace calls at the same moment on one repository. The smoke trial of this
 * harness saw one of them fail on the lock of `.git/config`; production runs several runs of one project at once, so the answer is written
 * to findings.log every time it is not "both worked".
 */
const concurrentPrepareProbe = async (context: Context): Promise<void> => {
	if (readFileSync(context.files.findings, { flag: "a+", encoding: "utf8" }).includes("concurrent PrepareWorkspace")) return;
	const ids = await context.world.seedExecutions(2);
	const answers = await Promise.allSettled(ids.map((executionId) => context.workers.machine(context.world.queue, "PrepareWorkspace", { contractVersion: CONTRACT_VERSION, executionId, repo: "https://example.invalid/measure/repo.git", baseRef: "main" })));
	const failed = answers.filter((answer): answer is PromiseRejectedResult => answer.status === "rejected");
	if (failed.length === 0) log(context, "probe concurrent PrepareWorkspace: both worked");
	else finding(context, `concurrent PrepareWorkspace on one repository: ${failed.length} of 2 failed (${String(failed[0]?.reason?.cause?.cause?.cause?.message ?? failed[0]?.reason?.message ?? failed[0]?.reason).slice(0, 200)}); the worker does not serialize worktree creation per repository`);
};

/** The driver worker for a phase that runs alone (a resumed run starts at a later phase); the local phase has its own with the local activities. */
const ensureWorkers = async (context: Context): Promise<void> => {
	if (context.workers !== undefined) return;
	context.workers = await createMeasureWorkers(context.stack, {}, context.sink, regimeFromFile(context.files.regime));
	context.stack.cleanups.add(() => context.workers.close());
};

const gapsPhase = async (context: Context): Promise<void> => {
	await ensureWorkers(context);
	// The executor runs at the liveness period of 1 s for the whole phase: the arrival gaps of its heartbeat are the jitter samples, and
	// the activities beat beside it, as they do on a machine.
	await context.world.stopExecutor();
	context.world.startExecutor({ heartbeatMs: 1000 });
	await guarded(context, "first poll of the executor", context.world.firstPollSeconds(monotonicSeconds()));
	const settings = parseWorkerSettings({ machineId: "m", name: "n", api: { baseUrl: "http://127.0.0.1:1" }, temporal: { address: "x:1", tls: null }, credentials: {}, rafHomes: [context.world.root], worktreesRoot: context.world.root, repositories: [{ url: "u", path: context.world.root, remotes: {} }] });
	const scale = context.options.scale;
	const runLoad = async (regime: Regime, beatsEach: number, concurrent: number): Promise<void> => {
		if (hasWindow(readWindows(context.files.windows), "MonitorExecution", regime)) return;
		context.setRegime(regime);
		const arrivalsFrom = context.world.proxy.heartbeatArrivals.length;
		const meter = await startCaseLoad();
		context.stack.cleanups.add(() => meter.finish().then(() => undefined));
		const from = new Date().toISOString();
		const ids = await context.world.seedExecutions(2 * concurrent);
		// One after the other: two PrepareWorkspace calls at once on one repository fail on the lock of `.git/config` (a finding of this run, findings.log), and what is timed here is the heartbeat, not the worktree.
		const prepared: { executionId: string; worktreePath: string }[] = [];
		for (const executionId of ids) prepared.push({ executionId, ...((await context.workers.machine(context.world.queue, "PrepareWorkspace", { contractVersion: CONTRACT_VERSION, executionId, repo: "https://example.invalid/measure/repo.git", baseRef: "main" })) as { worktreePath: string }) });
		const monitors = prepared.slice(0, concurrent);
		const checks = prepared.slice(concurrent);
		const releaseSeconds = (beatsEach * settings.monitorPollMs) / 1000;
		const runs: Promise<unknown>[] = [];
		for (const item of monitors) {
			// The agent ends by itself after `releaseSeconds`: a step list cannot sleep, so the stand-in is a hanging step ended by the stop of its run.
			await context.world.writeScript(item.executionId, { steps: [{ hang: true }] });
			await context.workers.machine(context.world.queue, "StartAgentExecution", { contractVersion: CONTRACT_VERSION, executionId: item.executionId, worktreePath: item.worktreePath, role: "implement", agentId: context.world.base.agentId });
			runs.push(context.workers.machine(context.world.queue, "MonitorExecution", { contractVersion: CONTRACT_VERSION, executionId: item.executionId, logOffset: 0 }, { startToCloseSeconds: releaseSeconds + 600, heartbeatSeconds: 120 }));
		}
		const checkId = beatsEach <= SHORT_BEATS ? "short" : "long";
		for (const item of checks) runs.push(context.workers.machine(context.world.queue, "RunAutomatedChecks", { contractVersion: CONTRACT_VERSION, executionId: item.executionId, checkId }, { startToCloseSeconds: 3600, heartbeatSeconds: 120 }));
		// After the monitors have beaten `beatsEach` times, their runs are stopped (the way the owner's stop ends a run), which ends MonitorExecution.
		await new Promise<void>((resolve) => setTimeout(resolve, releaseSeconds * 1000));
		for (const item of monitors) await context.workers.machine(context.world.queue, "StopExecution", { contractVersion: CONTRACT_VERSION, executionId: item.executionId });
		await guarded(context, `heartbeat run ${regime}`, Promise.all(runs), 3600_000);
		const to = new Date().toISOString();
		const load = await meter.finish();
		for (const key of ["MonitorExecution", "RunAutomatedChecks"]) recordLoad(context.files.loads, { label: key, regime, from, to, load });
		for (const key of ["MonitorExecution", "RunAutomatedChecks"]) recordWindow(context.files.windows, { case: key, regime, from, to });
		// The arrival gaps of the executor's heartbeat at the API, minus the nominal period; an arrival earlier than nominal is no lateness.
		const arrivals = context.world.proxy.heartbeatArrivals.slice(arrivalsFrom);
		for (let k = 1; k < arrivals.length; k++) context.sink.add({ key: "liveness", kind: "jitter", seconds: Math.max(0, (arrivals[k] as number) - (arrivals[k - 1] as number) - 1), regime });
		log(context, `done heartbeat gaps ${regime}`);
	};
	context.progress = { phase: "gaps", item: "idle" };
	await runLoad("idle", SHORT_BEATS, 2);
	context.load = startLoad({ pgUrl: context.stack.urls.migrator });
	try {
		// 4 concurrent runs of each kind with 75 beats each: 300 gaps per activity (plan section 2, R-H, n = 300); the scale only shortens a harness trial.
		await runLoad("busy", Math.max(SHORT_BEATS + 1, Math.round(LONG_BEATS * scale)), 4);
	} finally {
		await context.load.stop();
		context.load = undefined;
		context.setRegime("idle");
	}
};
const SHORT_BEATS = 15;
const LONG_BEATS = 75;

const restartPhase = async (context: Context): Promise<void> => {
	const wanted = Math.max(2, Math.round(10 * context.options.scale));
	const meter = await startCaseLoad();
	context.stack.cleanups.add(() => meter.finish().then(() => undefined));
	const from = new Date().toISOString();
	for (let k = 0; k < wanted; k++) {
		if (readSamples(context.files.samples).filter((sample) => sample.key === "restart").length > k) continue;
		await context.world.stopExecutor();
		const since = monotonicSeconds();
		context.world.startExecutor();
		const seconds = await guarded(context, "restart to first poll", context.world.firstPollSeconds(since));
		context.sink.add({ key: "restart", kind: "restart", seconds, regime: "idle" });
		context.progress = { phase: "restart", item: `${k + 1}/${wanted}` };
	}
	recordLoad(context.files.loads, { label: "restart", regime: "idle", from, to: new Date().toISOString(), load: await meter.finish() });
	log(context, "done restart to first poll");
};

const stopPhase = async (context: Context): Promise<void> => {
	await ensureWorkers(context);
	await writeStackSettings(context.stack);
	const sql = postgres(context.stack.urls.control, { max: 2 });
	context.stack.cleanups.add(() => sql.end());
	const repo = createRepo(drizzle(sql));
	const orders = createMachineOrders(context.stack.client, repo.settings);
	const wanted = Math.max(2, Math.round(40 * context.options.scale));
	context.load = startLoad({ pgUrl: context.stack.urls.migrator });
	context.setRegime("busy");
	const meter = await startCaseLoad();
	context.stack.cleanups.add(() => meter.finish().then(() => undefined));
	const from = new Date().toISOString();
	try {
		for (const path of ["activity", "heartbeat"] as const) {
			const key = `order:${path}`;
			const have = readSamples(context.files.samples).filter((sample) => sample.key === key).length;
			if (have >= wanted) continue;
			// The activity path alone needs a heartbeat that cannot answer first (600 s) and the real Control Worker (it serves the workflow that carries the order);
			// the heartbeat path alone needs no Temporal way and no Control Worker: its relay would close the row by its own sweep (state `sent`) or act on it (`pending`).
			const control: ControlChild | undefined = path === "activity" ? await startControlChild(context.stack, context.world, context.evidence.watch) : undefined;
			if (control !== undefined) context.stack.cleanups.add(() => control.stop());
			await context.world.stopExecutor();
			context.world.startExecutor({ heartbeatMs: path === "activity" ? 600_000 : 15_000 });
			await guarded(context, "first poll of the executor", context.world.firstPollSeconds(monotonicSeconds()));
			const effect = createStopRunEffect({
				settings: repo.settings,
				confirmed: (orderId) => repo.workers.confirmedStop(orderId),
				bypass: async () => { throw new Error("the stop order reached its bypass: the worker did not answer within stop.orderSeconds"); },
				confirm: stopConfirmation(repo),
				...(path === "activity" ? temporalStop(repo, orders) : {}),
			});
			const ids = await context.world.seedExecutions(wanted - have + 2);
			for (let k = 0; k < wanted - have; k++) {
				const executionId = ids[k] as string;
				context.progress = { phase: "stop", item: `${key} ${have + k + 1}/${wanted}` };
				const pidFiles = [0, 1, 2].map((child) => join(context.world.scriptsDir, `${executionId}.child${child}`));
				await context.world.writeScript(executionId, { steps: [...pidFiles.map((child) => ({ child })), { hang: true }] });
				const { worktreePath } = (await context.workers.machine(context.world.queue, "PrepareWorkspace", { contractVersion: CONTRACT_VERSION, executionId, repo: "https://example.invalid/measure/repo.git", baseRef: "main" })) as { worktreePath: string };
				await context.workers.machine(context.world.queue, "StartAgentExecution", { contractVersion: CONTRACT_VERSION, executionId, worktreePath, role: "implement", agentId: context.world.base.agentId });
				const { existsSync } = await import("node:fs");
				const waitUntil = Date.now() + 60_000;
				while (!pidFiles.every((file) => existsSync(file)) && Date.now() < waitUntil) await new Promise<void>((resolve) => setTimeout(resolve, 25));
				const [run] = await context.stack.admin<{ id: string; task_id: string }[]>`SELECT id, task_id FROM task_runs WHERE execution_id = ${executionId}`;
				const orderId = crypto.randomUUID();
				await context.stack.admin`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload) VALUES (${orderId}, 'stop_run', ${run!.task_id}, ${path === "activity" ? "sent" : "pending"}, 0, ${JSON.stringify({ run_id: run!.id, execution_id: executionId })}::text::jsonb)`;
				const began = monotonicSeconds();
				// An order that is not confirmed within 6 heartbeats of 15 s is broken, not slow: stop there instead of waiting out the 6-minute watchdog.
				await guarded(context, `${key} order`, effect({ run_id: run!.id, execution_id: executionId }, { id: orderId, createdAt: new Date() }), 90_000);
				const seconds = monotonicSeconds() - began;
				// Which way confirmed it, as the audit row says (`path`): the activity path must say `temporal`, the heartbeat path `heartbeat`.
				const [audit] = await context.stack.admin<{ row: { details?: { path?: string } | null } }[]>`SELECT to_jsonb(a) AS row FROM audit_log a WHERE a.action = 'worker.stop_run' AND a.target_id = ${orderId}`;
				const way = JSON.stringify(audit?.row ?? null);
				const expected = path === "activity" ? "temporal" : "heartbeat";
				if (!way.includes(expected)) finding(context, `${key}: the confirmation of order ${orderId} did not come by the ${expected} path (audit row ${way.slice(0, 200)})`);
				context.sink.add({ key, kind: "order", seconds, regime: "busy", tag: way.includes(expected) ? expected : "other" });
			}
			await control?.stop();
			log(context, `done ${key}`);
		}
		recordLoad(context.files.loads, { label: "stop orders", regime: "busy", from, to: new Date().toISOString(), load: await meter.finish() });
	} finally {
		await context.load.stop();
		context.load = undefined;
		context.setRegime("idle");
	}
};

/** The measured inputs of the rules, read back from the files (so a report can be rebuilt from them alone). */
export const buildInputs = (files: { samples: string; windows: string }, factoryRoot: string, worker: MeasuredInputs["worker"]): MeasuredInputs => {
	const samples = readSamples(files.samples);
	const windows = readWindows(files.windows);
	const local: Record<string, readonly number[]> = {};
	const localIdle: Record<string, readonly number[]> = {};
	const machine: Record<string, readonly number[]> = {};
	const names = [...new Set(windows.map((window) => window.case))];
	for (const name of names) {
		const busy = secondsInWindows(samples, windows, name, "S", "busy");
		const idle = secondsInWindows(samples, windows, name, "S", "idle");
		const isMachine = MACHINE_WORLD_ACTIVITIES.has(name);
		if (name === "MonitorExecution" || name === "RunAutomatedChecks") continue;
		if (isMachine) machine[name] = busy;
		else { local[name] = busy; localIdle[name] = idle; }
	}
	const gaps = (name: string): number[] => secondsInWindows(samples, windows, name, "gap", "busy");
	const jitter = secondsOf(samples, "liveness", "jitter", "busy");
	return {
		factoryRoot,
		localS: local,
		localIdleS: localIdle,
		machineS: machine,
		beatGapS: { MonitorExecution: gaps("MonitorExecution"), RunAutomatedChecks: gaps("RunAutomatedChecks") },
		...(jitter.length > 0 ? { livenessJitterS: jitter } : {}),
		stopOrderS: {
			activityPath: secondsOf(samples, "order:activity", "order"),
			heartbeatPath: secondsOf(samples, "order:heartbeat", "order"),
			killAndVerify: machine.StopExecution ?? [],
		},
		restartToFirstPollS: secondsOf(samples, "restart", "restart"),
		worker,
		// The owner's decision of 2 Dec: the three settings the plan named as unset (rules.ts OWNER_INPUTS).
		...OWNER_INPUTS,
	};
};

export const runProgram = async (options: ProgramOptions, ownPids: ReadonlySet<number> = new Set([process.pid])): Promise<{ values: ReturnType<typeof computeValues> }> => {
	const out = resolve(options.out);
	mkdirSync(out, { recursive: true });
	const files = { samples: join(out, "samples.jsonl"), windows: join(out, "windows.jsonl"), progress: join(out, "progress.log"), regime: join(out, "regime.txt"), findings: join(out, "findings.log"), loads: join(out, "loads.jsonl"), preflight: join(out, "preflight.jsonl") };
	writeFileSync(files.regime, "idle");
	const sink = createSampleSink(files.samples);
	if (!options.skipPreflight) {
		const verdict = judge(await collectFacts(), undefined, ownPids);
		const { background } = verdict;
		appendFileSync(files.progress, `${new Date().toISOString()} preflight ${verdict.ok ? "ok" : "REFUSED"}; background cpu mean ${background.meanCpuPercent.toFixed(1)} percent, peak ${background.peakCpuPercent.toFixed(0)}; programs: ${background.programs.join(", ") || "none"}; busy: ${background.busyProcesses.join(" | ") || "none"}\n`);
		// The background load is recorded whether the run goes on or not: it goes into the report.
		appendFileSync(files.preflight, `${JSON.stringify({ at: new Date().toISOString(), ok: verdict.ok, reasons: verdict.reasons, background })}\n`);
		if (!verdict.ok) throw new PreflightRefused(verdict);
	}
	const stack = await startMeasureStack();
	// This run's own evidence folder (a resume opens another one): nothing a later run does replaces what is in it.
	const folder = openRunFolder(out);
	const context = { options, files, sink, stack, progress: { phase: "start", item: "" }, load: undefined, extra: {}, known: [] } as unknown as Context;
	const watch = createChildWatch({ folder, onFinding: (line) => finding(context, line) });
	context.evidence = { folder, watch, calls: 0, pending: () => pendingWorkflowsOf(stack.connection.workflowService as unknown as WorkflowServiceLike, stack.namespace) };
	log(context, `run folder ${folder.dir}`);
	const setRegime = (regime: Regime): void => writeFileSync(files.regime, regime);
	(context as { setRegime: (regime: Regime) => void }).setRegime = setRegime;
	const ticker = setInterval(() => log(context, `progress ${context.progress.phase}: ${context.progress.item}`), 30_000);
	try {
		// The checks last as long as the beats of the gap phase need: SHORT_BEATS or LONG_BEATS beats of checkHeartbeatMs (5 s), plus a few seconds.
		const checks = [
			{ checkId: "short", command: process.execPath, args: [SLEEPER, String(SHORT_BEATS * 5 + 5)] },
			{ checkId: "long", command: process.execPath, args: [SLEEPER, String(Math.max(SHORT_BEATS + 1, Math.round(LONG_BEATS * options.scale)) * 5 + 5)] },
		];
		context.world = await createMachineWorld(stack, { baseDir: machineWorkDirOf(out), sampleFile: files.samples, regimeFile: files.regime, checks, runFolder: folder, childWatch: watch, say: (line) => log(context, line) });
		context.workers = undefined as never;
		const phases = options.phases;
		const run: Record<Phase, (c: Context) => Promise<void>> = { local: localPhase, machine: machinePhase, gaps: gapsPhase, restart: restartPhase, stop: stopPhase };
		for (const phase of PHASES) {
			if (!phases.includes(phase)) continue;
			context.progress = { phase, item: "start" };
			log(context, `phase ${phase} start`);
			await run[phase](context);
		}
		const worker = parseWorkerSettings({ machineId: "m", name: "n", api: { baseUrl: "http://127.0.0.1:1" }, temporal: { address: "x:1", tls: null }, credentials: {}, rafHomes: [out], worktreesRoot: out, repositories: [{ url: "u", path: out, remotes: {} }] });
		const inputs = buildInputs(files, join(process.env.USERPROFILE ?? out, ".raf", "factory"), { heartbeatMs: worker.heartbeatMs, monitorPollMs: worker.monitorPollMs, checkHeartbeatMs: worker.checkHeartbeatMs, checkTimeoutSeconds: worker.checkTimeoutSeconds });
		const values = computeValues(inputs);
		await writeReport({ out, ...(options.reportPath === undefined ? {} : { path: options.reportPath }), reportId: options.reportId, values, inputs, files, stack: { postgres: "16", temporalNamespace: stack.namespace } });
		return { values };
	} catch (error) {
		// What the executor said is kept next to the samples: the folder it lives in is removed with the stack.
		// The tail stays at the old path for the readers that know it; the whole files are kept in the run folder, which no later run replaces.
		context.world?.preserveEvidence();
		for (const name of ["executor.log", "executor.stderr.log"]) {
			try { writeFileSync(join(out, `failed-${name}`), readFileSync(name === "executor.log" ? join(context.world.factoryRoot, "executor.log") : context.world.executorStderrPath, "utf8").slice(-20_000)); } catch { /* none */ }
		}
		try {
			const rows = await stack.admin`SELECT o.id, o.state, o.payload, r.id AS run, r.worker_id, r.execution_id, (SELECT count(*) FROM audit_log a WHERE a.action = 'worker.stop_run' AND a.target_id = o.id)::int AS audits FROM outbox_events o LEFT JOIN task_runs r ON r.id = (o.payload->>'run_id')::uuid WHERE o.kind = 'stop_run' ORDER BY o.seq DESC LIMIT 4`;
			const text = JSON.stringify({ rows, worker: context.world.base.workerId }, null, 1);
			writeFileSync(join(out, "failed-orders.json"), text);
			writeFileSync(folder.path("failed-orders.json"), text);
		} catch { /* none */ }
		try {
			const text = `heartbeats seen ${context.world.proxy.heartbeatArrivals.length}; last answer: ${context.world.proxy.lastHeartbeatAnswer}\n`;
			writeFileSync(join(out, "failed-proxy.txt"), text);
			writeFileSync(folder.path("failed-proxy.txt"), text);
		} catch { /* none */ }
		for (const name of ["failed-executor.log", "failed-executor.stderr.log"]) keepCopy(folder, join(out, name), name);
		throw error;
	} finally {
		clearInterval(ticker);
		await context.load?.stop().catch(() => undefined);
		await context.world?.dispose().catch(() => undefined);
		await stack.dispose();
	}
};
