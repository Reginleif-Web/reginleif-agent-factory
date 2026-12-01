// The real Control Worker process against the real stack of deploy/compose.yml (Postgres, the schema step, the Temporal server):
// it starts, creates the machine-liveness Schedule, relays a task's outbox row into a workflow, and stops with status 0 on the
// supervisor's stop message. The password reaches it only as the file `af_control` of the stack's secrets directory. The stack is
// brought up the way tests/machine-liveness-schedule.test.ts does it. The parts with fakes are in control-main.test.ts.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { Client, Connection } from "@temporalio/client";
import { freePort, realClock, runChecked, stackArgs, stackEnv, waitHealthy } from "../deploy/lib.ts";
import { MACHINE_LIVENESS_SCHEDULE_ID } from "../control/machine-liveness-schedule.ts";
import { READY_LINE, STOP_MESSAGE } from "../control/main.ts";
import { taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { connectBench, jsonb } from "./database-bench.ts";
import { Cleanups, newBenchStackInfo, type SharedStackInfo } from "./helpers.ts";
import { stubSettings } from "./temporal/task-stub.ts";

const NAMESPACE = "af-control-main-test";
// 1 day: the shortest retention the server accepts for a namespace (same as tests/machine-liveness-schedule.test.ts).
const RETENTION_SECONDS = 24 * 60 * 60;
// Same bounds as tests/machine-liveness-schedule.test.ts: the stack start is about 60 s on this machine, four times that for a loaded one.
const START_MS = 240_000;
const TEST_MS = 300_000;
const mainPath = decodeURIComponent(new URL("../control/main.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

describe("the Control Worker process on the real stack", { concurrency: false }, () => {
	const cleanups = new Cleanups();
	let info: SharedStackInfo;
	let port = 0;
	let connection: Connection;
	let client: Client;
	let sql: ReturnType<typeof connectBench>;
	let child: ChildProcess | undefined;

	// Polls `check` until it returns without throwing; rethrows the last error at the deadline (conditions, not fixed waits).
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

	before(async () => {
		info = await newBenchStackInfo(cleanups);
		port = await freePort();
		const env = { ...stackEnv(info), AF_TEMPORAL_PORT: String(port) };
		try {
			await cleanups.track(runChecked("docker", stackArgs(info, "up", "-d", "temporal"), { env }));
		} catch (error) {
			throw new Error(`the Temporal stack did not start: ${(error as Error).message}`);
		}
		const server = (await runChecked("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${info.project}`, "--filter", "label=com.docker.compose.service=temporal"])).split(/\s+/).filter(Boolean);
		assert.equal(server.length, 1, "one temporal container expected");
		await waitHealthy(server[0] as string, START_MS);
		connection = await Connection.connect({ address: `127.0.0.1:${port}` });
		cleanups.add(() => connection.close());
		// Compose creates no namespace: the application registers its own (the test does what the application's start does).
		await eventually(async () => {
			await connection.workflowService.registerNamespace({ namespace: NAMESPACE, workflowExecutionRetentionPeriod: { seconds: RETENTION_SECONDS as never } });
		});
		await eventually(async () => {
			await connection.workflowService.describeNamespace({ namespace: NAMESPACE });
		});
		client = new Client({ connection, namespace: NAMESPACE });
		// The tables, the way the install does it (deployment.md "Migrations"), then the measured values the start check needs.
		const migratorPassword = (await readFile(join(info.secretsDir, "af_migrator"), "utf8")).trim();
		const url = `postgres://af_migrator:${encodeURIComponent(migratorPassword)}@127.0.0.1:${info.port}/agent_factory`;
		await migrate({ url });
		sql = connectBench(url);
		cleanups.add(() => sql.end());
		for (const [key, value] of Object.entries({ ...stubSettings(), "stop.orderSeconds": 30 })) await sql`INSERT INTO settings(key,value) VALUES (${key}, ${jsonb(value)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	});

	after(async () => {
		if (child !== undefined && child.exitCode === null) child.kill();
		await cleanups.runAll();
	});

	it("starts, creates the Schedule, relays an outbox row into a workflow and stops cleanly on the stop message", { timeout: TEST_MS }, async () => {
		const taskId = randomUUID();
		const outboxId = randomUUID();
		await sql`INSERT INTO tasks (id, depth, status, workflow_run_id) VALUES (${taskId}, 0, 'CREATED', NULL)`;
		await sql`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload) VALUES (${outboxId}, 'start_workflow', ${taskId}, 'pending', 0, NULL)`;

		child = spawn(process.execPath, [mainPath], {
			env: { ...process.env, AF_SECRETS_DIR: info.secretsDir, AF_PG_PORT: String(info.port), AF_TEMPORAL_PORT: String(port), AF_TEMPORAL_NAMESPACE: NAMESPACE },
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		});
		const process_ = child;
		let output = "";
		process_.stderr!.on("data", (chunk) => { output += chunk; });
		const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => process_.once("exit", (code, signal) => resolve({ code, signal })));
		await new Promise<void>((resolve, reject) => {
			createInterface({ input: process_.stdout! }).on("line", (line) => { output += `${line}\n`; if (line.includes(READY_LINE)) resolve(); });
			void exited.then(() => reject(new Error(`the process exited before it was ready: ${output}`)));
		});

		assert.equal((await client.schedule.getHandle(MACHINE_LIVENESS_SCHEDULE_ID).describe()).spec.intervals?.[0]?.every !== undefined, true, "the machine-liveness Schedule exists");
		await eventually(async () => assert.equal((await client.workflow.getHandle(taskWorkflowId(taskId)).describe()).taskQueue, "control"));
		await eventually(async () => assert.match((await sql`SELECT state FROM outbox_events WHERE id = ${outboxId}`)[0]?.state, /^(sent|done)$/));
		assert.ok(!output.includes((await readFile(join(info.secretsDir, "af_control"), "utf8")).trim()), "the password of af_control is nowhere in the output");

		// Windows cannot deliver SIGTERM to a process (the system ends it at once, no handler runs), so there the supervisor message
		// takes the same stop path.
		if (process.platform === "win32") process_.send(STOP_MESSAGE);
		else process_.kill("SIGTERM");
		assert.deepEqual(await exited, { code: 0, signal: null }, output);
		await client.workflow.getHandle(taskWorkflowId(taskId)).terminate("test ended").catch(() => undefined);
	});
});
