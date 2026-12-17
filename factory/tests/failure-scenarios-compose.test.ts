// Server-side failure scenarios that need real containers (testing.md, "Failure scenarios": F3, F4, F5 long cut, F14), package 61.
// The stack is the production compose stack (Postgres, the schema step, the Temporal server), brought up the way
// tests/machine-liveness-schedule.test.ts does it, with its own project name. The control activities are the real ones on the
// real database; the machine side is fake activities on queue `machine-m1`. Everything runs in real time: a restart is a
// `docker stop` / `docker start` of the real container, and every wait is a bounded poll of a real condition (a health
// check, a row, a workflow state), never a fixed sleep.
// Not covered here (worker side, outside factory/): killing the real process by PID, the runner stopping the agent at its
// time limit, results kept in the execution folder.
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { Client, Connection, type WorkflowHandle } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { loadApiConfig, startApi } from "../api/main.ts";
import { recordDecision } from "../api/decisions.ts";
import { ACTIVITIES, placeHasQueue, settingKey, type ActivityName, type TimeoutKind } from "../control/activity-catalog.ts";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { createOutboxRelay, type RelayRepo } from "../control/outbox-relay.ts";
import { CONTROL_QUEUE, createWorkflowClient, taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { claimPort, upOnFreePort, type PortHolder } from "../deploy/port-retry.ts";
import { realClock, runChecked, stackArgs, stackEnv, waitHealthy, findContainer } from "../deploy/lib.ts";
import { stateQuery } from "../workflows/task.ts";
import { stableId } from "../workflows/stable-id.ts";
import type { TaskState } from "../workflows/task-state.ts";
import { connectBench } from "./database-bench.ts";
import { ActivityError, MACHINE_ACTIVITY_NAMES } from "../contracts/machine-activities.ts";
import { createMachineFakes, type MachineFakes } from "./fakes/machine-activities.ts";
import { collected, reviewPass } from "./fakes/outcomes.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { Cleanups, newBenchStackInfo, type SharedStackInfo } from "./helpers.ts";
import { controlBundle } from "./temporal/task-stub.ts";
import { MACHINE_WORKER_ID, insertMachineWorker } from "./fakes/machine-worker.ts";

const NAMESPACE = "af-failure-scenarios-test";
// 1 day: the shortest retention the server accepts for a namespace (same as tests/machine-liveness-schedule.test.ts).
const RETENTION_SECONDS = 24 * 60 * 60;
// The stack start is about 60 s on this machine, four times that for a loaded one (same bound as the other compose tests).
const START_MS = 240_000;
// One restart of the Temporal server or of Postgres, and the workflow's way back: the server is healthy again after about
// 60 s, the rest is polling; same factor four.
const RESTART_MS = 240_000;
const TEST_MS = 600_000;
// Activity timeouts of the scenarios, in seconds (real time). Each is the measured duration of the step in this file's runs
// (F3 history, unloaded machine) times a stated factor, because a wait that spans an activity must cover the longest timeout
// that can end a lost completion (temporal.md, scenario C: the server keeps an activity whose completion it never recorded
// STARTED until its S, C or H expires, then the retry completes it).
// Local activity (inside a workflow task): the slowest measured is 0.7 s; 5 s is a factor of 7 and stays below the 10 s
// workflow-task bound the Control Worker enforces. Schedule-to-close is 3 attempts of it (retry.infra.maxAttempts below).
const LOCAL_SECONDS = 5;
// Machine activity (fake, not heartbeating): the slowest measured step is 0.5 s; 30 s is a factor of 60 for a loaded machine.
const MACHINE_SECONDS = 30;
// MonitorExecution is the one call the scenarios hold on purpose, without heartbeats: F3 holds it about 45 s (Temporal stop and
// start, delivery); 150 s is a factor of 3.3 of that. F5 sets its heartbeat shorter, and restores this value.
const MONITOR_SECONDS = 150;
const ATTEMPTS = 3;
/** Value of the setting `act.<name>.<kind>` for the scenarios; each kind of each activity of the catalog gets one. */
const timeoutSeconds = (name: ActivityName, kind: TimeoutKind): number => {
	const own = !placeHasQueue(ACTIVITIES[name].place) ? LOCAL_SECONDS : name === "MonitorExecution" ? MONITOR_SECONDS : MACHINE_SECONDS;
	return kind === "S" || kind === "H" ? own : own * ATTEMPTS;
};
// The longest S, C or H an activity in flight can carry (Q is a wait for a worker, not a call in flight).
const LONGEST_TIMEOUT_SECONDS = Math.max(...(Object.keys(ACTIVITIES) as ActivityName[]).flatMap((name) => ACTIVITIES[name].kinds.filter((kind) => kind !== "Q").map((kind) => timeoutSeconds(name, kind))));
// The retry that completes the lost call: the default initial back-off of 1 s plus the step (0.5 s measured), four times that.
const RETRY_MS = 6_000;
// A wait that spans an activity: its lost completion ends at the longest timeout, then the retry runs.
const ACTIVITY_WAIT_MS = LONGEST_TIMEOUT_SECONDS * 1000 + RETRY_MS;

const ids = (n: number): string => `62000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const owner = ids(1);
const project = ids(2);
const agent = ids(3);
// The reviewer is another agent of another provider: the database refuses a review by the implementer's own provider (D20).
const reviewerAgent = ids(4);
const MACHINE = MACHINE_WORKER_ID;
let counter = 100;
const nextId = (): string => ids(counter++);

type Handle = WorkflowHandle;

describe("failure scenarios on the real stack", { concurrency: false }, () => {
	const cleanups = new Cleanups();
	let info: SharedStackInfo;
	let serverAddress = "";
	let temporalContainer = "";
	let postgresContainer = "";
	let connection: Connection;
	let nativeConnection: NativeConnection;
	let client: Client;
	let migratorClient: ReturnType<typeof connectBench>;
	let controlClient: ReturnType<typeof connectBench>;
	let apiClient: ReturnType<typeof connectBench>;
	let migratorRepo: Repo;
	let controlRepo: Repo;
	let apiRepo: Repo;
	let bearer = "";

	// Polls `check` until it returns without throwing; rethrows the last error at the deadline (conditions, not fixed waits).
	const eventually = async <T>(check: () => Promise<T>, timeoutMs = 60_000): Promise<T> => {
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

	const urlFor = async (role: string): Promise<string> => {
		const password = (await readFile(join(info.secretsDir, role), "utf8")).trim();
		return `postgres://${encodeURIComponent(role)}:${encodeURIComponent(password)}@127.0.0.1:${info.port}/agent_factory`;
	};

	// Reads go through `eventually`: a postgres.js connection that the restart cut fails its first query and reconnects on the next.
	const dbStatus = (taskId: string): Promise<string> => eventually(async () => (await migratorClient<{ status: string }[]>`SELECT status FROM tasks WHERE id = ${taskId}`)[0]!.status);
	const eventRows = (taskId: string) =>
		eventually(() => migratorClient<{ seq: string; event_type: string; dedupe_key: string | null }[]>`SELECT seq::text AS seq, event_type, dedupe_key FROM task_events WHERE task_id = ${taskId} ORDER BY seq`);
	const eventTypes = async (taskId: string): Promise<string[]> => (await eventRows(taskId)).map((e) => e.event_type);
	const countOf = (types: readonly string[], type: string): number => types.filter((t) => t === type).length;
	const decisionRows = (taskId: string) =>
		eventually(() => migratorClient<{ id: string; kind: string; delivery_state: string; refusal_reason: string | null; idempotency_key: string }[]>`SELECT id, kind, delivery_state, refusal_reason, idempotency_key FROM task_decisions WHERE task_id = ${taskId} ORDER BY recorded_at, id`);
	const outboxCount = (decisionId: string): Promise<number> =>
		eventually(async () => Number((await migratorClient<{ n: string }[]>`SELECT count(*)::text AS n FROM outbox_events WHERE decision_id = ${decisionId}`)[0]!.n));

	const newTask = async (): Promise<string> => {
		const id = nextId();
		await migratorRepo.tasks.create({ id, projectId: project, title: `failure-${id}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
		return id;
	};

	const gate = (): { promise: Promise<void>; open: () => void } => {
		let open!: () => void;
		const promise = new Promise<void>((resolve) => { open = resolve; });
		return { promise, open };
	};

	/** What a test controls about one task: the fake machine side, gates, and what each machine call saw. */
	interface Harness {
		taskId: string;
		handle: Handle | null;
		fakes: MachineFakes;
		gates: Map<string, { promise: Promise<void>; open: () => void }>;
		seen: { name: string; db: string }[];
		aborts: Set<AbortController>;
	}

	// Every task crosses PLANNING first: the planner's run (run 1) is scripted first, so the scripts a scenario adds after it
	// belong to the implementer's run and the review run. A gate or a cut holds the implementer's run, never the planner's.
	const harness = async (): Promise<Harness> => {
		const taskId = await newTask();
		const fakes = createMachineFakes(MACHINE);
		scriptPlannerRun(fakes);
		return { taskId, handle: null, fakes, gates: new Map(), seen: [], aborts: new Set() };
	};
	const isPlannerRun =(h: Harness, input: unknown): boolean => (input as { executionId?: string } | undefined)?.executionId === stableId("run", h.taskId, "plan", 1);

	// Workflows the test started: stopped after each scenario so that none is left for the next scenario's workers (same task
	// queues, different fakes) to pick up.
	const startedHandles: Handle[] = [];
	afterEach(async () => {
		for (const handle of startedHandles.splice(0)) await handle.terminate("test ended").catch(() => undefined);
	});

	/** One call of a machine activity as the local worker would run it. A gate holds it; the abort of its signal releases it. */
	const machineActivities = (h: Harness): Record<string, (input: never) => Promise<unknown>> => {
		const activities: Record<string, (input: never) => Promise<unknown>> = {};
		for (const name of MACHINE_ACTIVITY_NAMES) {
			activities[name] = async (input: never) => {
				const context = Context.current();
				const abort = new AbortController();
				h.aborts.add(abort);
				const relay = (): void => abort.abort(context.cancellationSignal.reason);
				context.cancellationSignal.addEventListener("abort", relay, { once: true });
				try {
					h.seen.push({ name, db: await dbStatus(h.taskId) });
					const hold = isPlannerRun(h, input) ? undefined : h.gates.get(name);
					if (hold !== undefined) {
						await new Promise<void>((resolve, reject) => {
							void hold.promise.then(resolve);
							abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
						});
					}
					const result = await h.fakes[name].run(input, { signal: abort.signal });
					return result;
				} catch (error) {
					if (error instanceof ActivityError) throw ApplicationFailure.create({ type: error.kind, nonRetryable: !error.retryable, message: error.message });
					throw error;
				} finally {
					context.cancellationSignal.removeEventListener("abort", relay);
					h.aborts.delete(abort);
				}
			};
		}
		return activities;
	};

	const controlActivities = (h: Harness): ControlActivities => {
		const real = createControlActivities(controlRepo, drizzle(controlClient));
		const SelectAgent = (async () => {
			h.seen.push({ name: "SelectAgent", db: await dbStatus(h.taskId) });
			return { chosen: { agentId: agent, workerId: MACHINE } };
		}) as unknown as ControlActivities["SelectAgent"];
		const RequestReview = (async () => ({ kind: "reviewer", agentId: reviewerAgent, provider: "reviewer-provider", existingReviewId: null })) as unknown as ControlActivities["RequestReview"];
		return { ...real, SelectAgent, RequestReview };
	};

	/** The control worker (queue `control`, local activities only) and the machine worker (queue `machine-m1`) run `body`; they stop when it ends. */
	const withWorkers = async <T>(h: Harness, body: () => Promise<T>): Promise<T> => {
		const control = await Worker.create({
			connection: nativeConnection, namespace: NAMESPACE, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(), activities: controlActivities(h),
			enableNonLocalActivities: false, maxCachedWorkflows: 0,
		});
		const machine = await Worker.create({ connection: nativeConnection, namespace: NAMESPACE, taskQueue: h.fakes.PrepareWorkspace.queue!, activities: machineActivities(h) });
		try {
			return await control.runUntil(machine.runUntil(body()));
		} finally {
			for (const gateEntry of h.gates.values()) gateEntry.open();
			for (const abort of h.aborts) abort.abort(new Error("test ended"));
		}
	};

	const startLifecycle = async (h: Harness): Promise<Handle> => {
		h.handle = await client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(h.taskId), args: [{ taskId: h.taskId }] });
		startedHandles.push(h.handle);
		return h.handle;
	};

	/** Polls the `state` query until `done` holds; a query that fails (the server is not there yet) is a poll that has not succeeded. */
	const until = async (handle: Handle, label: string, done: (state: TaskState) => boolean, timeoutMs = ACTIVITY_WAIT_MS): Promise<TaskState> => {
		const deadline = realClock.now() + timeoutMs;
		let last: TaskState | undefined;
		let failure: unknown;
		while (realClock.now() < deadline) {
			try {
				last = await handle.query(stateQuery);
				if (done(last)) return last;
			} catch (error) {
				failure = error;
			}
			await realClock.sleep(200);
		}
		return assert.fail(`${label}: not reached, the last state was ${last?.status}${failure === undefined ? "" : `, the last query error was ${String(failure)}`}`);
	};

	/** Waits for the `nth` call (1 by default) of a machine activity; the planner's run is the first call of each, so the implementer's is the 2nd. */
	const seenCall = (h: Harness, name: string, nth = 1): Promise<void> =>
		eventually(async () => { assert.ok(h.seen.filter((call) => call.name === name).length >= nth, `${name} has not been called ${nth} times yet`); }, ACTIVITY_WAIT_MS);

	/**
	 * A wait for a machine call ran out: the failure names what the workflow was doing, so that the cause of a stall shows in the
	 * failure itself (what each machine call saw, the `state` query, the history as "eventId:eventType" with seconds since the start;
	 * type 8 is a workflow-task timeout, 25 a local activity, 10-12 a remote activity) and not only "has not been called".
	 */
	const explainStall = async (h: Harness, handle: Handle, error: unknown): Promise<never> => {
		const events = await handle.fetchHistory().then((history) => history.events ?? []).catch(() => []);
		const start = Number(events[0]?.eventTime?.seconds ?? 0);
		const history = events.map((e) => `${e.eventId}:${e.eventType}@${Number(e.eventTime?.seconds ?? 0) - start}s`).join(" ");
		const state = await handle.query(stateQuery).then((s) => JSON.stringify(s), (queryError) => String(queryError));
		throw new Error(`${String(error)}; calls seen ${JSON.stringify(h.seen)}; state ${state}; history ${history}`, { cause: error });
	};

	const monitorExits = (h: Harness): void => {
		// One answer for the implementer's run, one for the review run that follows it (the planner's run is scripted by the harness); the first run is collected as a report, the review run as a pass.
		const exited = { outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } } as const;
		h.fakes.MonitorExecution.script(exited, exited);
		h.fakes.CollectResults.script({ outcome: { kind: "succeed", output: collected() } }, { outcome: { kind: "succeed", output: reviewPass() } });
	};

	const relay = () => createOutboxRelay({ repo: controlRepo as unknown as RelayRepo, workflows: createWorkflowClient(client), owner: "failure-relay" });

	/** Presses the outbox until the decision is applied: the delivery to Temporal is retried by the relay, as it is in production. */
	const delivered = (decisionId: string) =>
		eventually(async () => {
			await relay().pressOnce();
			const row = (await migratorClient<{ delivery_state: string }[]>`SELECT delivery_state FROM task_decisions WHERE id = ${decisionId}`)[0];
			assert.equal(row?.delivery_state, "applied", `decision ${decisionId} is not applied yet`);
		}, RESTART_MS + ACTIVITY_WAIT_MS); // the delivery waits for the server's way back, then RecordDecisionOutcome is an activity

	const record = async (taskId: string, kind: "approve" | "add_feedback", key: string) => {
		const result = await recordDecision(apiRepo, {
			taskId, kind, channel: "api", body: kind === "approve" ? { revision_number: 1, comment: "" } : { text: "note" }, idempotencyKey: key, actorId: owner,
		});
		if (result.status !== 202) return assert.fail(`decision ${key} was not recorded: ${JSON.stringify(result.body)}`);
		return result;
	};

	// Only these two verbs run docker here, each as a literal array: neither can create an object (tests/owned-creation-guard.test.ts).
	const dockerStart = (container: string): Promise<string> => runChecked("docker", ["start", container]);
	const dockerStop = (container: string): Promise<string> => runChecked("docker", ["stop", container]);
	const restartPostgresAndTemporal = async (): Promise<void> => {
		await dockerStart(postgresContainer);
		await waitHealthy(postgresContainer, RESTART_MS);
		await dockerStart(temporalContainer);
		await waitHealthy(temporalContainer, RESTART_MS);
	};

	before(async () => {
		info = await newBenchStackInfo(cleanups);
		const temporal: PortHolder = { port: await claimPort(), runId: info.runId };
		try {
			await upOnFreePort([info, temporal], () => cleanups.track(runChecked("docker", stackArgs(info, "up", "-d", "temporal"), { env: { ...stackEnv(info), AF_TEMPORAL_PORT: String(temporal.port) } })));
		} catch (error) {
			throw new Error(`the Temporal stack did not start: ${(error as Error).message}`);
		}
		const address = `127.0.0.1:${temporal.port}`;
		serverAddress = address;
		const server = (await runChecked("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${info.project}`, "--filter", "label=com.docker.compose.service=temporal"])).split(/\s+/).filter(Boolean);
		assert.equal(server.length, 1, "one temporal container expected");
		temporalContainer = server[0] as string;
		postgresContainer = await findContainer(info.project);
		await waitHealthy(temporalContainer, START_MS);
		await waitHealthy(postgresContainer, START_MS);
		connection = await Connection.connect({ address });
		cleanups.add(() => connection.close());
		await eventually(async () => {
			await connection.workflowService.registerNamespace({ namespace: NAMESPACE, workflowExecutionRetentionPeriod: { seconds: RETENTION_SECONDS as never } });
		});
		await eventually(async () => {
			await connection.workflowService.describeNamespace({ namespace: NAMESPACE });
		});
		client = new Client({ connection, namespace: NAMESPACE });
		nativeConnection = await NativeConnection.connect({ address });
		cleanups.add(() => nativeConnection.close());

		await migrate({ url: await urlFor("af_migrator") });
		migratorClient = connectBench(await urlFor("af_migrator"));
		await insertMachineWorker(migratorClient);
		migratorRepo = createRepo(drizzle(migratorClient));
		controlClient = connectBench(await urlFor("af_control"));
		controlRepo = createRepo(drizzle(controlClient));
		apiClient = connectBench(await urlFor("af_api"));
		apiRepo = createRepo(drizzle(apiClient));
		await migratorClient`INSERT INTO owners (id, name) VALUES (${owner}, 'active owner')`;
		await migratorClient`INSERT INTO agents (id, provider, enabled) VALUES (${agent}, 'implementer-provider', true), (${reviewerAgent}, 'reviewer-provider', true)`;
		await migratorRepo.projects.create({ id: project, name: "failure scenarios", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
		for (const name of Object.keys(ACTIVITIES) as ActivityName[]) {
			for (const kind of ACTIVITIES[name].kinds) await migratorRepo.settings.set(settingKey(name, kind), timeoutSeconds(name, kind), null);
		}
		await migratorRepo.settings.set("attempt.max", 3, null);
		await migratorRepo.settings.set("retry.infra.maxAttempts", 3, null);
		await migratorRepo.settings.set("rework.maxRounds", 2, null);
		// 0: no repair runs of a mandatory check; the scenarios here never need one (the lifecycle bound is required, 0 is valid).
		await migratorRepo.settings.set("autoFix.max", 0, null);
		// A delivery that fails because the server is away is retried by the relay; a short back-off keeps the polls of the tests short.
		await migratorRepo.settings.set("relay.retrySeconds", 1, null);
		await migratorRepo.settings.set("relay.retryMaxSeconds", 2, null);
		await migratorRepo.settings.set("relay.maxAttempts", 200, null);
		// The token of the HTTP path (F4): created with the migrator while the database is up.
		const prefix = randomBytes(6).toString("hex");
		const secret = randomBytes(24).toString("base64url");
		await migratorRepo.tokens.create({ id: randomUUID(), name: "owner", role: "owner", prefix, tokenHash: createHash("sha256").update(secret).digest("hex"), ownerId: owner });
		bearer = `Bearer afk_${prefix}_${secret}`;
	}, { timeout: START_MS * 2 });

	after(async () => {
		await Promise.allSettled([controlClient?.end(), migratorClient?.end(), apiClient?.end()]);
		await cleanups.runAll();
	});

	it("F3 Temporal restarts while a task runs: the outbox decision is applied once, the workflow continues from persistence", { timeout: TEST_MS }, async () => {
		const h = await harness();
		monitorExits(h);
		// Holds the task in RUNNING (the agent is "working") across the restart.
		const working = gate();
		h.gates.set("MonitorExecution", working);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await seenCall(h, "MonitorExecution", 2).catch((error) => explainStall(h, handle, error));
			assert.equal(await dbStatus(h.taskId), "RUNNING");
			assert.equal(h.fakes.StartAgentExecution.executed(), 2, "the planner's run and the implementer's run");

			// One decision is in the outbox, not delivered; the server goes away and comes back.
			const first = await record(h.taskId, "add_feedback", "f3-key-feedback-1");
			assert.equal(first.replayed, false);
			await dockerStop(temporalContainer);
			await dockerStart(temporalContainer);
			await waitHealthy(temporalContainer, RESTART_MS);

			await delivered(first.body.id);
			const types = await eventTypes(h.taskId);
			assert.equal(countOf(types, "decision_add_feedback"), 1, types.join(","));
			assert.equal((await decisionRows(h.taskId)).filter((row) => row.delivery_state === "applied").length, 1);
			assert.equal(await outboxCount(first.body.id), 1);
			assert.equal(h.fakes.StartAgentExecution.executed(), 2, "no external effect was repeated");
			assert.equal(await dbStatus(h.taskId), "RUNNING");
			assert.equal((await until(handle, "running", (s) => s.status === "RUNNING")).status, "RUNNING");

			// A second press finds nothing left to deliver and applies nothing again.
			await relay().pressOnce();
			assert.equal(countOf(await eventTypes(h.taskId), "decision_add_feedback"), 1);

			// The workflow itself survived the restart: it goes on when the agent is done.
			working.open();
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			// The planner's run, the implementer's run and the review run that follows it; the continuation started no second implementer.
			assert.equal(h.fakes.StartAgentExecution.executed(), 3,"the continuation started no second agent");
		});
	});

	it("F4 PostgreSQL restarts: the API answers unavailable and confirms nothing; the same key then applies once", { timeout: TEST_MS }, async () => {
		const h = await harness();
		monitorExits(h);
		const api = await startApi(await loadApiConfig({ AF_SECRETS_DIR: info.secretsDir, AF_PG_PORT: String(info.port), AF_API_PORT: "0" }));
		const approve = (key: string): Promise<Response> =>
			fetch(`http://127.0.0.1:${api.port}/tasks/${h.taskId}/approve`, {
				method: "POST", headers: { authorization: bearer, "idempotency-key": key, "content-type": "application/json" },
				body: JSON.stringify({ revision_number: 1, comment: "" }), signal: AbortSignal.timeout(120_000),
			});
		try {
			await withWorkers(h, async () => {
				const handle = await startLifecycle(h);
				await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");

				await dockerStop(postgresContainer);
				const key = "f4-key-accept-1";
				const down = await approve(key);
				const downBody = await down.text();
				assert.equal(down.status, 503, `the API answered ${down.status} ${downBody} while the database was down`);
				assert.equal((JSON.parse(downBody) as { code: string }).code, "unavailable");

				await restartPostgresAndTemporal();
				// Nothing was confirmed during the outage: no decision exists for the key.
				assert.equal((await decisionRows(h.taskId)).filter((row) => row.idempotency_key === key).length, 0, "no decision row for a request that was answered unavailable");
				assert.equal(await dbStatus(h.taskId), "AWAITING_APPROVAL");

				const retry = await eventually(async () => {
					const response = await approve(key);
					if (response.status !== 202) assert.fail(`the resend answered ${response.status} ${await response.text()}`);
					return response;
				}, RESTART_MS);
				const decision = (await retry.json()) as { id: string };
				const rows = (await decisionRows(h.taskId)).filter((row) => row.idempotency_key === key);
				assert.equal(rows.length, 1, "one decision row after the resend");
				assert.equal(rows[0]!.id, decision.id);

				await delivered(decision.id);
				await eventually(async () => assert.equal(await dbStatus(h.taskId), "ACCEPTED"), ACTIVITY_WAIT_MS);
				const types = await eventTypes(h.taskId);
				assert.equal(countOf(types, "decision_approve"), 1, types.join(","));

				// Sending the same key again is a replay of the confirmed decision, not a second one.
				const again = await approve(key);
				assert.equal(again.status, 202);
				assert.equal(again.headers.get("idempotent-replay"), "true");
				assert.equal((await decisionRows(h.taskId)).filter((row) => row.idempotency_key === key).length, 1);
			});
		} finally {
			await api.stop();
		}
	});

	it("F5 a long cut: every attempt of the call in flight times out by heartbeat, the retries run out, the task is BLOCKED execution", { timeout: TEST_MS }, async () => {
		// The real server, not the time-skipping bench: the Java test server never times out attempt 2 after attempt 1 (see the
		// comment in failure-scenarios-bench.test.ts), so the default retry.infra.maxAttempts (3) is checked only here.
		// Heartbeat timeout of MonitorExecution: 5 s instead of the file's MONITOR_SECONDS (150 s). Source: the attempts are real time (3 attempts,
		// back-offs 1 s and 2 s of the default retry policy, about 20 s in all); 5 s is far below start-to-close (MONITOR_SECONDS, 150 s), so a
		// timeout that ends an attempt can only be the heartbeat one. Restored below: F3 holds MonitorExecution without heartbeats.
		const HEARTBEAT_SECONDS = 5;
		const MAX_ATTEMPTS = 3;
		await migratorRepo.settings.set("act.MonitorExecution.H", HEARTBEAT_SECONDS, null);
		try {
			const h = await harness();
			const started: { attempt: number; at: number }[] = [];
			const hang = gate();
			// The machine process is cut: the call starts, never heartbeats and never answers; every retry starts and hangs the same way.
			const cut = (): Record<string, (input: never) => Promise<unknown>> => ({
				...machineActivities(h),
				MonitorExecution: async (input: never) => {
					// The planner's run (run 1) is not part of the cut: it ends before the implementer starts.
					if (isPlannerRun(h, input)) return machineActivities(h).MonitorExecution!(input);
					started.push({ attempt: Context.current().info.attempt, at: realClock.now() });
					h.seen.push({ name: "MonitorExecution", db: await dbStatus(h.taskId) });
					await hang.promise;
					return { state: "running", logOffset: 0 };
				},
			});
			// The machine worker is its own process: it owns its connection to the server and closes it when it is cut.
			const machineConnection = await NativeConnection.connect({ address: serverAddress });
			try {
				const control = await Worker.create({
					connection: nativeConnection, namespace: NAMESPACE, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(), activities: controlActivities(h),
					enableNonLocalActivities: false, maxCachedWorkflows: 0,
				});
				const machine = await Worker.create({ connection: machineConnection, namespace: NAMESPACE, taskQueue: h.fakes.PrepareWorkspace.queue!, activities: cut() });
				await control.runUntil(machine.runUntil((async () => {
					try {
						const handle = await startLifecycle(h);
						const state = await until(handle, "blocked", (s) => s.status === "BLOCKED", TEST_MS - 60_000);
						assert.equal(state.blockKind, "execution", JSON.stringify({ block: state.blockKind }));

						// Every attempt ran on the machine and ended by the heartbeat timeout: it was started again after at least the heartbeat
						// timeout, and long before start-to-close (MONITOR_SECONDS, 150 s) could have ended it.
						assert.equal(started.length, MAX_ATTEMPTS, JSON.stringify(started));
						assert.deepEqual(started.map((s) => s.attempt), [1, 2, 3]);
						for (let i = 1; i < started.length; i += 1) {
							const gapMs = started[i]!.at - started[i - 1]!.at;
							assert.ok(gapMs >= HEARTBEAT_SECONDS * 1000 && gapMs < MONITOR_SECONDS * 1000, `attempt ${i + 1} started ${gapMs} ms after the previous one`);
						}
						const events = (await handle.fetchHistory()).events ?? [];
						const timedOut = events.find((e) => e.activityTaskTimedOutEventAttributes !== null && e.activityTaskTimedOutEventAttributes !== undefined);
						const failure = timedOut?.activityTaskTimedOutEventAttributes?.failure?.timeoutFailureInfo;
						// Enum numbers of temporal.api.enums.v1 (@temporalio/proto is not a direct dependency): TimeoutType 4 = HEARTBEAT,
						// RetryState 4 = MAXIMUM_ATTEMPTS_REACHED.
						assert.equal(failure?.timeoutType, 4, "the last attempt ended by the heartbeat timeout");
						assert.equal(timedOut?.activityTaskTimedOutEventAttributes?.retryState, 4, "the retries ran out");

						// The database row agrees with the workflow, and nothing new started or was collected while cut.
						const row = (await migratorClient<{ status: string; block_kind: string | null }[]>`SELECT status, block_kind FROM tasks WHERE id = ${h.taskId}`)[0]!;
						assert.deepEqual({ status: row.status, kind: row.block_kind }, { status: "BLOCKED", kind: "execution" });
						assert.equal(h.fakes.StartAgentExecution.executed(), 2, "no new start while cut (the planner's run and the implementer's)");
						assert.equal(h.fakes.CollectResults.executed(), 1, "only the planner's run was collected");
						assert.equal(h.fakes.UploadResults.executed(), 0);
					} finally {
						hang.open();
						for (const abort of h.aborts) abort.abort(new Error("test ended"));
					}
				})()));
			} finally {
				await machineConnection.close();
			}
		} finally {
			await migratorRepo.settings.set("act.MonitorExecution.H", MONITOR_SECONDS, null);
		}
	});

	it("F14 the whole server is off while a task awaits acceptance: the task survives, nothing starts, ACCEPT applies once", { timeout: TEST_MS }, async () => {
		const h = await harness();
		monitorExits(h);
		const record0 = async () => ({ state: await h.handle!.query(stateQuery), status: await dbStatus(h.taskId), events: await eventRows(h.taskId) });
		const before0 = await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			return record0();
		});
		assert.equal(before0.status, "AWAITING_APPROVAL");

		// The whole server stack is off: the workers (stopped above), Temporal and Postgres.
		await dockerStop(temporalContainer);
		await dockerStop(postgresContainer);
		await restartPostgresAndTemporal();
		const callsBefore = h.seen.length;

		await withWorkers(h, async () => {
			await until(h.handle!, "awaiting approval after the restart", (s) => s.status === "AWAITING_APPROVAL");
			const after0 = await eventually(record0);
			assert.deepEqual(after0.state, before0.state, "the task state is the same after the restart");
			assert.equal(after0.status, before0.status);
			assert.deepEqual(after0.events, before0.events, "the same events, the same order");
			assert.equal(h.seen.length, callsBefore, "the local worker idles and starts nothing");

			const accept = await eventually(() => record(h.taskId, "approve", "f14-key-accept-1"));
			await delivered(accept.body.id);
			await until(h.handle!, "accepted", (s) => s.status === "ACCEPTED");
			assert.equal(await dbStatus(h.taskId), "ACCEPTED");
			const types = await eventTypes(h.taskId);
			assert.equal(countOf(types, "decision_approve"), 1, types.join(","));
			assert.equal((await decisionRows(h.taskId)).filter((row) => row.kind === "approve" && row.delivery_state === "applied").length, 1);
		});
	});
});
