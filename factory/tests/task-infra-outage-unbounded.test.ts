// A database outage of any length never kills a task workflow (temporal.md "Waiting out an infrastructure outage"): the history of a run
// that waits for the database must stay far from the server's limit (51,200 events end the execution), however long the outage lasts.
// The test server does not enforce the limit, so the settings bound `history.maxEvents` stands in for it at a small number: a run whose
// history passes it counts as "pressed" (the server's suggestion to continue as new does the same at 4,096 events in production).
// Outages are virtual time: the fake clock of the time-skipping server passes the workflow's timers without wall-clock waiting.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { WorkflowNotFoundError, type WorkflowHandle, type WorkflowHandleWithFirstExecutionRunId } from "@temporalio/client";
import { allTimeoutKeys, settingKey } from "../control/activity-catalog.ts";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { CHIEF_ENGINEER_AGENT_KEY } from "../control/activities/run-outcomes.ts";
import { CONTROL_QUEUE, taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { STRETCH_MAX_DOUBLINGS } from "../workflows/rollover.ts";
import { HISTORY_MAX_EVENTS_KEY, stateQuery } from "../workflows/task.ts";
import { BACKOFF_CAP_FACTOR } from "../workflows/task-lifecycle.ts";
import type { HandledOutcome, TaskState, UpdateKind } from "../workflows/task-state.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { MACHINE_ACTIVITY_NAMES } from "../contracts/machine-activities.ts";
import { createMachineFakes } from "./fakes/machine-activities.ts";
import { randomUUID } from "node:crypto";
import type { CollectOutcomeValue } from "../contracts/machine-activities.ts";
import { planned } from "./fakes/outcomes.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { eventsWithoutWastedTasks } from "./temporal/history-events.ts";
import { TEST_WORKFLOW_TASK_TIMEOUT_SECONDS, seedTestTimeouts } from "./temporal/timeouts.ts";
import { settleWithin } from "./temporal/settle.ts";
import { controlBundle, sendUpdate } from "./temporal/task-stub.ts";
import { MACHINE_WORKER_ID, insertMachineWorker } from "./fakes/machine-worker.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let migratorClient: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof connectBench>;
let migratorRepo: Repo;
let controlRepo: Repo;
let env: TestWorkflowEnvironment;

const ids = (n: number): string => `2c000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const owner = ids(1);
const project = ids(2);
const agent = ids(3);
const reviewer = ids(4);
const MACHINE = MACHINE_WORKER_ID;
let counter = 100;
const nextId = (): string => ids(counter++);

/** One pace of every infrastructure wait: the C of PersistTaskEvent set in `before` (one second, the floor of infraPaceOf). */
const PACE_MS = 1_000;
/** The server's hard limit of one run (events); a run that reaches it is terminated (Temporal service limits). */
const SERVER_MAX_EVENTS = 51_200;
/** The stand-in for the limit: the history length at which a run counts as pressed (task.ts continues as new, an infrastructure wait stretches). */
const MAX_EVENTS = 300;
/** A virtual outage: at the capped pace it costs OUTAGE_MS / (16 paces) rounds, far more than MAX_EVENTS allows at 6 events a round. */
const OUTAGE_MS = 3_000_000;
/** One poll of the fake clock: coarse, so a long outage is a few hundred queries. */
const STEP_MS = 30_000;
/**
 * History events of one failed round at the capped pace: the first test below measures it (6 on the SDK in use) and asserts it lies in this
 * range; the other tests use the range ends, so each runs alone: the least for "the outage was lived through", the most for the bound.
 */
const EVENTS_PER_ROUND_MIN = 5;
const EVENTS_PER_ROUND_MAX = 9;

/** What the fake database does: `RecordDecisionOutcome`, `PersistTaskEvent` and `NotifyUser` fail while their own clock reports the state down. */
interface Outage {
	/** RecordDecisionOutcome fails this many more calls, or (when `decisionMs` is set) from its first call for that many virtual ms. */
	failuresLeft: number; failed: number; decisionMs?: number; decisionUntil?: number;
	/** PersistTaskEvent: armed by the implementer's selection, then down for `persistMs` virtual ms. */
	armed: boolean; persistMs?: number; persistUntil?: number; persistFailed: number; persistFailures?: number;
	/** NotifyUser: from its first call, down for `notifyMs` virtual ms. */
	notifyMs?: number; notifyUntil?: number; notifyFailed: number; notified: number;
}
const freshOutage = (patch: Partial<Outage> = {}): Outage => ({ failuresLeft: 0, failed: 0, armed: false, persistFailed: 0, notifyFailed: 0, notified: 0, ...patch });
const outage_failure = (): never => { throw ApplicationFailure.nonRetryable("database outage (test)", "InfraOutage"); };

const controlActivities = (outage: Outage) => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	const SelectAgent: ControlActivities["SelectAgent"] = async (input) => {
		// The planner selects under a negative attempt; the implementer's selection is followed by the `agent_assigned` commit.
		if (outage.armed && input.attempt >= 0) {
			outage.armed = false;
			// Down for `persistMs` virtual ms, or (without it) until `persistFailures` calls failed.
			outage.persistUntil = outage.persistMs === undefined ? Number.POSITIVE_INFINITY : (await env.currentTimeMs()) + outage.persistMs;
		}
		return { chosen: { agentId: agent, workerId: MACHINE } } as Awaited<ReturnType<ControlActivities["SelectAgent"]>>;
	};
	const persistDown = async (): Promise<boolean> => {
		if (outage.persistUntil === undefined) return false;
		if (outage.persistFailures !== undefined && outage.persistFailed >= outage.persistFailures) { outage.persistUntil = undefined; return false; }
		if (Number.isFinite(outage.persistUntil) && (await env.currentTimeMs()) >= outage.persistUntil) { outage.persistUntil = undefined; return false; }
		return true;
	};
	const PersistTaskEvent: ControlActivities["PersistTaskEvent"] = async (input) => {
		if (await persistDown()) { outage.persistFailed += 1; return outage_failure(); }
		return real.PersistTaskEvent(input);
	};
	const RecordDecisionOutcome: ControlActivities["RecordDecisionOutcome"] = async (input) => {
		if (outage.decisionMs !== undefined) {
			outage.decisionUntil ??= (await env.currentTimeMs()) + outage.decisionMs;
			if ((await env.currentTimeMs()) < outage.decisionUntil) { outage.failed += 1; return outage_failure(); }
		} else if (outage.failuresLeft > 0) {
			outage.failuresLeft -= 1;
			outage.failed += 1;
			return outage_failure();
		}
		return real.RecordDecisionOutcome(input);
	};
	const NotifyUser: ControlActivities["NotifyUser"] = async (input) => {
		// The first call is the subject: the one notice of a block that entered as `owner`.
		if (outage.notifyMs !== undefined) {
			outage.notifyUntil ??= (await env.currentTimeMs()) + outage.notifyMs;
			if ((await env.currentTimeMs()) < outage.notifyUntil) { outage.notifyFailed += 1; return outage_failure(); }
			outage.notified += 1;
		}
		return real.NotifyUser(input);
	};
	// The subject of the notice outage is a block that entered as `owner`. Since the owner's decision of 1 Dec a `scope` block is the chief engineer's first,
	// so the block is made one that needs the owner (a cost, the owner's own credential: the workflow's fact `needsOwner`).
	const ChooseBlockHandler: ControlActivities["ChooseBlockHandler"] = async (input) =>
		real.ChooseBlockHandler(outage.notifyMs === undefined ? input : { ...input, cause: { ...input.cause, needsOwner: true } });
	return { ...real, SelectAgent, PersistTaskEvent, RecordDecisionOutcome, NotifyUser, ChooseBlockHandler };
};

/** Awaits `work` while the fake clock moves; the longest history seen on the way (events of the live run) comes back with the result. */
const settled = async <T>(handle: WorkflowHandle, work: Promise<T>, stepMs = STEP_MS): Promise<{ result: { ok: true; value: T } | { ok: false; error: unknown }; peak: number }> => {
	let peak = 0;
	// The longest outage in this file is OUTAGE_MS of virtual time; twice that bounds the wait, as untilState's 2_000 rounds of STEP_MS do.
	const result = await settleWithin(env, work, {
		budgetMs: 2 * OUTAGE_MS, stepMs, label: "the update",
		onRound: async () => { peak = Math.max(peak, (await handle.describe()).historyLength); },
	});
	return { result, peak };
};

/** Polls until `done(state)`; fails at once when the execution ended (the defect under test); returns the longest history seen. */
const untilState = async (handle: WorkflowHandle, label: string, done: (state: TaskState) => boolean, stepMs = STEP_MS): Promise<{ state: TaskState; peak: number; runs: Set<string> }> => {
	let peak = 0;
	const runs = new Set<string>();
	let last = null as TaskState | null;
	for (let round = 0; round < 2_000; round += 1) {
		const described = await handle.describe();
		assert.equal(described.status.name, "RUNNING", `${label}: the workflow execution ended as ${described.status.name} (the last state was ${last?.status})`);
		peak = Math.max(peak, described.historyLength);
		runs.add(described.runId);
		last = await handle.query(stateQuery);
		if (done(last)) return { state: last, peak, runs };
		await env.sleep(stepMs);
	}
	return assert.fail(`${label}: not reached, the last state was ${last?.status}`);
};

const setMaxEvents = async (value: number | null): Promise<void> => {
	if (value === null) await migratorClient`DELETE FROM settings WHERE key = ${HISTORY_MAX_EVENTS_KEY}`;
	else await migratorRepo.settings.set(HISTORY_MAX_EVENTS_KEY, value, null);
};

const record = async (taskId: string, kind: UpdateKind): Promise<string> => {
	const decisionId = nextId();
	const outboxId = nextId();
	await migratorRepo.decisions.record({
		decision: { id: decisionId, taskId, kind, actorId: owner, channel: "client", idempotencyKey: `key-${decisionId}`, requestHash: "h", deliveryState: "recorded", outboxId, revisionNumber: null, payload: {} },
		outbox: { id: outboxId, kind: "deliver_decision", taskId, decisionId, payload: { decision_id: decisionId }, state: "pending", attempts: 0 },
	});
	return decisionId;
};
const newTask = async (title: string): Promise<string> => {
	const taskId = nextId();
	await migratorRepo.tasks.create({ id: taskId, projectId: project, title: `${title}-${taskId}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
	return taskId;
};
const taskRow = async (taskId: string) => (await migratorClient<{ status: string }[]>`SELECT status FROM tasks WHERE id = ${taskId}`)[0]!;
const blockRow = async (taskId: string) => (await migratorClient<{ status: string; block_kind: string | null }[]>`SELECT status, block_kind FROM tasks WHERE id = ${taskId}`)[0]!;

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migratorClient = connectBench(bench.migratorUrl);
	await insertMachineWorker(migratorClient);
	migratorRepo = createRepo(drizzle(migratorClient));
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
	await migratorClient`INSERT INTO owners (id, name) VALUES (${owner}, 'active owner')`;
	await migratorClient`INSERT INTO agents (id, provider, adapter_type, capabilities, enabled) VALUES (${agent}, 'provA', 'cli', ${JSON.stringify({ roles: ["implementer"] })}::text::jsonb, true)`;
	await migratorClient`INSERT INTO agents (id, provider, capabilities, enabled) VALUES (${reviewer}, 'provB', ${JSON.stringify({ roles: ["reviewer"] })}::text::jsonb, true)`;
	await migratorClient`INSERT INTO workers (id, name, platform, status, capabilities) VALUES (${nextId()}, 'engineer-machine', 'linux', 'online', ${JSON.stringify({ adapters: ["cli"] })}::jsonb)`;
	await migratorRepo.projects.create({ id: project, name: "infra-outage-unbounded-test", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	await seedTestTimeouts(migratorRepo.settings);
	// The pace of every infrastructure wait is the C of PersistTaskEvent: one second.
	await migratorRepo.settings.set(settingKey("PersistTaskEvent", "S"), 1, null);
	await migratorRepo.settings.set(settingKey("PersistTaskEvent", "C"), 1, null);
	await migratorRepo.settings.set(CHIEF_ENGINEER_AGENT_KEY, agent, null);
	await migratorRepo.settings.set("attempt.max", 3, null);
	await migratorRepo.settings.set("rework.maxRounds", 2, null);
	await migratorRepo.settings.set("autoFix.max", 0, null);
	await migratorRepo.settings.set("retry.infra.maxAttempts", 0, null);
	env = await startTimeSkipping();
});

after(async () => {
	await env?.teardown();
	await controlClient?.end();
	await migratorClient?.end();
	await bench?.dispose();
});

/** A decisions-only TaskWorkflow of a fresh task, served by a Control Worker whose fake database follows `outage`. */
const withDecisionTask = async (outage: Outage, body: (taskId: string, handle: WorkflowHandleWithFirstExecutionRunId) => Promise<void>): Promise<void> => {
	const taskId = await newTask("unbounded-decision");
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: controlActivities(outage), enableNonLocalActivities: false, maxCachedWorkflows: 0,
	});
	await control.runUntil((async () => {
		const handle = await env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(taskId), args: [{ taskId, decisionsOnly: true }], workflowTaskTimeout: `${TEST_WORKFLOW_TASK_TIMEOUT_SECONDS} seconds` });
		await body(taskId, handle);
		await handle.terminate("test done").catch((error: unknown) => { if (!(error instanceof WorkflowNotFoundError)) throw error; });
	})());
};

/** A full TaskWorkflow (lifecycle driver) served by a Control Worker and a machine worker of the fakes. */
const withLifecycleTask = async (outage: Outage, body: (taskId: string, handle: WorkflowHandleWithFirstExecutionRunId) => Promise<void>, plan: CollectOutcomeValue = planned()): Promise<void> => {
	const taskId = await newTask("unbounded-lifecycle");
	const fakes = createMachineFakes(MACHINE);
	scriptPlannerRun(fakes, plan);
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: controlActivities(outage), enableNonLocalActivities: false, maxCachedWorkflows: 0,
	});
	const activities: Record<string, (input: unknown) => Promise<unknown>> = {};
	for (const name of MACHINE_ACTIVITY_NAMES) activities[name] = async (input) => { Context.current(); return fakes[name].run(input, { signal: new AbortController().signal }); };
	const machine = await Worker.create({ connection: env.nativeConnection, taskQueue: fakes.PrepareWorkspace.queue!, activities });
	await control.runUntil(machine.runUntil((async () => {
		const handle = await env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(taskId), args: [{ taskId }], workflowTaskTimeout: `${TEST_WORKFLOW_TASK_TIMEOUT_SECONDS} seconds` });
		await body(taskId, handle);
		await handle.terminate("test done").catch((error: unknown) => { if (!(error instanceof WorkflowNotFoundError)) throw error; });
	})()));
};

/** The events one decision run ends with after `failures` failed outcome writes (no history bound set: nothing continues as new). */
const eventsAfterFailures = async (failures: number): Promise<number> => {
	let events = 0;
	await withDecisionTask(freshOutage({ failuresLeft: failures }), async (taskId, handle) => {
		const decisionId = await record(taskId, "pause");
		const { result } = await settled(handle, sendUpdate(handle as never, "pause", decisionId), 5_000);
		assert.ok(result.ok, "the Update completes once the writes answer");
		// Workflow tasks the server retried after a timeout (a loaded machine) are the load of the moment, not a cost of a round: not counted.
		events = eventsWithoutWastedTasks((await handle.fetchHistory()).events ?? []);
	});
	return events;
};

describe("the cost of waiting for the database, measured", () => {
	test("a failed round at the capped pace costs about 6 history events; the old cap survives about 38 hours of outage", async () => {
		await setMaxEvents(null);
		// The ramp (1, 2, 4, 8 paces) is the same in both runs: the difference is the capped rounds alone.
		const ramp = Math.log2(BACKOFF_CAP_FACTOR);
		const short = await eventsAfterFailures(ramp);
		const long = await eventsAfterFailures(ramp + 20);
		const eventsPerRound = (long - short) / 20;
		assert.ok(Number.isInteger(eventsPerRound) && eventsPerRound >= EVENTS_PER_ROUND_MIN && eventsPerRound <= EVENTS_PER_ROUND_MAX, `events per failed round: ${eventsPerRound} (${short} after ${ramp} failures, ${long} after ${ramp + 20})`);
		// What a fixed cap of BACKOFF_CAP_FACTOR paces survives before the server ends the run: the budget in rounds times the capped wait.
		const survivedMs = Math.floor((SERVER_MAX_EVENTS - short) / eventsPerRound) * BACKOFF_CAP_FACTOR * PACE_MS;
		console.log(`events per capped round: ${eventsPerRound}; baseline ${short}; the capped backoff alone survives ${(survivedMs / 3_600_000).toFixed(1)} h of outage at a 1 s pace`);
		assert.ok(survivedMs < 7 * 24 * 3_600_000, "the capped backoff alone is a bound of days, not unbounded: the stretch below is what removes it");
	});
});

describe("an outage longer than the history budget keeps the run bounded (unparked waits cannot continue as new)", () => {
	// The bound a run may reach: the settings bound, the doublings of the stretch (each a round of about `eventsPerRound`), and a little slack.
	const allowed = (): number => MAX_EVENTS + (STRETCH_MAX_DOUBLINGS + 2) * (EVENTS_PER_ROUND_MAX + 1) + 20;

	test("a decision whose outcome write is down for the whole outage: the history stays bounded, the workflow lives and the Update applies after recovery", async () => {
		await setMaxEvents(MAX_EVENTS);
		const outage = freshOutage({ decisionMs: OUTAGE_MS });
		await withDecisionTask(outage, async (taskId, handle) => {
			const decisionId = await record(taskId, "pause");
			const { result, peak } = await settled(handle, sendUpdate(handle as never, "pause", decisionId));
			assert.ok(result.ok, `the Update must not fail for an outage of the outcome write: ${result.ok ? "" : String((result.error as Error).message)}`);
			assert.deepEqual((result as { value: HandledOutcome }).value, { outcome: "applied", refusal: null, status: "PAUSED" });
			const capped = Math.ceil(OUTAGE_MS / (BACKOFF_CAP_FACTOR * PACE_MS));
			assert.ok(outage.failed >= MAX_EVENTS / EVENTS_PER_ROUND_MAX, `the outage was lived through: ${outage.failed} failed calls (a fixed capped pace would ask ${capped} times)`);
			assert.ok(peak <= allowed(), `the run reached ${peak} events during an outage of ${OUTAGE_MS / 1000} s, expected at most ${allowed()}`);
			assert.equal((await taskRow(taskId)).status, "PAUSED");
		});
	});

	test("the notice of an owner block (NotifyUser) down for the whole outage: the history stays bounded and the notice is written after recovery", async () => {
		await setMaxEvents(MAX_EVENTS);
		const outage = freshOutage({ notifyMs: OUTAGE_MS });
		// A proposal covering no criterion is a `scope` block, which enters as `owner` and so gets a notice (block-handler.ts).
		const plan = planned([{ id: randomUUID(), title: "part", requirements: "do the part", covers: [] }]);
		await withLifecycleTask(outage, async (taskId, handle) => {
			const { peak, state } = await untilState(handle, "scope block after the notice outage", (s) => s.status === "BLOCKED" && s.blockKind === "scope" && outage.notified > 0);
			assert.ok(outage.notifyFailed >= MAX_EVENTS / EVENTS_PER_ROUND_MAX, `the outage of the notice was lived through: ${outage.notifyFailed} failed calls`);
			assert.ok(peak <= allowed(), `the run reached ${peak} events during an outage of ${OUTAGE_MS / 1000} s of the notice, expected at most ${allowed()}`);
			assert.equal(state.status, "BLOCKED");
			assert.deepEqual(await blockRow(taskId), { status: "BLOCKED", block_kind: "scope" });
		}, plan);
	});

	test("the parked wait (the block commit itself down) continues as new at the bound: each run stays bounded, the task still ends BLOCKED execution", async () => {
		await setMaxEvents(MAX_EVENTS);
		const outage = freshOutage({ armed: true, persistMs: OUTAGE_MS });
		await withLifecycleTask(outage, async (taskId, handle) => {
			const { peak, runs } = await untilState(handle, "execution block after the database outage", (s) => s.status === "BLOCKED" && s.blockKind === "execution");
			assert.ok(outage.persistFailed >= MAX_EVENTS / EVENTS_PER_ROUND_MAX, `the outage was lived through: ${outage.persistFailed} failed calls`);
			assert.ok(runs.size > 1, `the run continued as new at the bound (${runs.size} runs seen)`);
			assert.ok(peak <= allowed() + 130, `a run reached ${peak} events, expected at most ${allowed() + 130}`);
			assert.deepEqual(await blockRow(taskId), { status: "BLOCKED", block_kind: "execution" });
		});
	});
});
