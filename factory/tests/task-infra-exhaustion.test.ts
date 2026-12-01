// A control activity whose retries ran out (temporal.md "Retry classes and limits", class `infra`) never fails the workflow: the task
// ends in BLOCKED `execution` once the database answers again, and the workflow stays reachable for decisions. The outage is a fake
// PersistTaskEvent that fails a set number of calls; C is cut to one attempt, so "longer than C" costs no wall-clock time.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowHandle } from "@temporalio/client";
import { allTimeoutKeys, settingKey } from "../control/activity-catalog.ts";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { CONTROL_QUEUE, taskWorkflowId } from "../control/workflow-client.ts";
import { CHIEF_ENGINEER_AGENT_KEY } from "../control/activities/run-outcomes.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { stateQuery } from "../workflows/task.ts";
import { BACKOFF_CAP_FACTOR } from "../workflows/task-lifecycle.ts";
import type { TaskState } from "../workflows/task-state.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { MACHINE_ACTIVITY_NAMES } from "../contracts/machine-activities.ts";
import { collected, reviewPass } from "./fakes/outcomes.ts";
import { createMachineFakes } from "./fakes/machine-activities.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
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

const ids = (n: number): string => `2a000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const owner = ids(1);
const project = ids(2);
const agent = ids(3);
const reviewer = ids(4);
const MACHINE = MACHINE_WORKER_ID;
let counter = 100;
const nextId = (): string => ids(counter++);

/** The database as the lifecycle sees it: PersistTaskEvent fails `recoverAfter` times from the moment the implementer is assigned, then answers. */
interface Outage { armed: boolean; down: boolean; failed: number; recoverAfter: number; /** the outage ends this many virtual ms after it began, instead of after `recoverAfter` calls */ downMs?: number; until?: number }

/** One pace of the lifecycle: the C of PersistTaskEvent set in `before` (one second, the floor of infraPaceOf). */
const PACE_MS = 1_000;
const OUTAGE_MS = 300_000;
/** The events the task writes outside the failed rounds of the outage (start, the planner, the assignment, the block, the query polls): measured at 130, rounded up. */
const EVENTS_AROUND = 200;

const blockRow = async (taskId: string) => (await migratorClient<{ status: string; block_kind: string | null; block_handler: string | null }[]>`SELECT status, block_kind, block_handler FROM tasks WHERE id = ${taskId}`)[0]!;
const eventTypes = async (taskId: string): Promise<string[]> =>
	(await migratorClient<{ event_type: string }[]>`SELECT event_type FROM task_events WHERE task_id = ${taskId} ORDER BY seq`).map((e) => e.event_type.replace(/^lifecycle_/, ""));

const controlActivities = (outage: Outage) => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	const SelectAgent: ControlActivities["SelectAgent"] = async (input) => {
		// The planner selects under a negative attempt; the implementer's selection is followed by the `agent_assigned` commit.
		if (outage.armed && input.attempt >= 0) {
			outage.down = true;
			outage.armed = false;
			if (outage.downMs !== undefined) outage.until = (await env.currentTimeMs()) + outage.downMs;
		}
		return { chosen: { agentId: agent, workerId: MACHINE } } as Awaited<ReturnType<ControlActivities["SelectAgent"]>>;
	};
	const PersistTaskEvent: ControlActivities["PersistTaskEvent"] = async (input) => {
		if (outage.down && outage.until !== undefined && (await env.currentTimeMs()) >= outage.until) outage.down = false;
		if (outage.down) {
			outage.failed += 1;
			if (outage.failed >= outage.recoverAfter) outage.down = false;
			// Non-retryable: the call ends after one attempt, which is what an exhausted schedule-to-close looks like to the workflow
			// (a failure out of the local activity), without waiting through the real-time backoff of local retries.
			throw ApplicationFailure.nonRetryable("database outage (test)", "InfraOutage");
		}
		return real.PersistTaskEvent(input);
	};
	return { ...real, SelectAgent, PersistTaskEvent };
};

/** Polls the `state` query; unlike a plain wait it fails at once when the workflow execution has ended, which is the defect under test. */
const untilAlive = async (handle: WorkflowHandle, label: string, done: (state: TaskState) => boolean, stepMs = PACE_MS + 100, withinMs = 2 * OUTAGE_MS): Promise<TaskState> => {
	let last = null as TaskState | null;
	for (let waited = 0; waited <= withinMs; waited += stepMs) {
		const status = (await handle.describe()).status.name;
		assert.equal(status, "RUNNING", `${label}: the workflow execution ended as ${status} (the last state was ${last?.status})`);
		last = await handle.query(stateQuery);
		if (done(last)) return last;
		// The fake clock passes the workflow's timer; no wall-clock wait. Every query is a full replay of the history (`maxCachedWorkflows: 0`,
		// ~140 ms measured at ~300 events, against ~1 ms for a describe), so the step is the longest the workflow itself sleeps between two
		// looks at the database: a shorter one only repeats replays that cannot see a change. The bound is virtual time, not a round count.
		await env.sleep(stepMs);
	}
	assert.fail(`${label}: not reached, the last state was ${last?.status}`);
};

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
	await migratorRepo.projects.create({ id: project, name: "infra-exhaustion-test", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	for (const key of allTimeoutKeys()) await migratorRepo.settings.set(key, 7, null);
	// Schedule-to-close of PersistTaskEvent cut to one second: the first failed attempt exhausts it (the next backoff, 1 s by default, would pass C).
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

describe("a control activity out of retries ends in BLOCKED execution, never in a failed workflow", () => {
	test("a database outage longer than C while the implementer is assigned: the workflow stays running and blocks `execution` once the database answers", async () => {
		const taskId = nextId();
		await migratorRepo.tasks.create({ id: taskId, projectId: project, title: `infra-${taskId}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
		const fakes = createMachineFakes(MACHINE);
		scriptPlannerRun(fakes);
		const outage: Outage = { armed: true, down: false, failed: 0, recoverAfter: 3 };
		const control = await Worker.create({
			connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
			activities: controlActivities(outage), enableNonLocalActivities: false, maxCachedWorkflows: 0,
		});
		const activities: Record<string, (input: unknown) => Promise<unknown>> = {};
		for (const name of MACHINE_ACTIVITY_NAMES) activities[name] = async (input) => { Context.current(); return fakes[name].run(input, { signal: new AbortController().signal }); };
		const machine = await Worker.create({ connection: env.nativeConnection, taskQueue: fakes.PrepareWorkspace.queue!, activities });
		await control.runUntil(machine.runUntil((async () => {
			const handle = await env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(taskId), args: [{ taskId }] });
			const state = await untilAlive(handle, "execution block", (s) => s.status === "BLOCKED" && s.blockKind === "execution");
			assert.ok(outage.failed >= outage.recoverAfter, `the outage was lived through: ${outage.failed} failed calls`);
			assert.equal(state.blockHandler, "chief_engineer");
			assert.deepEqual(await blockRow(taskId), { status: "BLOCKED", block_kind: "execution", block_handler: "chief_engineer" });
			const types = await eventTypes(taskId);
			assert.ok(types.includes("machine_failure"), `the block event was written: ${types.join(",")}`);
			assert.ok(!types.includes("agent_assigned"), "the assignment whose commit failed is not recorded");
			assert.equal((await handle.describe()).status.name, "RUNNING");

			// The workflow still takes decisions: the engineer's retry leaves the block and the task runs to the review.
			fakes.MonitorExecution.script({ outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } });
			fakes.MonitorExecution.script({ outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } });
			fakes.CollectResults.script({ outcome: { kind: "succeed", output: collected() } });
			fakes.CollectResults.script({ outcome: { kind: "succeed", output: reviewPass() } });
			const decide = async (kind: "resolve_block" | "cancel", revision: number, payload: Record<string, unknown>): Promise<string> => {
				const decisionId = nextId();
				const outboxId = nextId();
				await migratorRepo.decisions.record({
					decision: { id: decisionId, taskId, kind, actorId: owner, channel: "client", idempotencyKey: `key-${decisionId}`, requestHash: "h", deliveryState: "recorded", outboxId, revisionNumber: revision, payload },
					outbox: { id: outboxId, kind: "deliver_decision", taskId, decisionId, payload: { decision_id: decisionId }, state: "pending", attempts: 0 },
				});
				return decisionId;
			};
			const applied = await sendUpdate(handle as never, "resolve_block", await decide("resolve_block", state.revision, { block_kind: "execution", choice: "retry" }));
			assert.deepEqual({ outcome: applied.outcome, status: applied.status }, { outcome: "applied", status: "ASSIGNED" });
			const review = await untilAlive(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");

			// The owner's close reaches the workflow as well: the outage did not leave the task un-closable (no dead workflow, so no
			// failed outbox row of this task that would hold back a later delivery, temporal.md "Delivery order").
			const closed = await sendUpdate(handle as never, "cancel", await decide("cancel", review.revision, {}));
			assert.deepEqual({ outcome: closed.outcome, status: closed.status }, { outcome: "applied", status: "CANCELLED" });
			// The close ends the workflow; the longest timer of this file is the outage (OUTAGE_MS), so a result that does not come within it
			// of virtual time is a failure, not a hang.
			const ended = await settleWithin(env, handle.result(), { budgetMs: OUTAGE_MS, stepMs: PACE_MS, label: "the workflow after the owner's close" });
			assert.ok(ended.ok, `the workflow ended after the close: ${ended.ok ? "" : String((ended.error as Error).message)}`);
		})()));
	});
});

describe("waiting out an outage is bounded in history growth (temporal.md \"Retry classes and limits\", the backoff)", () => {
	// The outage lasts a fixed virtual time, so the count of asked-again rounds measures the wait schedule, not the number of failures chosen by the test.
	test("an outage of five virtual minutes costs a few rounds, not one per pace: the history stays far from the server's event limit", async () => {
		const taskId = nextId();
		await migratorRepo.tasks.create({ id: taskId, projectId: project, title: `infra-long-${taskId}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
		const fakes = createMachineFakes(MACHINE);
		scriptPlannerRun(fakes);
		const outage: Outage = { armed: true, down: false, failed: 0, recoverAfter: Number.POSITIVE_INFINITY, downMs: OUTAGE_MS };
		const control = await Worker.create({
			connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
			activities: controlActivities(outage), enableNonLocalActivities: false, maxCachedWorkflows: 0,
		});
		const activities: Record<string, (input: unknown) => Promise<unknown>> = {};
		for (const name of MACHINE_ACTIVITY_NAMES) activities[name] = async (input) => { Context.current(); return fakes[name].run(input, { signal: new AbortController().signal }); };
		const machine = await Worker.create({ connection: env.nativeConnection, taskQueue: fakes.PrepareWorkspace.queue!, activities });
		await control.runUntil(machine.runUntil((async () => {
			const handle = await env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(taskId), args: [{ taskId }] });
			await untilAlive(handle, "execution block", (s) => s.status === "BLOCKED" && s.blockKind === "execution", BACKOFF_CAP_FACTOR * PACE_MS);
			const events = (await handle.fetchHistory()).events?.length ?? 0;
			// Rounds: the ramp (one pace, then doubling) plus the capped pace for the rest of the outage, plus the round that meets the recovery
			// and the one in flight when the outage began. A fixed pace would ask OUTAGE_MS / pace times.
			const rounds = Math.log2(BACKOFF_CAP_FACTOR) + Math.ceil(OUTAGE_MS / (BACKOFF_CAP_FACTOR * PACE_MS)) + 2;
			// The outage must have been lived through (a test that never meets it would pass for any schedule): the ramp alone is log2(cap) rounds.
			assert.ok(outage.failed >= Math.log2(BACKOFF_CAP_FACTOR), `the outage was lived through: ${outage.failed} failed calls`);
			assert.ok(outage.failed <= rounds, `the outage of ${OUTAGE_MS / 1000} s was asked again ${outage.failed} times, expected at most ${rounds}`);
			// 6 history events per failed round measured (task-lifecycle.ts BACKOFF_CAP_FACTOR), allowance 8, plus what the task writes around the outage.
			assert.ok(events <= rounds * 8 + EVENTS_AROUND, `the history holds ${events} events for ${outage.failed} failed rounds (limit ${rounds * 8 + EVENTS_AROUND})`);
			await handle.terminate("test done");
		})()));
	});
});
