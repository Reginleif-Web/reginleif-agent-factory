// TaskWorkflow lifecycle (temporal.md "TaskWorkflow", package 55): a task goes from CREATED to its end through the activities
// in the documented order, on the real Postgres bench (the tasks row follows the workflow through PersistTaskEvent; only the DB
// triggers write transitions) and on time-skipping Temporal with fake machine activities on queue `machine-m1`.
// Waits are bounded polls of the `state` query (no wall-clock sleeps); gates are test-owned promises.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowHandle } from "@temporalio/client";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { CONTROL_QUEUE, taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { stableId } from "../workflows/stable-id.ts";
import { stateQuery, wakeSignal } from "../workflows/task.ts";
import type { TaskState, UpdateKind } from "../workflows/task-state.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { ActivityError, MACHINE_ACTIVITY_NAMES, type ActivityErrorKind } from "../contracts/machine-activities.ts";
import { toActivityError } from "../worker/activities/wrap.ts";
import { GitGateRefused } from "../worker/git-gate.ts";
import { createMachineFakes, type MachineFakes } from "./fakes/machine-activities.ts";
import { collected, reviewPass } from "./fakes/outcomes.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { TEST_WORKFLOW_TASK_TIMEOUT_SECONDS, seedTestTimeouts } from "./temporal/timeouts.ts";
import { controlBundle, sendUpdate } from "./temporal/task-stub.ts";
import { MACHINE_WORKER_ID, insertMachineWorker } from "./fakes/machine-worker.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let migratorClient: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof connectBench>;
let migratorRepo: Repo;
let controlRepo: Repo;
let env: TestWorkflowEnvironment;

const ids = (n: number): string => `28000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const owner = ids(1);
const project = ids(2);
const agent = ids(3);
const reviewer = ids(4);
const MACHINE = MACHINE_WORKER_ID;let counter = 100;
const nextId = (): string => ids(counter++);

type Handle = WorkflowHandle;
type Row = { status: string; resume_to: string | null; pause_requested: boolean; stopping: boolean; assigned_agent_id: string | null; priority: number | null };

const dbRow = async (taskId: string): Promise<Row> => (await migratorClient<Row[]>`SELECT status, resume_to, pause_requested, stopping, assigned_agent_id, priority FROM tasks WHERE id = ${taskId}`)[0]!;

const newTask = async (): Promise<string> => {
	const id = nextId();
	await migratorRepo.tasks.create({ id, projectId: project, title: `lifecycle-${id}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
	return id;
};

const seedDecision = async (taskId: string, kind: UpdateKind, extra: { revisionNumber?: number | null; payload?: unknown } = {}): Promise<string> => {
	const decisionId = nextId();
	const outboxId = nextId();
	await migratorRepo.decisions.record({
		decision: { id: decisionId, taskId, kind, actorId: owner, channel: "client", idempotencyKey: `key-${decisionId}`, requestHash: "h", deliveryState: "recorded", outboxId, revisionNumber: extra.revisionNumber ?? null, payload: extra.payload ?? {} },
		outbox: { id: outboxId, kind: "deliver_decision", taskId, decisionId, payload: { decision_id: decisionId }, state: "pending", attempts: 0 },
	});
	return decisionId;
};

/** What a test controls about one run: the agent the router finds, gates on machine activities, and what each call saw. */
interface Harness {
	taskId: string;
	handle: Handle | null;
	fakes: MachineFakes;
	agentAvailable: boolean;
	gates: Map<string, { promise: Promise<void>; open: () => void }>;
	seen: { name: string; db: string; wf: string | null; executionId: string | undefined }[];
	aborts: Set<AbortController>;
}

const gate = (): { promise: Promise<void>; open: () => void } => {
	let open!: () => void;
	const promise = new Promise<void>((resolve) => { open = resolve; });
	return { promise, open };
};

/** Every task crosses PLANNING first, so the planner run (no proposals) is scripted ahead of the test's own implementation-path scripts. */
/**
 * The runs of a task are numbered in the order they start (`TaskState.runSeq`): the planner's run is the first, the implementer's the
 * second, the review of its result the third (every task crosses PLANNING first).
 */
const plannerRun = (taskId: string): string => stableId("run", taskId, "plan", 1);
const implementerRun = (taskId: string): string => stableId("run", taskId, "implement", 2);
const reviewerRun = (taskId: string): string => stableId("run", taskId, "review", 3);

const harness = async (): Promise<Harness> => {
	const fakes = createMachineFakes(MACHINE);
	scriptPlannerRun(fakes);
	return { taskId: await newTask(), handle: null, fakes, agentAvailable: true, gates: new Map(), seen: [], aborts: new Set() };
};

const observe = async (h: Harness, name: string, executionId: string | undefined): Promise<void> => {
	const db = (await dbRow(h.taskId)).status;
	const wf = h.handle === null ? null : (await h.handle.query(stateQuery)).status;
	h.seen.push({ name, db, wf, executionId });
};

const machineActivities = (h: Harness): Record<string, (input: unknown) => Promise<unknown>> => {
	const activities: Record<string, (input: unknown) => Promise<unknown>> = {};
	for (const name of MACHINE_ACTIVITY_NAMES) {
		activities[name] = async (input) => {
			const context = Context.current();
			const abort = new AbortController();
			h.aborts.add(abort);
			const relay = (): void => abort.abort(context.cancellationSignal.reason);
			context.cancellationSignal.addEventListener("abort", relay, { once: true });
			try {
				// A gate is set for the activity (`MonitorExecution`) or for one run (`MonitorExecution:<executionId>`); the run's gate wins, so
				// a retried call of the same run meets the same gate. The activity-wide gate is for the implementation path: the planner's run, which
					// every task crosses first, passes it (a test holds the planner with a gate of its own run).
				const executionId = (input as { executionId?: string }).executionId;
				const hold = h.gates.get(`${name}:${executionId}`) ?? (executionId === plannerRun(h.taskId) ? undefined : h.gates.get(name));
				await observe(h, name, executionId);
				if (hold !== undefined) {
					await new Promise<void>((resolve, reject) => {
						void hold.promise.then(resolve);
						abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
					});
				}
				return await h.fakes[name].run(input, { signal: abort.signal });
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

const controlActivities = (h: Harness) => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	const SelectAgent: ControlActivities["SelectAgent"] = async (input) => {
		h.seen.push({ name: "SelectAgent", db: (await dbRow(h.taskId)).status, wf: null, executionId: undefined });
		// The planner's selection has its own key space (a negative attempt, `TaskState.planSelectionSeq`); `agentAvailable` governs the
		// implementation path of these tests, the planner's wait for an agent is tested in task-planning.test.ts.
		if (!h.agentAvailable && input.attempt >= 0) throw ApplicationFailure.nonRetryable("no agent allowed by profile", "NoEligibleAgent");
		return { chosen: { agentId: agent, workerId: MACHINE } } as Awaited<ReturnType<ControlActivities["SelectAgent"]>>;
	};
	const RequestReview = (async () => ({ kind: "reviewer", agentId: reviewer, provider: "reviewer-provider", existingReviewId: null })) as unknown as ControlActivities["RequestReview"];
	return { ...real, SelectAgent, RequestReview };
};

/** Runs `body` while a control worker and the machine worker of `machine-m1` poll; both stop in every case, hung calls are released. */
const withWorkers = async <T>(h: Harness, body: () => Promise<T>): Promise<T> => {
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: controlActivities(h), enableNonLocalActivities: false,
		// No workflow cache and so no sticky queue: a worker that is gone leaves no sticky queue behind, and the time-skipping server
		// (whose timers do not run while the test only queries) would never route a query to the next worker.
		maxCachedWorkflows: 0,
	});
	const machine = await Worker.create({ connection: env.nativeConnection, taskQueue: h.fakes.PrepareWorkspace.queue!, activities: machineActivities(h) });
	try {
		return await control.runUntil(machine.runUntil(body()));
	} finally {
		for (const abort of h.aborts) abort.abort(new Error("test ended"));
	}
};

const startLifecycle = async (h: Harness): Promise<Handle> => {
	h.handle = await env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(h.taskId), args: [{ taskId: h.taskId }], workflowTaskTimeout: `${TEST_WORKFLOW_TASK_TIMEOUT_SECONDS} seconds` });
	return h.handle;
};

const reopen = (h: Harness): Handle => (h.handle = env.client.workflow.getHandle(taskWorkflowId(h.taskId)));

/** Polls the `state` query until `done` holds; a bounded count of yields, no clock. */
const until = async (handle: Handle, label: string, done: (state: TaskState) => boolean): Promise<TaskState> => {
	let last: TaskState | null = null;
	for (let round = 0; round < 4000; round += 1) {
		last = await handle.query(stateQuery);
		if (done(last)) return last;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.fail(`${label}: not reached, the last state was ${last?.status} (${JSON.stringify({ stopping: last?.stopping, pause: last?.pauseRequested, block: last?.blockKind, why: last?.blockReason })})`);
};

/** The implementer run and then the reviewer run of VERIFYING both end at once: a report, then a review that passes. */
const monitorExits = (h: Harness): void => {
	const exited = { outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } } as const;
	h.fakes.MonitorExecution.script(exited, exited);
	h.fakes.CollectResults.script({ outcome: { kind: "succeed", output: collected() } }, { outcome: { kind: "succeed", output: reviewPass() } });
};

/** The workflow state and the tasks row agree on every column the projection carries. */
const assertRowFollows = async (taskId: string, state: TaskState): Promise<Row> => {
	const row = await dbRow(taskId);
	assert.equal(row.status, state.status, "tasks.status follows the workflow");
	assert.equal(row.pause_requested, state.pauseRequested);
	assert.equal(row.stopping, state.stopping);
	assert.equal(row.resume_to, state.resumeTo);
	assert.equal(row.assigned_agent_id, state.agentId);
	return row;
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
	// The review trigger demands another agent and another provider than the implementer's.
	// `enabled` has no default (database.md): an agent that may act is inserted enabled.
	await migratorClient`INSERT INTO agents (id, provider, enabled) VALUES (${agent}, 'implementer-provider', true), (${reviewer}, 'reviewer-provider', true)`;
	await migratorRepo.projects.create({ id: project, name: "lifecycle-test", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	// Timeouts that no load reaches (tests/temporal/timeouts.ts); the limits fail closed at 0, so they are set: 3 runs a round, 2 rounds.
	await seedTestTimeouts(migratorRepo.settings);
	await migratorRepo.settings.set("attempt.max", 3, null);
	await migratorRepo.settings.set("rework.maxRounds", 2, null);
	await migratorRepo.settings.set("autoFix.max", 0, null);
	env = await startTimeSkipping();
});

after(async () => {
	await env?.teardown();
	await controlClient?.end();
	await migratorClient?.end();
	await bench?.dispose();
});

describe("TaskWorkflow lifecycle", () => {
	test("happy path: CREATED to ACCEPTED, the tasks row follows every step and the machine calls come in order", async () => {
		const h = await harness();
		monitorExits(h);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			const parked = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			const row = await assertRowFollows(h.taskId, parked);
			assert.equal(row.assigned_agent_id, agent);
			assert.ok(parked.executionId === null || typeof parked.executionId === "string");

			const approve = await seedDecision(h.taskId, "approve", { revisionNumber: 1 });
			assert.equal((await sendUpdate(handle as never, "approve", approve)).status, "AWAITING_APPROVAL");
			const done = await until(handle, "accepted", (s) => s.status === "ACCEPTED");
			await assertRowFollows(h.taskId, done);
			assert.equal((await dbRow(h.taskId)).status, "ACCEPTED");
			// The commit of ACCEPTED wrote the acceptance row, naming the review of the latest round that passed (migration 0028).
			const approvals = await migratorClient`SELECT review_id, decision_id, actor_id, decision FROM task_approvals WHERE task_id = ${h.taskId}`;
			const passing = await migratorClient`SELECT id FROM task_reviews WHERE task_id = ${h.taskId} AND verdict = 'pass' ORDER BY round DESC LIMIT 1`;
			assert.deepEqual(approvals.map((row) => ({ ...row })), [{ review_id: passing[0]?.id, decision_id: approve, actor_id: owner, decision: "accept" }]);
		});

		// The machine activities ran in the documented order, each when the tasks row (and the workflow) was in the state of its step.
		const expected: [string, string][] = [
			// The planner's run, in PLANNING, comes first; it has no upload (nothing to upload from a planning run).
			["PrepareWorkspace", "PLANNING"], ["StartAgentExecution", "PLANNING"], ["MonitorExecution", "PLANNING"], ["CollectResults", "PLANNING"],
			["PrepareWorkspace", "ASSIGNED"], ["StartAgentExecution", "ASSIGNED"], ["MonitorExecution", "RUNNING"], ["CollectResults", "RUNNING"],
			["UploadResults", "RUNNING"], ["RunAutomatedChecks", "VERIFYING"],
			// The review of VERIFYING is a second run (the reviewer's) on the same machine, collected as a typed review outcome.
			// It has its own worktree, detached at the commit the implementer's worktree holds: InspectWorkspace reads that commit, PrepareWorkspace makes the worktree.
			["InspectWorkspace", "VERIFYING"], ["PrepareWorkspace", "VERIFYING"],
			["StartAgentExecution", "VERIFYING"], ["MonitorExecution", "VERIFYING"], ["CollectResults", "VERIFYING"],
			// The review passed: the base check asks whether the result still merges onto the target before the owner is asked (temporal.md "The base moved").
			["CheckBaseMerge", "VERIFYING"],
			// The owner approved: the same check runs again before the task becomes ACCEPTED (temporal.md "The base moved", "At the approval").
			["CheckBaseMerge", "AWAITING_APPROVAL"],
			["PublishArtifacts", "ACCEPTED"],
		];
		assert.deepEqual(h.seen.filter((s) => s.name !== "SelectAgent").map((s) => [s.name, s.db]), expected);
		for (const seen of h.seen) if (seen.wf !== null) assert.equal(seen.wf, seen.db, `${seen.name}: workflow and tasks row agree`);
		assert.deepEqual(h.seen.filter((s) => s.name === "SelectAgent").map((s) => s.db), ["PLANNING", "ASSIGNED"], "the planner's selection, then the implementer's");

		const publish = h.fakes.PublishArtifacts.calls()[0] as { branch: string; target: string };
		assert.equal(publish.branch, `task/${h.taskId}`);
		assert.equal(publish.target, "main");
		for (const name of ["UploadResults", "RunAutomatedChecks", "PublishArtifacts"] as const) {
			assert.equal(h.fakes[name].executed(), 1, `${name} ran once`);
		}
		assert.equal(h.fakes.PrepareWorkspace.executed(), 3, "PrepareWorkspace ran for the planner, for the implementer and for the reviewer's own worktree");
		const prepared = h.fakes.PrepareWorkspace.calls() as { executionId: string }[];
		const reviewStart = (h.fakes.StartAgentExecution.calls() as { executionId: string; role: string }[]).find((call) => call.role === "review");
		assert.equal(prepared[2]?.executionId, reviewStart?.executionId, "the reviewer's worktree is made for the reviewer's own run, before it starts");
		for (const name of ["StartAgentExecution", "CollectResults"] as const) {
			assert.equal(h.fakes[name].executed(), 3, `${name} ran three times: the planner, the implementer and the reviewer`);
		}
	});

	// A refusal of the Git gate at publication ("Git waits": the previous run's process unit is not yet verified dead). The kind the
	// scripted PublishArtifacts fails with is the one the production wrapper picks for it (worker/activities/wrap.ts), never a kind
	// written by hand here, so the test follows what the worker really raises. Time is Temporal's skipped clock (retry backoff and
	// schedule-to-close are the server's); no sleep.
	const gateRefusal = (): { kind: ActivityErrorKind; message: string } => {
		const mapped = toActivityError("PublishArtifacts", new GitGateRefused("unverified", "run-1", "the process unit of run run-1 is not verified dead: powershell timed out after 20000 ms"));
		assert.ok(mapped instanceof ActivityError);
		return { kind: mapped.kind, message: mapped.message };
	};
	const publishEvents = async (taskId: string): Promise<{ type: string; payload: { type?: string | null; message?: string; url?: string } }[]> =>
		(await migratorClient<{ event_type: string; payload: { type?: string | null; message?: string; url?: string } }[]>`SELECT event_type, payload FROM task_events WHERE task_id = ${taskId} AND event_type IN ('lifecycle_published', 'lifecycle_publish_failed') ORDER BY seq`)
			.map((row) => ({ type: row.event_type.slice("lifecycle_".length), payload: row.payload }));
	/** The task is accepted and its publication runs through `behaviors`; resolves when the lifecycle ended (the workflow's result). */
	const acceptAndPublish = async (h: Harness, ...behaviors: Parameters<MachineFakes["PublishArtifacts"]["script"]>): Promise<void> => {
		monitorExits(h);
		h.fakes.PublishArtifacts.script(...behaviors);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			const approve = await seedDecision(h.taskId, "approve", { revisionNumber: 1 });
			assert.equal((await sendUpdate(handle as never, "approve", approve)).status, "AWAITING_APPROVAL");
			await handle.result();
		});
	};

	test("a transient gate refusal at publication does not end the lifecycle: the publication is retried and succeeds", async () => {
		const h = await harness();
		const refusal = gateRefusal();
		await acceptAndPublish(h, { outcome: { kind: "fail", error: refusal.kind, message: refusal.message } }, { outcome: { kind: "fail", error: refusal.kind, message: refusal.message } });
		assert.deepEqual((await publishEvents(h.taskId)).map((event) => event.type), ["published"], "published, and no publish_failed");
		assert.equal(h.fakes.PublishArtifacts.calls().length, 3, "two refused deliveries, then the publication");
		assert.equal((await dbRow(h.taskId)).status, "ACCEPTED");
	});

	test("a refusal that never lifts ends the publication bounded by the activity's schedule-to-close, with the reason of the last refusal", async () => {
		const h = await harness();
		const refusal = gateRefusal();
		await acceptAndPublish(h, ...Array.from({ length: 50 }, () => ({ outcome: { kind: "fail", error: refusal.kind, message: refusal.message } }) as const));
		const events = await publishEvents(h.taskId);
		assert.deepEqual(events.map((event) => event.type), ["publish_failed"]);
		assert.ok(h.fakes.PublishArtifacts.calls().length > 1, "it was retried first");
		assert.ok(h.fakes.PublishArtifacts.calls().length < 50, "and the retries stopped at the bound, not when the script ran out");
		assert.match(JSON.stringify(events[0]!.payload), /not verified dead/u, "the event names the refusal");
	});

	test("a permanent failure of the publication ends it at once, without a retry", async () => {
		const h = await harness();
		await acceptAndPublish(h, { outcome: { kind: "fail", error: "ValidationError", message: "no worktree of this machine holds the branch" } });
		const events = await publishEvents(h.taskId);
		assert.deepEqual(events.map((event) => event.type), ["publish_failed"]);
		assert.equal(events[0]!.payload.type, "ValidationError");
		assert.equal(h.fakes.PublishArtifacts.calls().length, 1);
	});

	test("no agent: the task stays ASSIGNED, the notice goes out once, and a wake after a worker restart selects again", async () => {
		const h = await harness();
		h.agentAvailable = false;
		monitorExits(h);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			const waiting = await until(handle, "no agent wait", (s) => s.status === "ASSIGNED" && s.noAgentNoticeAttempt !== null);
			await assertRowFollows(h.taskId, waiting);
			const notices = await migratorClient`SELECT event_type, occurrences FROM notifications WHERE task_id = ${h.taskId}`;
			assert.deepEqual(notices.map((n) => [n.event_type, Number(n.occurrences)]), [["no_eligible_agent", 1]]);
			assert.equal(h.fakes.PrepareWorkspace.executed(), 1, "only the planner's workspace: the implementer got no agent");
		});

		// The workers are gone: the workflow is replayed by new ones and is still waiting; the agent shows up and a wake ends the wait.
		h.agentAvailable = true;
		await withWorkers(h, async () => {
			const handle = reopen(h);
			const still = await handle.query(stateQuery);
			assert.equal(still.status, "ASSIGNED");
			await handle.signal(wakeSignal);
			const parked = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			await assertRowFollows(h.taskId, parked);
			const notices = await migratorClient`SELECT occurrences FROM notifications WHERE task_id = ${h.taskId}`;
			assert.equal(notices.length, 1, "the notice was not repeated");
		});
		assert.equal(h.fakes.PrepareWorkspace.executed(), 3, "the planner, the implementer and the reviewer");
	});

	test("no agent: allow_agent ends the wait; malformed change_priority and allow_agent are refused with invalid_payload", async () => {
		const h = await harness();
		h.agentAvailable = false;
		monitorExits(h);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "no agent wait", (s) => s.status === "ASSIGNED" && s.noAgentNoticeAttempt !== null);

			for (const [kind, payload] of [["change_priority", { priority: "high" }], ["change_priority", {}], ["allow_agent", {}], ["allow_agent", { agent_id: 7 }]] as const) {
				const outcome = await sendUpdate(handle as never, kind, await seedDecision(h.taskId, kind, { payload }));
				assert.deepEqual({ outcome: outcome.outcome, refusal: outcome.refusal }, { outcome: "refused", refusal: "invalid_payload" }, `${kind} ${JSON.stringify(payload)}`);
			}
			const unchanged = await handle.query(stateQuery);
			assert.deepEqual([unchanged.status, unchanged.allowedAgents.length, unchanged.reselectAgent], ["ASSIGNED", 0, false]);

			const priority = await sendUpdate(handle as never, "change_priority", await seedDecision(h.taskId, "change_priority", { payload: { priority: 5 } }));
			assert.equal(priority.outcome, "applied");

			h.agentAvailable = true;
			const allowed = await sendUpdate(handle as never, "allow_agent", await seedDecision(h.taskId, "allow_agent", { payload: { agent_id: agent } }));
			assert.equal(allowed.outcome, "applied");
			const parked = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			assert.deepEqual([...parked.allowedAgents], [agent]);
			await assertRowFollows(h.taskId, parked);
		});
	});

	test("cancel in RUNNING: the run is stopped, and the task becomes CANCELLED only after the machine confirms", async () => {
		const h = await harness();
		h.gates.set("MonitorExecution", gate());
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "running", (s) => s.status === "RUNNING");
			await until(handle, "monitor started", () => h.seen.some((s) => s.name === "MonitorExecution" && s.executionId === implementerRun(h.taskId)));
			const outcome = await sendUpdate(handle as never, "cancel", await seedDecision(h.taskId, "cancel"));
			assert.equal(outcome.outcome, "applied");
			assert.equal(outcome.status, "CANCELLING", "CANCELLING (temporal.md matrix) until the machine confirms the stop");
			const done = await until(handle, "cancelled", (s) => s.status === "CANCELLED");
			const row = await assertRowFollows(h.taskId, done);
			assert.equal(row.status, "CANCELLED");
		});
		assert.equal(h.fakes.StopExecution.executed(), 1);
		assert.equal(h.fakes.CollectResults.executed(), 1, "only the planner's run was collected; the cancelled implementer's was not");
	});

	test("pause in RUNNING: the run goes on, and the task is PAUSED with resume_to when the run ends; resume continues", async () => {
		const h = await harness();
		monitorExits(h);
		const monitorGate = gate();
		h.gates.set("MonitorExecution", monitorGate);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "monitor started", () => h.seen.some((s) => s.name === "MonitorExecution" && s.executionId === implementerRun(h.taskId)));
			const outcome = await sendUpdate(handle as never, "pause", await seedDecision(h.taskId, "pause"));
			assert.equal(outcome.outcome, "applied");
			const requested = await handle.query(stateQuery);
			assert.deepEqual([requested.status, requested.pauseRequested], ["RUNNING", true]);
			const requestedRow = await assertRowFollows(h.taskId, requested);
			assert.equal(requestedRow.pause_requested, true);

			monitorGate.open();
			const paused = await until(handle, "paused", (s) => s.status === "PAUSED");
			assert.equal(paused.resumeTo, "VERIFYING");
			assert.equal(paused.pauseRequested, false);
			const row = await assertRowFollows(h.taskId, paused);
			assert.equal(row.resume_to, "VERIFYING");

			const resumed = await sendUpdate(handle as never, "resume", await seedDecision(h.taskId, "resume"));
			assert.equal(resumed.outcome, "applied");
			const parked = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			await assertRowFollows(h.taskId, parked);
		});
		assert.equal(h.fakes.CollectResults.executed(), 3, "the planner's run, the implementer's and the reviewer's");
		assert.equal(h.fakes.StopExecution.executed(), 0);
	});

	test("worker restart at the approval wait: the workflow is replayed, no machine activity runs twice, and the decision ends it", async () => {
		const h = await harness();
		monitorExits(h);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		const before = Object.fromEntries(MACHINE_ACTIVITY_NAMES.map((name) => [name, h.fakes[name].executed()]));
		await withWorkers(h, async () => {
			const handle = reopen(h);
			const replayed = await handle.query(stateQuery);
			assert.equal(replayed.status, "AWAITING_APPROVAL");
			await assertRowFollows(h.taskId, replayed);
			const approve = await seedDecision(h.taskId, "approve", { revisionNumber: 1 });
			assert.equal((await sendUpdate(handle as never, "approve", approve)).status, "AWAITING_APPROVAL");
			const done = await until(handle, "accepted", (s) => s.status === "ACCEPTED");
			await assertRowFollows(h.taskId, done);
		});
		const after = Object.fromEntries(MACHINE_ACTIVITY_NAMES.map((name) => [name, h.fakes[name].executed()]));
		for (const name of MACHINE_ACTIVITY_NAMES) {
			assert.equal(after[name], name === "PublishArtifacts" || name === "CheckBaseMerge" ? before[name]! + 1 : before[name], `${name} after the restart (the approval runs the base check once, the accepted task publishes once)`);
		}
	});

	/**
	 * Starts the workflow; the implementer's run ends at once, and the reviewer's monitor (the third run of the task, after the
	 * planner's and the implementer's, by its stable id) is held until `release()`. Returns once the review run is live: the task is VERIFYING
	 * and its reviewer run is registered in the state.
	 */
	const holdReview = async (h: Harness): Promise<{ handle: Handle; state: TaskState; release: () => void }> => {
		const held = gate();
		const reviewRun = reviewerRun(h.taskId);
		// The gate is bound to the run before the workflow starts, so no call of that run, a retry included, can pass it.
		// (The fake counts a call only once the gate is open, so the held call is seen through `h.seen`, not `calls()`.)
		h.gates.set(`MonitorExecution:${reviewRun}`, held);
		const handle = await startLifecycle(h);
		const state = await until(handle, "review run live", (s) => s.status === "VERIFYING" && Object.keys(s.sideRuns).length === 1);
		await until(handle, "reviewer monitor started", () => h.seen.some((s) => s.name === "MonitorExecution" && s.executionId === reviewRun));
		return { handle, state, release: held.open };
	};

	test("run ids come from the task identity and the run number, and a worker lost mid-review re-runs to the same ones", async () => {
		const h = await harness();
		monitorExits(h);
		let live: TaskState | null = null;
		let release: () => void = () => undefined;
		await withWorkers(h, async () => {
			const held = await holdReview(h);
			live = held.state;
			release = held.release;
		});
		const reviewRun = reviewerRun(h.taskId);
		assert.deepEqual(Object.keys((live as TaskState | null)!.sideRuns), [reviewRun], "the reviewer run: task, role, run number");
		assert.equal((live as TaskState | null)!.lastExecutionId, implementerRun(h.taskId));

		// The workers are gone mid-review; new ones replay the history and carry on. Nothing hands the review another id.
		release();
		await withWorkers(h, async () => {
			const handle = reopen(h);
			const replayed = await handle.query(stateQuery);
			assert.deepEqual(Object.keys(replayed.sideRuns), [reviewRun]);
			const parked = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			await assertRowFollows(h.taskId, parked);
		});
		const starts = h.fakes.StartAgentExecution.calls() as { executionId: string }[];
		assert.deepEqual([...new Set(starts.map((call) => call.executionId))].sort(), [plannerRun(h.taskId), implementerRun(h.taskId), reviewRun].sort());

		// Every event the workflow writes has the id of its dedupe key; a re-run of the same step writes the same row.
		const events = await migratorClient<{ id: string; dedupe_key: string }[]>`SELECT id, dedupe_key FROM task_events WHERE task_id = ${h.taskId} AND (dedupe_key LIKE 'lifecycle:%' OR dedupe_key LIKE 'decision:%')`;
		assert.ok(events.length > 0);
		for (const row of events) assert.equal(row.id, stableId("event", h.taskId, row.dedupe_key), row.dedupe_key);
		const reviews = await migratorClient<{ id: string }[]>`SELECT id FROM task_reviews WHERE task_id = ${h.taskId}`;
		assert.deepEqual(reviews.map((row) => row.id), [stableId("review", reviewRun)]);
	});

	test("two runs never share an id: the implementer, the reviewer and the next attempt each have their own", async () => {
		const h = await harness();
		const exited = { outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } } as const;
		h.fakes.MonitorExecution.script(exited, exited, exited, exited);
		// The harness scripted the planner's run first, so these scripts queue behind it.
		// The review asks for rework once, so the implementer runs a second time and is reviewed again.
		h.fakes.CollectResults.script(
			{ outcome: { kind: "succeed", output: collected() } }, { outcome: { kind: "succeed", output: reviewPass() } },
			{ outcome: { kind: "succeed", output: collected() } }, { outcome: { kind: "succeed", output: reviewPass() } },
		);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			await sendUpdate(handle as never, "request_changes", await seedDecision(h.taskId, "request_changes", { revisionNumber: 1, payload: { feedback: "again" } }));
			await until(handle, "second approval wait", (s) => s.status === "AWAITING_APPROVAL" && s.runSeq >= 5);
		});
		const ids4 = (h.fakes.StartAgentExecution.calls() as { executionId: string; role: string }[]).map((call) => [call.role, call.executionId]);
		assert.ok(ids4.length >= 5);
		assert.equal(new Set(ids4.map(([, id]) => id)).size, ids4.length, `every run has its own id: ${JSON.stringify(ids4)}`);
		assert.deepEqual(ids4.slice(0, 5).map(([role]) => role), ["plan", "implement", "review", "implement", "review"]);
	});

	test("a cancel in VERIFYING stops the reviewer run too, and the task is CANCELLED after the machine confirms both", async () => {
		const h = await harness();
		monitorExits(h);
		await withWorkers(h, async () => {
			const { handle, state } = await holdReview(h);
			const reviewRun = Object.keys(state.sideRuns)[0]!;
			const outcome = await sendUpdate(handle as never, "cancel", await seedDecision(h.taskId, "cancel"));
			assert.equal(outcome.outcome, "applied");
			const done = await until(handle, "cancelled", (s) => s.status === "CANCELLED");
			await assertRowFollows(h.taskId, done);
			assert.deepEqual(done.sideRuns, {}, "the stopped reviewer run is no longer live");
			const stopped = (h.fakes.StopExecution.calls() as { executionId: string }[]).map((call) => call.executionId);
			assert.ok(stopped.includes(reviewRun), `StopExecution reached the reviewer run ${reviewRun}: ${JSON.stringify(stopped)}`);
		});
	});

	test("the review run carries role review and the agent RequestReview chose; the implementer run carries role implement", async () => {
		const h = await harness();
		monitorExits(h);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		const starts = h.fakes.StartAgentExecution.calls() as { role: string; agentId: string; executionId: string }[];
		assert.deepEqual(starts.map((call) => [call.role, call.agentId]), [["plan", agent], ["implement", agent], ["review", reviewer]]);
		const runs = await migratorClient<{ execution_id: string; role: string; agent_id: string }[]>`SELECT execution_id, role, agent_id FROM task_runs WHERE task_id = ${h.taskId}`;
		assert.deepEqual(runs.map((run) => [run.execution_id, run.role, run.agent_id]).sort((a, b) => a[1]!.localeCompare(b[1]!)), [
			[starts[1]!.executionId, "implementer", agent], [starts[0]!.executionId, "planner", agent], [starts[2]!.executionId, "reviewer", reviewer],
		]);
	});
});
