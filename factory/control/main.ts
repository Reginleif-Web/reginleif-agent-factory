// The Control Worker process: `node factory/control/main.ts --factory-root <root> --release-dir <release>` (docs/agent-factory/deployment.md
// "Starting the Control Worker"). Like the API it is a process on the host, next to the compose stack, not a container: it reaches PostgreSQL
// as `af_control` and the Temporal frontend on 127.0.0.1 in plaintext (security.md D6). Settings come from the environment, the password from
// the file `af_control` in AF_SECRETS_DIR (never from an environment variable), the same way api/main.ts does it; the factory root and the
// release folder are the two arguments the worker gets too, so one layout (Rig's) names them for every process of the machine.
//
// One process runs four things (temporal.md "Workers", modules.md `F/control/`): the Temporal Worker of queue `control` (workflows and
// local activities), the outbox relay, the loop over the BLOCKED tasks of the chief engineer, and the Schedule of the machine-liveness
// pass (created at the start by createControlWorker). They are one unit: when any of them ends or fails, the others are stopped and the
// process exits with status 1, so a supervisor restarts it whole. A relay or a loop that died alone would leave tasks that never start or
// blocks that nobody answers while the process still looks alive.
import { hostname } from "node:os";
import { isAbsolute } from "node:path";
import { Client, Connection } from "@temporalio/client";
import { IllegalStateError } from "@temporalio/common";
import { NativeConnection, type WorkflowBundleWithSourceMap } from "@temporalio/worker";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { integerValue, parseCliArgs, reportCliFailure, UsageError, type CliSpec } from "../deploy/cli-args.ts";
import { stopFileOf, watchStopFile } from "../deploy/process-contract.ts";
import type { Repo } from "../db/repo/index.ts";
import type { SettingsReader } from "../db/repo/settings.ts";
import { layoutOf } from "../worker/settings.ts";
import { createRetentionLoop, loadSweepSeconds } from "./retention.ts";
import { createLogger } from "../lib/log.ts";
import type { AskChiefEngineerWiring } from "./activities/engineer-run.ts";
import { createControlActivities, createEngineerSteps, loadEngineerStepBounds } from "./activities/index.ts";
import type { DeadlineTimer } from "./step-deadline.ts";
import { createBlockAnswerLoop } from "./block-answer-loop.ts";
import { createGateSweep } from "./gate-sweep.ts";
import { createRightsRequestLoop } from "./rights-request-loop.ts";
import { loadEngineerWiring, readOwnMachineId } from "./engineer-wiring.ts";
import { connectControl, controlPassword } from "./index.ts";
import { createOutboxRelay, loadRelaySettings, type RelayEffects, type RelayRepo, type RelayTimers } from "./outbox-relay.ts";
import { createCleanupEffect } from "./cleanup-effect.ts";
import { createMachineOrders, type MachineOrders } from "./machine-orders.ts";
import { createStopRunEffect, folderBypass, loadStopOrderSeconds, stopConfirmation, temporalStop } from "./stop-run-effect.ts";
import { createWorkflowClient } from "./workflow-client.ts";
import { ControlSettingsError, createControlWorker, readControlSettings } from "./worker.ts";

const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "localhost"];

export interface ControlConfig {
	readonly secretsDir: string;
	readonly pgPort: number;
	readonly database: string;
	/** Temporal frontend, always on the loopback in plaintext: the loopback port is the owner's, not a worker's (deployment.md "Temporal server"). */
	readonly temporalAddress: string;
	readonly namespace: string;
	/**
	 * The factory root of this machine, given by Rig as `--factory-root` (the same root, from the same layout, as the worker's): the worker's
	 * `<root>/executions` folder (the `stop_run` bypass), its `worker.json` (how Claude runs here, for the chief engineer) and `<root>/control.stop`.
	 */
	readonly factoryRoot: string;
	/** The release folder this process runs from, given by Rig as `--release-dir`: the runner and the permission hook of the engineer's runs are its files. */
	readonly releaseDir: string;
	/** Longest time a stop may take; after it the process ends with status 1 (the same limit and name as the API's). */
	readonly stopTimeoutMs: number;
}

type Env = Readonly<Record<string, string | undefined>>;

// Chosen, not measured: the API's own stop limit (api/main.ts), so one supervisor setting covers both processes.
const DEFAULT_STOP_TIMEOUT_MS = "10000";

/** `--factory-root` and `--release-dir`: exactly the two options the worker is started with (worker/main.ts), the same values from Rig's one layout. */
export const CONTROL_ARGS: CliSpec = { flags: { "--factory-root": "value", "--release-dir": "value" }, required: ["--factory-root", "--release-dir"] };

export const loadControlConfig = (env: Env, argv: readonly string[]): ControlConfig => {
	// One source of truth for the factory root: the argument Rig passes. A variable of the same purpose would be a second one that could disagree.
	if (env.AF_FACTORY_ROOT) throw new UsageError("AF_FACTORY_ROOT is no longer read: the factory root is the argument --factory-root, the same one the worker gets");
	const { values } = parseCliArgs(argv, CONTROL_ARGS);
	const factoryRoot = values["--factory-root"] as string;
	const releaseDir = values["--release-dir"] as string;
	if (!isAbsolute(factoryRoot)) throw new UsageError("--factory-root must be an absolute path");
	if (!isAbsolute(releaseDir)) throw new UsageError("--release-dir must be an absolute path");
	const secretsDir = env.AF_SECRETS_DIR;
	if (!secretsDir) throw new UsageError("AF_SECRETS_DIR is required");
	const database = env.AF_PG_DATABASE ?? "agent_factory";
	if (!/^[A-Za-z0-9_]+$/.test(database)) throw new UsageError("AF_PG_DATABASE may hold letters, digits and underscores only");
	const temporalHost = env.AF_TEMPORAL_HOST ?? "127.0.0.1";
	if (!LOOPBACK_HOSTS.includes(temporalHost)) throw new UsageError(`AF_TEMPORAL_HOST ${temporalHost} is not loopback: the Control Worker reaches Temporal in plaintext on the loopback only (security.md D6)`);
	return {
		secretsDir,
		factoryRoot,
		releaseDir,
		pgPort: integerValue("AF_PG_PORT", env.AF_PG_PORT ?? "55432", 1, 65535),
		database,
		temporalAddress: `${temporalHost}:${integerValue("AF_TEMPORAL_PORT", env.AF_TEMPORAL_PORT ?? "7233", 1, 65535)}`,
		namespace: env.AF_TEMPORAL_NAMESPACE || "default",
		stopTimeoutMs: integerValue("AF_CONTROL_STOP_TIMEOUT_MS", env.AF_CONTROL_STOP_TIMEOUT_MS ?? DEFAULT_STOP_TIMEOUT_MS, 1, 600_000),
	};
};

export interface StartControlOptions {
	readonly repo: Repo;
	readonly db: PostgresJsDatabase<any>;
	readonly connection: NativeConnection;
	readonly client: Client;
	/** The wiring of the chief engineer's adapter. Without it the engineer is "not configured": its blocks and requests wait (answer-block.ts). */
	readonly engineer?: AskChiefEngineerWiring;
	/** The executions folder of this machine (`<factory root>/executions`, worker/settings.ts): where a `stop_run` order that the worker did not answer is bypassed. */
	readonly executionsRoot?: string;
	/** `machineId` of this machine's worker.json: the bypass writes the stop request only for runs whose worker is this machine. Unknown: no run is bypassed. */
	readonly machineId?: string;
	/** How the Control Worker sends an order to a machine (stop, cleanup, retention); tests pass their own. Default: Temporal through `client`. */
	readonly orders?: MachineOrders;
	/** Replaces the production effects of the outbox orders (controlEffects); tests pass their own. */
	readonly effects?: RelayEffects;
	/** Names the relay in `lease_owner`; unique per process. */
	readonly owner: string;
	readonly namespace?: string;
	readonly workflowsPath?: string;
	readonly workflowBundle?: WorkflowBundleWithSourceMap;
	readonly timers?: RelayTimers;
	/** The timer and the clock of the deadlines of the loops' calls (step-deadline.ts); tests pass fake ones, production uses the real ones. */
	readonly deadlineTimer?: DeadlineTimer;
	readonly now?: () => number;
	readonly relayIdleMs?: number;
	readonly blockIdleMs?: number;
	readonly rightsIdleMs?: number;
	readonly log?: (message: string, error: unknown) => void;
}

/**
 * The effects of the outbox orders the relay carries out itself. `stop_run`: answered by the worker's confirmation, else, for a run of this
 * very machine (`machineId`, the host's worker.json), bypassed through the runner's stop-request file after `stop.orderSeconds`
 * (stop-run-effect.ts); a run of another machine is never bypassed and its order stays open for that machine's heartbeat. It is also sent
 * at once to the machine's queue as StopExecution when `orders` is given. `cleanup`: CleanupWorkspace on the machine of each worktree of
 * the task (cleanup-effect.ts); without `orders` such a row fails with a message, is tried again, and after `relay.maxAttempts` the owner
 * is told once (temporal.md "Retry limit"); it is never reported as done. Both kinds end `sent` here and the relay closes them on the
 * recorded answer (outbox-relay.ts, OUTBOX_COMPLETION).
 */
export const controlEffects = (repo: Pick<Repo, "settings" | "workers" | "tasks">, host: { readonly executionsRoot?: string | undefined; readonly machineId?: string | undefined }, orders?: MachineOrders, log?: (message: string, error: unknown) => void): RelayEffects => ({
	stopRun: createStopRunEffect({
		settings: repo.settings,
		confirmed: (orderId) => repo.workers.confirmedStop(orderId),
		// With no executions folder known, no run is reachable from here: the bypass declines, and the order stays open for the heartbeat.
		bypass: host.executionsRoot === undefined
			? async () => false
			: folderBypass(host.executionsRoot, { machineId: host.machineId, machineOf: (executionId) => repo.workers.machineOfExecution(executionId) }),
		confirm: stopConfirmation(repo),
		...(orders === undefined ? {} : temporalStop(repo, orders)),
		...(log === undefined ? {} : { onDispatchError: (error: unknown, order: { orderId: string }) => log(`stop order ${order.orderId}: Temporal did not carry it out, the heartbeat still will`, error) }),
	}),
	cleanup: orders === undefined ? async () => { throw new Error("no machine orders are wired into the Control Worker") } : createCleanupEffect({ tasks: repo.tasks, orders }),
});

export interface RunningControl {
	/** Settles when every part has ended: resolves after `stop()`, rejects with the first failure of any part. */
	readonly done: Promise<void>;
	/** Stops the Worker, the relay and the loop and waits for them; rejects with the earlier failure when a part had already failed. */
	stop(): Promise<void>;
}

/**
 * Checks every setting the parts need, then starts them together. Throws ControlSettingsError (nothing started, nothing left open)
 * when a setting is unset or invalid; the connections are the caller's and stay open.
 */
export const startControl = async (options: StartControlOptions): Promise<RunningControl> => {
	const log = options.log ?? ((message: string, error: unknown) => { if (error === null) console.log(message); else console.error(message); });
	try {
		await loadRelaySettings(options.repo.settings);
	} catch (error) {
		throw new ControlSettingsError(`Outbox relay does not start: ${error instanceof Error ? error.message : String(error)}`);
	}
	// A stop order is the critical reaction (D32): its wait has no default, so a missing value stops the start instead of failing every order later.
	if (options.effects === undefined) {
		await readControlSettings(options.repo.settings);
		try {
			await loadStopOrderSeconds(options.repo.settings);
		} catch (error) {
			throw new ControlSettingsError(`Control Worker does not start: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const activities = createControlActivities(options.repo, options.db, options.engineer);
	const worker = await createControlWorker({
		connection: options.connection,
		client: options.client,
		settings: options.repo.settings,
		activities,
		...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
		...(options.workflowsPath !== undefined ? { workflowsPath: options.workflowsPath } : {}),
		...(options.workflowBundle !== undefined ? { workflowBundle: options.workflowBundle } : {}),
	});
	// The chief engineer's steps are the loops' own calls (catalog place `loop`): they are not given to the Temporal worker. No workflow task bounds
	// them, so each is made with a deadline of its `S` and a window of its `C` (step-deadline.ts); the worker's own start check has just validated the keys.
	const engineerSteps = createEngineerSteps(options.repo, options.db, options.engineer, { bounds: await loadEngineerStepBounds(options.repo.settings), ...(options.deadlineTimer === undefined ? {} : { timer: options.deadlineTimer }), ...(options.now === undefined ? {} : { now: options.now }), log });
	const orders = options.orders ?? createMachineOrders(options.client, options.repo.settings, { ...(options.deadlineTimer === undefined ? {} : { timer: options.deadlineTimer }) });
	const relay = createOutboxRelay({
		repo: options.repo as unknown as RelayRepo,
		workflows: createWorkflowClient(options.client),
		...(options.deadlineTimer === undefined ? {} : { deadlines: options.deadlineTimer }),
		effects: options.effects ?? controlEffects(options.repo, { executionsRoot: options.executionsRoot, machineId: options.machineId }, orders, log),
		owner: options.owner,
		...(options.timers !== undefined ? { timers: options.timers } : {}),
		log,
	});
	const blockLoop = createBlockAnswerLoop({
		repo: options.repo,
		answer: (input) => engineerSteps.AnswerBlock(input),
		...(options.timers !== undefined ? { timers: options.timers } : {}),
		log,
	});
	// The right requests of agents (the permission hook's, the worker's): the loop that calls `AskChiefEngineer`, so a request is answered instead of waiting out the hook.
	const rightsLoop = createRightsRequestLoop({
		repo: options.repo,
		ask: (input) => engineerSteps.AskChiefEngineer(input),
		...(options.timers !== undefined ? { timers: options.timers } : {}),
		log,
	});

	// Logs, artifacts and execution folders are removed by their retention periods (database.md "Retention"). The interval has no default:
	// unset, no sweep runs and the Control Worker says which key is missing.
	const sweepEvery = await loadSweepSeconds(options.repo.settings);
	if (!("seconds" in sweepEvery)) log(`retention sweep is not scheduled: ${sweepEvery.reason}`, null);
	const retentionLoop = "seconds" in sweepEvery
		? createRetentionLoop({
			deps: { repo: options.repo, orders },
			intervalSeconds: sweepEvery.seconds,
			...(options.timers !== undefined ? { timers: options.timers } : {}),
			log,
		})
		: undefined;

	// The end of a usage-limit gate is a change that nobody writes: this loop writes it, and the wake rows of the tasks parked on the gate come with it.
	const gateSweep = createGateSweep({ repo: options.repo, ...(options.timers !== undefined ? { timers: options.timers } : {}), log });

	const abort = new AbortController();
	let failure: Error | undefined;
	const halt = (): void => {
		abort.abort();
		// A Worker that already left RUNNING (its own shutdown on a signal, or a failure) refuses a second shutdown.
		try { worker.shutdown(); } catch (error) { if (!(error instanceof IllegalStateError)) throw error; }
	};
	const fail = (error: Error): void => { failure ??= error; halt(); };
	// A part that ends while nobody asked it to is a failure, whatever way it ended.
	const part = (name: string, run: () => Promise<void>): Promise<void> => run().then(
		() => { if (!abort.signal.aborted) fail(new Error(`${name} ended by itself`)); },
		(error: unknown) => fail(new Error(`${name} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error })),
	);
	const done = Promise.all([
		part("the Temporal worker", () => worker.run()),
		part("the outbox relay", () => relay.run(abort.signal, options.relayIdleMs)),
		part("the block answer loop", () => blockLoop.run(abort.signal, options.blockIdleMs)),
		part("the rights request loop", () => rightsLoop.run(abort.signal, options.rightsIdleMs)),
		part("the gate sweep", () => gateSweep.run(abort.signal)),
		...(retentionLoop === undefined ? [] : [part("the retention sweep", () => retentionLoop.run(abort.signal))]),
	]).then(() => { if (failure) throw failure; });
	// The caller learns of a failure through `done`; this keeps one that comes before it is awaited from being an unhandled rejection.
	done.catch(() => undefined);
	return { done, stop: async () => { halt(); await done; } };
};

export const READY_LINE = "af-control ready";
export const STOP_MESSAGE = "af-control-stop";

export interface SignalSource {
	once(event: string, listener: () => void): unknown;
	on(event: string, listener: (message: unknown) => void): unknown;
}

// A stop request arrives as SIGINT or SIGTERM. Windows cannot deliver SIGTERM to a process (the system ends it at once), so a
// supervisor that started the process with an IPC channel sends the message "af-control-stop" instead.
export const installShutdown = (source: SignalSource, stop: () => void): void => {
	let started = false;
	const run = () => { if (!started) { started = true; stop(); } };
	source.once("SIGINT", run);
	source.once("SIGTERM", run);
	source.on("message", (message) => { if (message === STOP_MESSAGE) run(); });
};

const USAGE = "usage: node factory/control/main.ts --factory-root <root> --release-dir <release> (settings: AF_SECRETS_DIR, AF_PG_PORT, AF_PG_DATABASE, AF_TEMPORAL_HOST, AF_TEMPORAL_PORT, AF_TEMPORAL_NAMESPACE, AF_CONTROL_STOP_TIMEOUT_MS)";

/**
 * Every start check at once: the settings of the parts and the chief engineer's wiring (its keys, worker.json and the adapter's own
 * settings). Throws one ControlSettingsError naming every problem, or returns the wiring.
 */
export const checkStart = async (settings: SettingsReader, engineer: Parameters<typeof loadEngineerWiring>[0]): Promise<AskChiefEngineerWiring> => {
	const [parts, wiring] = await Promise.allSettled([readControlSettings(settings), loadEngineerWiring(engineer)]);
	const refusals = [parts, wiring].flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
	const other = refusals.find((reason) => !(reason instanceof ControlSettingsError));
	if (other !== undefined) throw other;
	if (refusals.length > 0) throw new ControlSettingsError(refusals.map((reason) => (reason as ControlSettingsError).message).join("; "));
	return (wiring as PromiseFulfilledResult<AskChiefEngineerWiring>).value;
};

const main = async (): Promise<number> => {
	const config = loadControlConfig(process.env, process.argv.slice(2));
	// The password is also given to the logger, so a message that carries it by mistake is redacted.
	const log = createLogger({ secretValues: [await controlPassword(config.secretsDir)] });
	const sink = (message: string, error: unknown) => { if (error === null) log.info(message); else log.error(`${message}${error instanceof Error && error.stack ? ` | ${error.stack}` : ""}`); };
	const control = await connectControl({ secretsDir: config.secretsDir, port: config.pgPort, database: config.database });
	let native: NativeConnection | undefined;
	let connection: Connection | undefined;
	try {
		// A wrong password or a missing database ends the start here, before anything else is opened.
		await control.client`SELECT 1`;
		// The settings are checked before Temporal is touched: a refusal names every missing key and leaves nothing running.
		const engineer = await checkStart(control.repo.settings, { settings: control.repo.settings, factoryRoot: config.factoryRoot, releaseDir: config.releaseDir });
		native =await NativeConnection.connect({ address: config.temporalAddress });
		connection = await Connection.connect({ address: config.temporalAddress });
		const running = await startControl({
			repo: control.repo,
			db: control.db,
			connection: native,
			client: new Client({ connection, namespace: config.namespace }),
			namespace: config.namespace,
			engineer,
			executionsRoot: layoutOf(config.factoryRoot).executions,
			machineId: await readOwnMachineId(config.factoryRoot),
			owner: `control-${hostname()}-${process.pid}`,
			log: sink,
		});
		let stopping = false;
		const stop = (): void => {
			if (stopping) return;
			stopping = true;
			// The stop is bounded: when something keeps the process alive past the limit, it ends with status 1.
			setTimeout(() => process.exit(1), config.stopTimeoutMs).unref();
			running.stop().catch(() => undefined);
		};
		installShutdown(process, stop);
		// Rig's stop request (`<root>/control.stop`, the contract of the worker's `executor.stop`): a signal cannot reach a detached process on Windows.
		watchStopFile(stopFileOf(config.factoryRoot, "control"), stop);
		log.info(`${READY_LINE} on queue control, temporal ${config.temporalAddress}`);
		try {
			await running.done;
			return 0;
		} catch (error) {
			if (stopping) return 0;
			log.error(`control worker stopped: ${error instanceof Error ? error.message : String(error)}`);
			return 1;
		}
	} finally {
		await native?.close().catch(() => undefined);
		await connection?.close().catch(() => undefined);
		await control.close();
		// An open IPC channel (a supervisor's) would keep the process alive after the stop.
		if (process.connected) process.disconnect();
	}
};

if (import.meta.main) {
	try {
		const code = await main();
		process.exitCode = code;
		// The SDK runtime's native threads do not keep Node alive, but a stop that hangs is bounded by the timer above.
	} catch (error) {
		// A start check that failed is a configuration problem, exit 2 like a bad environment setting (deployment.md "Starting the API").
		reportCliFailure(error instanceof ControlSettingsError ? new UsageError(error.message) : error, "control worker failed to start", USAGE);
	}
}
