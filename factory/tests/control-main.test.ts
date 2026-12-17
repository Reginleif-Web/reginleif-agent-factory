// The Control Worker process (control/main.ts, deployment.md "Starting the Control Worker"): the start check, the four parts running
// together, and the stop. The real database (one disposable database per file) and the real Worker on the time-skipping test server;
// the model is the fake that implements the AgentAdapter interface (tests/fake-engineer-adapter.ts). The real Temporal server of the
// compose stack, the Schedule and the real process are in control-main-stack.test.ts.
import assert from "node:assert/strict";
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Client } from "@temporalio/client";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { SettingsReader } from "../db/repo/settings.ts";
import { allTimeoutKeys } from "../control/activity-catalog.ts";
import { installShutdown, loadControlConfig, startControl, STOP_MESSAGE, type StartControlOptions } from "../control/main.ts";
import { ControlSettingsError } from "../control/worker.ts";
import { taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { UsageError } from "../deploy/cli-args.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { controlBundle, stubSettings } from "./temporal/task-stub.ts";

const mainPath = decodeURIComponent(new URL("../control/main.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const bench = databaseBench(import.meta.url);
// Bounds of a wait on a real condition (a row, a workflow): a poll every 50 ms, never a fixed sleep.
const POLL_MS = 50;
const WAIT_MS = 30_000;
const PROCESS_MS = 60_000;

const readerOf = (snapshot: Record<string, unknown>): SettingsReader => ({ snapshot: async (keys) => Object.fromEntries(keys.filter((key) => key in snapshot).map((key) => [key, snapshot[key]])) }) as SettingsReader;

const eventually = async <T>(check: () => Promise<T>, timeoutMs = WAIT_MS): Promise<T> => {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			return await check();
		} catch (error) {
			if (Date.now() >= deadline) throw error;
			await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		}
	}
};

describe("the settings of the process", () => {
	const env = { AF_SECRETS_DIR: "/secrets" };
	const root = resolve("/factory-root");
	const release = resolve("/factory-root/releases/abc");
	const argv = ["--factory-root", root, "--release-dir", release];

	it("the defaults are the API's: PostgreSQL 55432, Temporal on the loopback 7233, namespace default", () => {
		assert.deepEqual(loadControlConfig(env, argv), { secretsDir: "/secrets", factoryRoot: root, releaseDir: release, pgPort: 55432, database: "agent_factory", temporalAddress: "127.0.0.1:7233", namespace: "default", stopTimeoutMs: 10_000 });
	});

	it("a Temporal address that is not the loopback is refused: the Control Worker speaks plaintext there only (security.md D6)", () => {
		for (const host of ["0.0.0.0", "192.168.1.5", "example.test"]) assert.throws(() => loadControlConfig({ ...env, AF_TEMPORAL_HOST: host }, argv), UsageError);
	});

	it("no secrets directory, a bad port and a bad database name are usage errors", () => {
		assert.throws(() => loadControlConfig({}, argv), UsageError);
		assert.throws(() => loadControlConfig({ ...env, AF_PG_PORT: "0" }, argv), UsageError);
		assert.throws(() => loadControlConfig({ ...env, AF_TEMPORAL_PORT: "x" }, argv), UsageError);
		assert.throws(() => loadControlConfig({ ...env, AF_PG_DATABASE: "a;b" }, argv), UsageError);
	});

	it("the factory root and the release folder are the two arguments the worker gets: both required, both absolute, nothing else", () => {
		assert.throws(() => loadControlConfig(env, []), UsageError);
		assert.throws(() => loadControlConfig(env, ["--factory-root", root]), UsageError);
		assert.throws(() => loadControlConfig(env, ["--release-dir", release]), UsageError);
		assert.throws(() => loadControlConfig(env, ["--factory-root", "relative/root", "--release-dir", release]), UsageError);
		assert.throws(() => loadControlConfig(env, ["--factory-root", root, "--release-dir", "relative/release"]), UsageError);
		assert.throws(() => loadControlConfig(env, [...argv, "--extra", "x"]), UsageError);
	});

	it("the factory root has one source: the variable AF_FACTORY_ROOT is refused, not read next to the argument", () => {
		assert.throws(() => loadControlConfig({ ...env, AF_FACTORY_ROOT: root }, argv), /--factory-root/);
	});
});

describe("the process refuses to start without the settings", () => {
	let admin: ReturnType<typeof connectBench>;
	before(async () => {
		const handle = await bench;
		await migrate({ url: handle.migratorUrl });
		admin = connectBench(handle.migratorUrl);
	});
	after(async () => { await admin?.end(); });

	it("with no act.* setting the real process lists every key, exits 2 by itself and never reaches Temporal", { timeout: PROCESS_MS }, async () => {
		const handle = await bench;
		assert.equal((await admin`SELECT count(*)::int AS n FROM settings WHERE key LIKE 'act.%'`)[0]?.n, 0, "the disposable database starts without the measured values");
		// The password reaches the process the way production gives it: a file `af_control` in a secrets directory (a scratch one holding
		// only that file), never the environment. The address of Temporal is one nothing listens on, so a start that got past the check
		// would fail differently and the exit status would not be 2.
		const url = new URL(handle.controlUrl);
		const secrets = await makeScratch("af-test-control-secrets-");
		try {
			await writeFile(join(secrets.path, "af_control"), decodeURIComponent(url.password));
			await assertRefused(handle.database, secrets.path, url.port);
		} finally { await disposeScratch(secrets); }
	});
});

const assertRefused = async (database: string, secretsDir: string, pgPort: string): Promise<void> => {
		const child = spawn(process.execPath, [mainPath, "--factory-root", join(secretsDir, "factory"), "--release-dir", join(secretsDir, "release")], {
			env: { ...process.env, AF_SECRETS_DIR: secretsDir, AF_PG_PORT: pgPort, AF_PG_DATABASE: database, AF_TEMPORAL_PORT: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		let stdout = "";
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.stdout.on("data", (chunk) => { stdout += chunk; });
		const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
		assert.deepEqual(exit, { code: 2, signal: null }, stderr);
		for (const key of allTimeoutKeys()) assert.ok(stderr.includes(key), `${key} is named`);
		assert.ok(stderr.includes("Control Worker does not start"), stderr);
		// The engineer's wiring is checked in the same pass: its two keys and the machine file are named next to the act.* keys.
		for (const key of ["chiefEngineer.model", "chiefEngineer.maxSeconds", "worker.json"]) assert.ok(stderr.includes(key), `${key} is named`);
		assert.ok(!stdout.includes("af-control ready"), "nothing was started");
};

describe("the parts run together", () => {
	let tmp: TestWorkflowEnvironment;
	let sql: ReturnType<typeof connectBench>;
	let controlClient: ReturnType<typeof postgres>;
	let control: Repo;
	let db: ReturnType<typeof drizzle>;
	let bundle: Awaited<ReturnType<typeof controlBundle>>;
	// The time-skipping server has no Schedule API (CreateSchedule is UNIMPLEMENTED there); the real one is in control-main-stack.test.ts.
	let client: Client;
	const adapter = new FakeEngineerAdapter();
	const [project, engineerAgent, worker] = Array.from({ length: 3 }, () => randomUUID());

	const options = (extra: Partial<StartControlOptions> = {}): StartControlOptions => ({
		repo: control, db, connection: tmp.nativeConnection, client, workflowBundle: bundle, owner: "control-test", relayIdleMs: 20, blockIdleMs: 20, log: () => undefined,
		engineer: { adapter, model: "fake-model", maxSeconds: 60, scratchDir: (id) => `scratch/${id}` },
		...extra,
	});
	const resources = (): Record<string, number> => {
		const counts: Record<string, number> = {};
		for (const name of process.getActiveResourcesInfo()) counts[name] = (counts[name] ?? 0) + 1;
		return counts;
	};

	before(async () => {
		const handle = await bench;
		sql = connectBench(handle.migratorUrl);
		controlClient = postgres(handle.controlUrl, { max: 4 });
		db = drizzle(controlClient);
		control = createRepo(db);
		tmp = await startTimeSkipping();
		client = new Proxy(tmp.client, { get: (target, property) => (property === "schedule" ? { create: async () => undefined } : Reflect.get(target, property, target)) }) as unknown as Client;
		bundle = await controlBundle();
		const settings = { ...stubSettings(), "stop.orderSeconds": 5, "registry.clauseMaxBytes": 100000, "chiefEngineer.agentId": engineerAgent };
		for (const [key, value] of Object.entries(settings)) await sql`INSERT INTO settings(key,value) VALUES (${key}, ${jsonb(value)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
		await sql`INSERT INTO projects(id,name) VALUES (${project!}, 'control main')`;
		await sql`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES (${engineerAgent!},'engineer','fake','claude','{}'::jsonb,true,1,'{}'::jsonb)`;
		await sql`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${worker!},'main-machine','online',${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
	});
	after(async () => {
		await controlClient?.end();
		await sql?.end();
		await tmp?.teardown();
	});

	it("a task's outbox row is relayed, a blocked task gets the engineer's answer, and a stop leaves nothing open", { timeout: PROCESS_MS }, async () => {
		const taskId = randomUUID();
		await sql`INSERT INTO tasks (id, depth, status, workflow_run_id) VALUES (${taskId}, 0, 'CREATED', NULL)`;
		const outboxId = randomUUID();
		await sql`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload) VALUES (${outboxId}, 'start_workflow', ${taskId}, 'pending', 0, NULL)`;
		const blocked = randomUUID();
		await sql`INSERT INTO tasks(id,project_id,title,status,origin_type,depth,workflow_id,block_kind,block_handler,block_reason,current_revision)
			VALUES (${blocked},${project!},'blocked task','BLOCKED','owner',0,${"task-" + blocked},'execution','chief_engineer','the reason of the block',1)`;
		adapter.say({ choice: "retry", reason: "the fault was a lost link" });

		// The process owns its database pool and closes it at the end (main.ts), so this run does too; the server connection of the test
		// environment is the test's and is warm before the count.
		await tmp.client.workflowService.getSystemInfo({});
		const baseline = resources();
		const ownClient = postgres((await bench).controlUrl, { max: 4 });
		const running = await startControl(options({ repo: createRepo(drizzle(ownClient)), db: drizzle(ownClient) }));
		const stopped = await Promise.race([running.done.then(() => "done"), new Promise((resolve) => setImmediate(() => resolve("running")))]);
		assert.equal(stopped, "running", "the parts keep running after the start");

		// The relay starts the workflow of the task in Temporal and marks its row sent (or done, once PostgreSQL shows the effect).
		await eventually(async () => assert.equal((await tmp.client.workflow.getHandle(taskWorkflowId(taskId)).describe()).taskQueue, "control"));
		await eventually(async () => assert.match((await sql`SELECT state FROM outbox_events WHERE id = ${outboxId}`)[0]?.state, /^(sent|done)$/));
		// The loop asks the engineer about the blocked task: the answer is written in one transaction (ledger row, decision, notice).
		await eventually(async () => {
			assert.equal((await sql`SELECT * FROM block_answers WHERE task_id = ${blocked}`).length, 1);
			assert.equal((await sql`SELECT * FROM task_decisions WHERE task_id = ${blocked}`).length, 1);
		});
		assert.equal(adapter.starts.length, 1, "one run of the engineer, however many rounds the loop made");

		await running.stop();
		await running.done;
		await ownClient.end();
		await new Promise((resolve) => setImmediate(resolve));
		const final = resources();
		for (const name of new Set([...Object.keys(baseline), ...Object.keys(final)])) {
			assert.ok((final[name] ?? 0) <= (baseline[name] ?? 0), `${name}: ${baseline[name] ?? 0} before the start, ${final[name] ?? 0} after the stop`);
		}
		// A stop is repeatable: the second call finds everything ended.
		await running.stop();
	});

	it("a right request of an agent is answered by the engineer through the process's own loop (production wiring), once, and a stop leaves nothing open", { timeout: PROCESS_MS }, async () => {
		const [task, requesterAgent, requesterRun, clause, request, version] = Array.from({ length: 6 }, () => randomUUID());
		await sql`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES (${requesterAgent!},'requester','fake','fake','{}'::jsonb,true,1,'{}'::jsonb)`;
		await sql`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id) VALUES (${task!},${project!},'RUNNING','owner',0,${"task-" + task})`;
		await sql`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id,attempt_number) VALUES (${requesterRun!},${task!},'implementer',${requesterAgent!},'builder','running',${randomUUID()},1)`;
		await sql`INSERT INTO registry_records(id,kind,status,scope_type,action,target,reuse,problem,decision) VALUES (${clause!},'rule','draft','global','read',null,'standing','reading project files','Reading a project file is allowed.')`;
		await sql`INSERT INTO regulation_versions(id,status,clauses,clauses_bytes) VALUES (${version!},'draft',${jsonb([clause])}::text::jsonb,100)`;
		await sql`UPDATE regulation_versions SET status = 'active' WHERE id = ${version!}`;
		await sql`INSERT INTO right_requests(id,task_id,run_id,participant,action,target,conditions,reason,tried,request_hash,handling_task_id)
			VALUES (${request!},${task!},${requesterRun!},'builder','read','docs/loop.md',null,'need it','nothing',${"hash-" + request},${task!})`;
		adapter.say({ answer: "grant", reason: "reading is covered", clause_id: clause });
		const starts = adapter.starts.length;
		const ownClient = postgres((await bench).controlUrl, { max: 4 });
		const running = await startControl(options({ repo: createRepo(drizzle(ownClient)), db: drizzle(ownClient), rightsIdleMs: 20 }));
		// The loop calls AskChiefEngineer: the engineer's answer and the grant are written, and the request is asked about no more.
		await eventually(async () => assert.deepEqual((await sql`SELECT step_kind, answer, clause_id FROM right_answers WHERE request_id = ${request!}`).map((row) => [row.step_kind, row.answer, row.clause_id]), [["chief_engineer", "grant", clause]]));
		assert.equal((await sql`SELECT * FROM right_grants WHERE request_id = ${request!}`).length, 1);
		assert.equal(adapter.starts.length - starts, 1, "one run of the engineer, however many rounds the loop made");
		await running.stop();
		await running.done;
		await ownClient.end();
	});

	it("a stop_run order reaches the production effect: closed by the worker's confirmation, bypassed through the runner's file when nobody answers on this machine, left open for another machine", { timeout: PROCESS_MS }, async () => {
		const root = await makeScratch("af-control-executions-");
		try {
			const taskId = randomUUID();
			await sql`INSERT INTO tasks (id, depth, status, workflow_run_id) VALUES (${taskId}, 0, 'RUNNING', ${randomUUID()})`;
			const [confirmedOrder, silentOrder, confirmedRun, silentRun] = Array.from({ length: 4 }, () => randomUUID());
			// The silent run belongs to this very machine (the host's `machineId`); the remote run belongs to another one.
			const [hostWorker, otherWorker, remoteOrder, remoteRun, remoteExecution] = Array.from({ length: 5 }, () => randomUUID());
			const hostMachine = `host-${hostWorker!.slice(0, 8)}`;
			await sql`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${hostWorker!}, ${hostMachine}, 'online', ${jsonb({})}::text::jsonb)`;
			await sql`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${otherWorker!}, ${`other-${otherWorker!.slice(0, 8)}`}, 'online', ${jsonb({})}::text::jsonb)`;
			await sql`INSERT INTO task_runs (id, task_id, attempt_number, role, worker_id, execution_id, status) VALUES (${randomUUID()}, ${taskId}, ${Math.floor(Math.random() * 1e9)}, 'implementer', ${hostWorker!}, ${silentRun!}, 'running')`;
			await sql`INSERT INTO task_runs (id, task_id, attempt_number, role, worker_id, execution_id, status) VALUES (${remoteRun!}, ${taskId}, ${Math.floor(Math.random() * 1e9)}, 'implementer', ${otherWorker!}, ${remoteExecution!}, 'running')`;
			await sql`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload, created_at) VALUES (${remoteOrder!}, 'stop_run', ${taskId}, 'pending', 0, ${jsonb({ run_id: remoteRun, execution_id: remoteExecution })}::text::jsonb, now() - interval '1 hour')`;
			// The worker's answer is the audit row `worker.stop_run` of the order; the silent order is older than stop.orderSeconds (5), so it is bypassed at once.
			await sql`INSERT INTO audit_log (id, action, target_type, target_id, outcome) VALUES (${randomUUID()}, 'worker.stop_run', 'outbox_event', ${confirmedOrder!}, 'ok')`;
			await sql`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload) VALUES (${confirmedOrder!}, 'stop_run', ${taskId}, 'pending', 0, ${jsonb({ run_id: "r1", execution_id: confirmedRun })}::text::jsonb)`;
			await sql`INSERT INTO outbox_events (id, kind, task_id, state, attempts, payload, created_at) VALUES (${silentOrder!}, 'stop_run', ${taskId}, 'pending', 0, ${jsonb({ run_id: "r2", execution_id: silentRun })}::text::jsonb, now() - interval '1 hour')`;
			// The machines here have no worker on Temporal: the order channel fails at once (the heartbeat way is what is left), and no
			// workflow is left waiting for an answer that cannot come.
			const noMachine = async (): Promise<never> => { throw new Error("no machine is listening"); };
			const running = await startControl(options({ executionsRoot: root.path, machineId: hostMachine, orders: { stopExecution: noMachine, cleanupWorkspace: noMachine, sweepExecutionFolders: noMachine } }));
			try {
				for (const order of [confirmedOrder!, silentOrder!]) await eventually(async () => assert.equal((await sql`SELECT state FROM outbox_events WHERE id = ${order}`)[0]?.state, "done"));
				await eventually(async () => assert.equal((await sql`SELECT state FROM outbox_events WHERE id = ${remoteOrder!}`)[0]?.state, "sent"));
			} finally { await running.stop(); }
			assert.notEqual((await new ExecutionFolder(root.path, remoteExecution!).readStopRequest()).kind, "ok", "another machine's run is never bypassed through this host's folder");
			assert.equal((await sql`SELECT 1 FROM audit_log WHERE action = 'worker.stop_run' AND target_id = ${remoteOrder!}`).length, 0, "and no confirmation is invented for it");
			const silent = await new ExecutionFolder(root.path, silentRun!).readStopRequest();
			assert.equal(silent.kind === "ok" ? silent.value.reason : silent.kind, "stop_run_bypass");
			assert.notEqual((await new ExecutionFolder(root.path, confirmedRun!).readStopRequest()).kind, "ok", "an answered order is never bypassed");
		} finally { await disposeScratch(root); }
	});

	it("a stop.orderSeconds that is unset stops the start: the critical reaction has no default wait", async () => {
		const { "stop.orderSeconds": _unset, ...without } = { ...stubSettings(), "stop.orderSeconds": 5 };
		await assert.rejects(
			startControl(options({ repo: { ...control, settings: readerOf(without) } as Repo, effects: undefined, connection: null as never, client: null as never })),
			(error: Error) => error instanceof ControlSettingsError && /stop\.orderSeconds/.test(error.message),
		);
	});

	it("a part that fails takes the others down and the process learns it: no half-alive Control Worker", { timeout: PROCESS_MS }, async () => {
		// A timer that throws is a crash of the relay and of the loop outside their own error handling (a round's errors are logged and retried).
		const running = await startControl(options({ timers: { every: () => () => undefined, sleep: async () => { throw new Error("the timer broke"); } } }));
		await assert.rejects(running.done, (error: Error) => /failed: the timer broke/.test(error.message));
		// `done` settles only when the Worker has ended as well: nothing of the three is left.
		await assert.rejects(running.stop(), /failed: the timer broke/);
	});

	it("an invalid relay setting stops the start before anything runs (no connection is touched)", async () => {
		const snapshot = { ...stubSettings(), "relay.maxAttempts": 0 };
		await assert.rejects(
			startControl(options({ repo: { ...control, settings: readerOf(snapshot) } as Repo, connection: null as never, client: null as never })),
			(error: Error) => error instanceof ControlSettingsError && error.message.startsWith("Outbox relay does not start"),
		);
	});

	it("an unset act.* setting stops the start with every key named", async () => {
		await assert.rejects(
			startControl(options({ repo: { ...control, settings: readerOf({}) } as Repo, connection: null as never, client: null as never })),
			(error: Error) => error instanceof ControlSettingsError && allTimeoutKeys().every((key) => error.message.includes(key)),
		);
	});

	it("a signal or the supervisor's stop message stops once, however often it comes", () => {
		const handlers = new Map<string, (message?: unknown) => void>();
		let stops = 0;
		installShutdown({ once: (event, listener) => { handlers.set(event, listener); }, on: (event, listener) => { handlers.set(event, listener); } }, () => { stops += 1; });
		handlers.get("message")?.("something else");
		assert.equal(stops, 0);
		handlers.get("message")?.(STOP_MESSAGE);
		handlers.get("SIGINT")?.();
		handlers.get("SIGTERM")?.();
		assert.equal(stops, 1);
	});
});