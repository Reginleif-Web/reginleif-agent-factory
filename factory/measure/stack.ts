// The stack driver of the measuring phase: ONE disposable compose stack (its own project name, ports, secrets and volumes, labelled with
// this process as owner so a dead run is swept by the existing reaper), brought up the way tests/control-main-stack.test.ts does it:
// PostgreSQL 16 with the factory's init, the real Temporal server on wall-clock time (not the time-skipping test server, which does not
// run activity timers in real time), a registered namespace, the migrated schema, and the real API in this process over a loopback port
// as role af_api. The executor and the Control Worker are started on top of it by machine-world.ts and control-child.ts.
// Nothing here names, touches or reuses a container that this run did not create (agent-factory-postgres-1 and af-embedder-* are not ours).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection } from "@temporalio/worker";
import postgres, { type Sql } from "postgres";
import { startApi, type RunningApi } from "../api/main.ts";
import { migrate } from "../db/migrate.ts";
import { claimPort, upOnFreePort, type PortHolder } from "../deploy/port-retry.ts";
import { runChecked, stackArgs, stackEnv, waitHealthy, realClock } from "../deploy/lib.ts";
import { createLogger } from "../lib/log.ts";
import { Cleanups, newBenchStackInfo, type SharedStackInfo } from "../tests/helpers.ts";

/** 1 day: the shortest retention the server accepts for a namespace (tests/machine-liveness-schedule.test.ts). */
const RETENTION_SECONDS = 24 * 60 * 60;
/** The stack start is about 60 s on this machine, four times that for a loaded one (tests/control-main-stack.test.ts). */
const START_MS = 240_000;

export interface MeasureStack {
	readonly info: SharedStackInfo;
	readonly cleanups: Cleanups;
	readonly temporalPort: number;
	readonly namespace: string;
	readonly connection: Connection;
	readonly native: NativeConnection;
	readonly client: Client;
	/** The schema owner (af_migrator): used to seed and to write the settings of a trial, never by a measured component. */
	readonly admin: Sql;
	readonly urls: { readonly migrator: string; readonly api: string; readonly control: string };
	readonly api: RunningApi;
	readonly apiBase: string;
	dispose(): Promise<void>;
}

const eventually = async <T>(check: () => Promise<T>, timeoutMs = 90_000): Promise<T> => {
	const deadline = realClock.now() + timeoutMs;
	for (;;) {
		try {
			return await check();
		} catch (error) {
			if (realClock.now() >= deadline) throw error;
			await realClock.sleep(300);
		}
	}
};

export const startMeasureStack = async (namespace = "af-measure"): Promise<MeasureStack> => {
	const cleanups = new Cleanups();
	const build = async (): Promise<MeasureStack> => {
		const info = await newBenchStackInfo(cleanups);
		const temporal: PortHolder = { port: await claimPort(), runId: info.runId };
		await upOnFreePort([info, temporal], () => cleanups.track(runChecked("docker", stackArgs(info, "up", "-d", "temporal"), { env: { ...stackEnv(info), AF_TEMPORAL_PORT: String(temporal.port) } })));
		const server = (await runChecked("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${info.project}`, "--filter", "label=com.docker.compose.service=temporal"])).split(/\s+/).filter(Boolean);
		if (server.length !== 1) throw new Error("one temporal container expected");
		await waitHealthy(server[0] as string, START_MS);
		const connection = await Connection.connect({ address: `127.0.0.1:${temporal.port}` });
		cleanups.add(() => connection.close());
		await eventually(async () => { await connection.workflowService.registerNamespace({ namespace, workflowExecutionRetentionPeriod: { seconds: RETENTION_SECONDS as never } }); });
		await eventually(async () => { await connection.workflowService.describeNamespace({ namespace }); });
		const client = new Client({ connection, namespace });
		const native = await NativeConnection.connect({ address: `127.0.0.1:${temporal.port}` });
		cleanups.add(() => native.close());

		const password = async (role: string): Promise<string> => encodeURIComponent((await readFile(join(info.secretsDir, role), "utf8")).trim());
		const url = async (role: string): Promise<string> => `postgres://${role}:${await password(role)}@127.0.0.1:${info.port}/agent_factory`;
		const urls = { migrator: await url("af_migrator"), api: await url("af_api"), control: await url("af_control") };
		await migrate({ url: urls.migrator });
		const admin = postgres(urls.migrator, { max: 4 });
		cleanups.add(() => admin.end());

		const api = await startApi({ host: "127.0.0.1", port: 0, databaseUrl: urls.api, reembedBatch: 1, reembedIntervalMs: 86_400_000, stopTimeoutMs: 10_000 } as Parameters<typeof startApi>[0], createLogger({ sink: () => undefined }));
		cleanups.add(() => api.stop());
		return { info, cleanups, temporalPort: temporal.port, namespace, connection, native, client, admin, urls, api, apiBase: `http://127.0.0.1:${api.port}`, dispose: () => cleanups.runAll() };
	};
	try {
		return await cleanups.track(build());
	} catch (error) {
		try {
			await cleanups.runAll();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "the measuring stack did not start, and removing what it had created failed too");
		}
		throw error;
	}
};
