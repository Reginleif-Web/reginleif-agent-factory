// The executor: what runs inside `worker/main.ts` (modules.md, "Executor start contract"). It looks over the execution folders
// it finds (startup recovery), registers the machine with the API, then serves the queues `machine-<id>` and `machine-<id>-gpu`
// (`<id>` is the worker row the registration answered, contracts/machine-queue.ts) of Temporal through the TLS proxy until `<root>/executor.stop` appears, and beats to the API meanwhile. Stopping closes its
// connections only: the agents and their runners are separate processes and go on (`raf factory stop` leaves them running).
import { access, readFile, readdir } from "node:fs/promises";
import { NativeConnection, Worker, type ActivityInterceptorsFactory } from "@temporalio/worker";

import { MACHINE_ACTIVITY_NAMES } from "../contracts/machine-activities.ts";
import { machineGpuQueue, machineQueue } from "../contracts/machine-queue.ts";
import { asTemporalFailure, createMachineActivities } from "./activities/index.ts";
import { syncAgentRecord } from "./agent-records.ts";
import { CREDENTIAL_CERTIFICATE, CREDENTIAL_KEY } from "./credentials.ts";
import { createMachine, type Machine, type MachinePorts } from "./machine.ts";
import { decide, endUnit } from "./recovery.ts";
import type { WorkerSettings } from "./settings.ts";
import { createStopOrderService } from "./stop-orders.ts";

export type LogFields = Readonly<Record<string, unknown>>;

export interface ExecutorOptions {
	readonly settings: WorkerSettings;
	readonly factoryRoot: string;
	readonly releaseDir: string;
	readonly version: string;
}

export interface ExecutorPorts extends MachinePorts {
	/** The Temporal connection; production dials the proxy with the certificate of the credential store. A test hands its own. */
	readonly connect?: () => Promise<{ readonly connection: NativeConnection; readonly close: () => Promise<void> }>;
	readonly log?: (event: string, fields?: LogFields) => void;
	/** Ends the executor like the stop file does (signals). */
	readonly abort?: AbortSignal;
	/** How long in-flight activities get after a stop request before they are cancelled; their agents are not touched. */
	readonly shutdownGraceMs?: number;
	/** Activity interceptors of both Workers; production passes none. The measuring phase times every real activity execution with it (measure/recorder.ts). */
	readonly activityInterceptors?: readonly ActivityInterceptorsFactory[];
}

/** The TLS settings of the connection to the proxy; the client key and certificate come from the credential store, in memory only. */
export async function connectToProxy(settings: WorkerSettings, ports: Pick<MachinePorts, "credentials">): Promise<{ connection: NativeConnection; close: () => Promise<void> }> {
	const tls = settings.temporal.tls;
	let options: Parameters<typeof NativeConnection.connect>[0];
	if (tls === null) {
		options = { address: settings.temporal.address };
	} else {
		const [certificate, key] = [await ports.credentials.read(CREDENTIAL_CERTIFICATE), await ports.credentials.read(CREDENTIAL_KEY)];
		if (certificate === null || key === null) throw new Error("the worker certificate or its key is not in the credential store");
		options = {
			address: settings.temporal.address,
			tls: {
				...(tls.serverName === undefined ? {} : { serverNameOverride: tls.serverName }),
				serverRootCACertificate: await readFile(tls.caFile),
				clientCertPair: { crt: Buffer.from(certificate, "utf8"), key: Buffer.from(key, "utf8") },
			},
		};
	}
	const connection = await NativeConnection.connect(options);
	return { connection, close: () => connection.close() };
}

/**
 * What the worker finds in its executions folder when it starts: every execution is looked up by the table; a run that is over
 * but left a unit behind (its runner died: F9; or the machine rebooted: F8, where the unit is gone by itself) is ended and
 * verified; every live unit gets its `agent.json`. Read-mostly: nothing is started.
 */
export async function recoverExecutions(machine: Machine, log: (event: string, fields?: LogFields) => void): Promise<Record<string, number>> {
	const counts: Record<string, number> = { collect: 0, attach: 0, died: 0, start: 0, unclear: 0, killed: 0 };
	let names: string[] = [];
	try {
		names = await readdir(machine.layout.executions);
	} catch {
		return counts;
	}
	for (const executionId of names) {
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(executionId)) continue;
		try {
			const entry = await machine.deps.ledger.get(executionId);
			const provider = entry?.provider ?? "claude";
			const verdict = await decide(machine.recovery, executionId, provider);
			counts[verdict.action] = (counts[verdict.action] ?? 0) + 1;
			if (verdict.action === "died") {
				const end = await endUnit(machine.recovery, executionId, provider, undefined);
				if (end.dead && end.killed) counts.killed = (counts.killed ?? 0) + 1;
				log("recovery", { executionId, action: "died", unitDead: end.dead });
			} else if (verdict.action === "attach") {
				await syncAgentRecord(machine.deps.open(executionId).folder, machine.deps.table).catch(() => undefined);
				log("recovery", { executionId, action: "attach" });
			} else if (verdict.action === "unclear") {
				log("recovery", { executionId, action: "unclear", evidence: verdict.evidence });
			}
		} catch (error) {
			log("recovery-error", { executionId, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return counts;
}

/** Ids of the runs that are alive now, for the heartbeat (api.md: "run ids alive"). */
async function aliveRuns(machine: Machine): Promise<string[]> {
	const alive: string[] = [];
	for (const entry of await machine.deps.ledger.all()) {
		const verdict = await decide(machine.recovery, entry.executionId, entry.provider);
		if (verdict.action === "attach") alive.push(entry.runId);
	}
	return alive;
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/** Runs until `<root>/executor.stop` appears (or `ports.abort` fires). Resolves after the workers have shut down and the connection is closed. */
export async function runExecutor(options: ExecutorOptions, ports: ExecutorPorts): Promise<{ readonly reason: "stop-file" | "abort" }> {
	const log = ports.log ?? ((): void => undefined);
	const machine = createMachine(options, ports);
	const { settings } = options;
	const stopRequested = async (): Promise<"stop-file" | "abort" | null> => (ports.abort?.aborted === true ? "abort" : (await exists(machine.layout.stop)) ? "stop-file" : null);

	log("start", { machineId: settings.machineId, version: options.version });
	log("recovered", await recoverExecutions(machine, log));

	// Registration comes first and is repeated until it works: without the server nothing new is started (architecture.md).
	let registered: { workerId: string; status: "online" | "outdated" } | null = null;
	while (registered === null) {
		const stop = await stopRequested();
		if (stop !== null) return { reason: stop };
		try {
			registered = await machine.deps.register();
		} catch (error) {
			log("register-failed", { error: error instanceof Error ? error.message : String(error) });
			await machine.deps.clock.sleep(settings.heartbeatMs);
		}
	}
	const workerId = registered.workerId;
	log("registered", { workerId, status: registered.status });

	// The stop orders of the server come with the heartbeat. Those already open are carried out before anything is served, so a run
	// whose rights ended while this worker was down is killed before it can be attached to or continued (database.md, Where a right can live).
	const stopOrders = createStopOrderService({
		api: machine.api,
		ports: { recovery: machine.recovery, providerOf: async (executionId) => (await machine.deps.ledger.get(executionId))?.provider ?? null, wait: (ms) => machine.deps.clock.sleep(ms) },
		aliveRuns: () => aliveRuns(machine),
		onServerTime: (serverTime) => machine.noteServerTime(serverTime),
		log,
	});
	try {
		await stopOrders.drain(workerId);
	} catch (error) {
		log("stop-orders-failed", { error: error instanceof Error ? error.message : String(error) });
	}

	const connected = registered.status === "online" ? await (ports.connect ?? (() => connectToProxy(settings, ports)))() : null;
	const activities = createMachineActivities(machine.deps);
	const wrapped = Object.fromEntries(
		MACHINE_ACTIVITY_NAMES.map((name) => [
			name,
			async (input: unknown): Promise<unknown> => {
				try {
					return await activities[name](input);
				} catch (error) {
					throw asTemporalFailure(error);
				}
			},
		]),
	);
	// The queues are named by the worker row the server registered this machine as, the id the workflow and the relay's orders route by
	// (contracts/machine-queue.ts), never by the machine's own text name.
	const queue = machineQueue(workerId);
	const gpuQueue = machineGpuQueue(workerId);
	const subset = (names: readonly string[]): Record<string, (input: unknown) => Promise<unknown>> => Object.fromEntries(names.map((name) => [name, wrapped[name] as (input: unknown) => Promise<unknown>]));
	const grace = ports.shutdownGraceMs ?? 2000;
	const interceptors = ports.activityInterceptors === undefined ? {} : { interceptors: { activity: [...ports.activityInterceptors] } };
	const workers =
		connected === null
			? []
			: [
					await Worker.create({ connection: connected.connection, namespace: settings.temporal.namespace, taskQueue: queue, activities: subset(MACHINE_ACTIVITY_NAMES.filter((name) => name !== "RunGpuJob")), shutdownGraceTime: grace, ...interceptors }),
					// One slot: a machine runs one GPU job at a time (architecture.md, Task queues).
					await Worker.create({ connection: connected.connection, namespace: settings.temporal.namespace, taskQueue: gpuQueue, activities: subset(["RunGpuJob"]), maxConcurrentActivityTaskExecutions: 1, shutdownGraceTime: grace, ...interceptors }),
				];
	log("serving", { queues: workers.length === 0 ? [] : [queue, gpuQueue] });

	let reason: "stop-file" | "abort" = "stop-file";
	let stopping = false;
	const beat = async (): Promise<void> => {
		try {
			// The heartbeat also carries the stop orders in and their results out; orders of the answer are carried out here, and the
			// next beat reports them (or the drain below, when an order was carried out).
			if ((await stopOrders.serve(workerId)) > 0) await stopOrders.drain(workerId);
		} catch (error) {
			log("heartbeat-failed", { error: error instanceof Error ? error.message : String(error) });
		}
	};
	const beatTimer = setInterval(() => void beat(), settings.heartbeatMs);
	const stopTimer = setInterval(() => {
		void stopRequested().then((found) => {
			if (found === null || stopping) return;
			stopping = true;
			reason = found;
			log("stopping", { reason: found });
			for (const worker of workers) try { worker.shutdown(); } catch { /* already shutting down */ }
		});
	}, settings.stopPollMs);
	// A ComfyUI this worker started goes down after its idle period (owner decision); one the owner started is never touched (adapters/comfyui/process.ts).
	const gpu = machine.deps.gpu;
	const idleTimer =
		gpu === undefined
			? null
			: setInterval(() => {
					gpu.stopIfIdle().then(
						(outcome) => {
							if (outcome === "stopped") log("comfyui-stopped", { reason: "idle" });
						},
						(error: unknown) => log("comfyui-idle-check-failed", { error: error instanceof Error ? error.message : String(error) }),
					);
				}, gpu.idleCheckMs);
	idleTimer?.unref();
	try {
		if (workers.length === 0) {
			// An outdated machine serves nothing; it waits for its stop (the owner upgrades it) and keeps its heartbeat.
			while ((await stopRequested()) === null) await machine.deps.clock.sleep(settings.stopPollMs);
			reason = (await stopRequested()) ?? "stop-file";
		} else {
			await Promise.all(workers.map((worker) => worker.run()));
		}
	} finally {
		clearInterval(beatTimer);
		clearInterval(stopTimer);
		if (idleTimer !== null) clearInterval(idleTimer);
		await connected?.close().catch(() => undefined);
	}
	log("stopped", { reason });
	return { reason };
}
