// The base of a task moves under parallel tasks (temporal.md "The base moved", governance.md): before a task that passed its review is
// shown to the owner, the lifecycle asks the machine whether its commits merge onto the current tip of the target branch. A conflict is a
// rework round with the reason "base changed" and the conflicting paths (the implementer merges the tip in its own worktree); a target that
// cannot be read is a retried failure, never a conflict; nothing of either task's work is reset or lost.
// Real Postgres bench, time-skipping Temporal, fake machine activities on queue `machine-m1`; CheckBaseMerge is the real Git layer over
// throwaway repositories in the tests that name it. No wall-clock sleeps.
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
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
import { taskBranch } from "../contracts/branches.ts";
import { stateQuery } from "../workflows/task.ts";
import type { TaskState } from "../workflows/task-state.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { ActivityError, MACHINE_ACTIVITY_NAMES, type ActivityOutput, type CollectOutcomeValue } from "../contracts/machine-activities.ts";
import { baseRefOf, checkBaseMerge, createWorktree, publishBranch, type GitLayerPaths } from "../worker/git/index.ts";
import { GitLayerError } from "../worker/git/hardening.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import { asTemporalFailure } from "../worker/activities/wrap.ts";
import { makeWorld } from "./worker-helpers.ts";
import { createMachineFakes,type MachineFakes } from "./fakes/machine-activities.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { collected, reviewPass } from "./fakes/outcomes.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { TEST_WORKFLOW_TASK_TIMEOUT_SECONDS, seedTestTimeouts } from "./temporal/timeouts.ts";
import { controlBundle, sendUpdate } from "./temporal/task-stub.ts";
import { MACHINE_WORKER_ID, insertMachineWorker } from "./fakes/machine-worker.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import type { OwnedDir } from "../deploy/owned.ts";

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

type Handle = WorkflowHandle;
type CheckOutput = ActivityOutput<"CheckBaseMerge">;
type Row = { status: string; block_kind: string | null; block_reason: string | null };

const dbRow = async (taskId: string): Promise<Row> => (await migratorClient<Row[]>`SELECT status, block_kind, block_reason FROM tasks WHERE id = ${taskId}`)[0]!;

const newTask = async (): Promise<string> => {
	const id = nextId();
	await migratorRepo.tasks.create({ id, projectId: project, title: `base-${id}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
	return id;
};

interface Harness {
	taskId: string;
	handle: Handle | null;
	fakes: MachineFakes;
	/** Replaces the fake of one machine activity (the real Git layer behind CheckBaseMerge). */
	overrides: Partial<Record<(typeof MACHINE_ACTIVITY_NAMES)[number], (input: unknown) => Promise<unknown>>>;
	aborts: Set<AbortController>;
}

const harness = async (): Promise<Harness> => {
	const fakes = createMachineFakes(MACHINE);
	scriptPlannerRun(fakes);
	return { taskId: await newTask(), handle: null, fakes, overrides: {}, aborts: new Set() };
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
				const override = h.overrides[name];
				const answered = await h.fakes[name].run(input, { signal: abort.signal });
				// An override answers instead of the fake, which still recorded the call and validated its input by the contract.
				return override === undefined ? answered : await override(input);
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

const controlActivities = () => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	const SelectAgent: ControlActivities["SelectAgent"] = async () => ({ chosen: { agentId: agent, workerId: MACHINE } }) as Awaited<ReturnType<ControlActivities["SelectAgent"]>>;
	const RequestReview = (async () => ({ kind: "reviewer", agentId: reviewer, provider: "reviewer-provider", existingReviewId: null })) as unknown as ControlActivities["RequestReview"];
	return { ...real, SelectAgent, RequestReview };
};

const withWorkers = async <T>(h: Harness, body: () => Promise<T>): Promise<T> => {
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: controlActivities(), enableNonLocalActivities: false, maxCachedWorkflows: 0,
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

const until = async (handle: Handle, label: string, done: (state: TaskState) => boolean): Promise<TaskState> => {
	let last: TaskState | null = null;
	for (let round = 0; round < 20000; round += 1) {
		last = await handle.query(stateQuery);
		if (done(last)) return last;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.fail(`${label}: not reached, the last state was ${last?.status} (${JSON.stringify({ block: last?.blockKind, why: last?.blockReason })})`);
};

/** The runs of the implementation path end at once (implementer and reviewer runs alike), each with the outcome CollectResults gives. */
const runs = (h: Harness, ...outcomes: CollectOutcomeValue[]): void => {
	const exited = { outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } } as const;
	h.fakes.MonitorExecution.script(...outcomes.map(() => exited));
	h.fakes.CollectResults.script(...outcomes.map((output) => ({ outcome: { kind: "succeed", output } }) as const));
};
/** `n` rounds of the implementation path that each pass the review: an implementer run and then a reviewer run. */
const rounds = (h: Harness, n: number): void => runs(h, ...Array.from({ length: n }, () => [collected(), reviewPass()]).flat());

const events = async (taskId: string): Promise<{ type: string; payload: Record<string, unknown> }[]> =>
	(await migratorClient<{ event_type: string; payload: Record<string, unknown> }[]>`SELECT event_type, payload FROM task_events WHERE task_id = ${taskId} ORDER BY seq`)
		.filter((r) => r.event_type.startsWith("lifecycle_")).map((r) => ({ type: r.event_type.slice("lifecycle_".length), payload: r.payload }));
const typesOf = async (taskId: string): Promise<string[]> => (await events(taskId)).map((e) => e.type);

const conflict = (paths: string[], tip = "tip-1"): { outcome: { kind: "succeed"; output: CheckOutput } } => ({ outcome: { kind: "succeed", output: { status: "conflict", tip, paths } } });
const clean = (tip = "tip-1"): { outcome: { kind: "succeed"; output: CheckOutput } } => ({ outcome: { kind: "succeed", output: { status: "clean", tip } } });

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migratorClient = connectBench(bench.migratorUrl);
	await insertMachineWorker(migratorClient);
	migratorRepo = createRepo(drizzle(migratorClient));
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
	await migratorClient`INSERT INTO owners (id, name) VALUES (${owner}, 'active owner')`;
	await migratorClient`INSERT INTO agents (id, provider, enabled) VALUES (${agent}, 'implementer-provider', true), (${reviewer}, 'reviewer-provider', true)`;
	await migratorRepo.projects.create({ id: project, name: "base-test", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	await seedTestTimeouts(migratorRepo.settings);
	await migratorRepo.settings.set("attempt.max", 3, null);
	await migratorRepo.settings.set("rework.maxRounds", 2, null);
	await migratorRepo.settings.set("autoFix.max", 0, null);
	// Infra retries of a machine activity are bounded at 2 attempts (task-outcomes.test.ts): a failure that repeats surfaces as a failed activity.
	await migratorRepo.settings.set("retry.infra.maxAttempts", 2, null);
	env = await startTimeSkipping();
});

after(async () => {
	await env?.teardown();
	await controlClient?.end();
	await migratorClient?.end();
	await bench?.dispose();
});

describe("a conflict with the moved base sends the task to rework before the owner sees it", () => {
	test("the check runs after the review passed and before AWAITING_APPROVAL: a conflict is a rework round with the reason, the paths and the tip, and the next round is reviewed again", async () => {
		const h = await harness();
		rounds(h, 2);
		h.fakes.CheckBaseMerge.script(conflict(["src/a.ts", "src/b.ts"], "tip-moved"), clean("tip-moved"));
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			const state = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			assert.equal(state.rework, 1, "the base change counts as a rework round");
		});
		const log = await events(h.taskId);
		const changed = log.find((e) => e.type === "base_changed");
		assert.deepEqual(changed?.payload, { round: 1, target: "main", tip: "tip-moved", paths: ["src/a.ts", "src/b.ts"], limit: false, from: "VERIFYING", to: "REWORK_REQUIRED" });
		const types = log.map((e) => e.type);
		assert.ok(types.indexOf("review_passed") > types.indexOf("base_changed"), "the first review's pass was not enough to reach the owner");
		assert.equal(types.filter((t) => t === "review_passed").length, 1, "only the review of the carried-over work lets the task through");
		assert.deepEqual(types.filter((t) => ["base_changed", "rework_assigned", "run_finished", "review_started", "review_passed"].includes(t)),
			["run_finished", "review_started", "base_changed", "rework_assigned", "run_finished", "review_started", "review_passed"]);
		// Both rounds were whole rounds: the checks and a reviewer run each. No review of the first result is reused for the second.
		assert.equal(h.fakes.RunAutomatedChecks.executed(), 2);
		const reviewStarts = (h.fakes.StartAgentExecution.calls() as { role: string }[]).filter((c) => c.role === "review");
		assert.equal(reviewStarts.length, 2);
		// The check asks for the task's own branch against the project's default branch; nothing is published before the owner decides.
		assert.deepEqual(h.fakes.CheckBaseMerge.calls().map((c) => ({ branch: (c as { branch: string }).branch, target: (c as { target: string }).target })), Array.from({ length: 2 }, () => ({ branch: taskBranch(h.taskId), target: "main" })));
		assert.equal(h.fakes.PublishArtifacts.calls().length, 0);
		assert.equal(h.fakes.CleanupWorkspace.calls().length, 0, "no worktree is removed");
		assert.equal((await dbRow(h.taskId)).status, "AWAITING_APPROVAL");
	});

	test("a base that has not moved or does not overlap goes straight to the owner, and the accepted task is published", async () => {
		const h = await harness();
		rounds(h, 1);
		h.fakes.CheckBaseMerge.script(clean());
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			const state = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			assert.equal(state.rework, 0);
			const decisionId = nextId();
			const outboxId = nextId();
			await migratorRepo.decisions.record({
				decision: { id: decisionId, taskId: h.taskId, kind: "approve", actorId: owner, channel: "client", idempotencyKey: `key-${decisionId}`, requestHash: "h", deliveryState: "recorded", outboxId, revisionNumber: 1, payload: {} },
				outbox: { id: outboxId, kind: "deliver_decision", taskId: h.taskId, decisionId, payload: { decision_id: decisionId }, state: "pending", attempts: 0 },
			});
			assert.equal((await sendUpdate(handle as never, "approve", decisionId)).status, "AWAITING_APPROVAL", "the approval waits for its base check");
			await handle.result();
		});
		assert.equal(h.fakes.PublishArtifacts.calls().length, 1);
		assert.ok(!(await typesOf(h.taskId)).includes("base_changed"));
		assert.equal(h.fakes.CheckBaseMerge.calls().length, 2, "before the owner and at the approval");
	});

	test("a target that cannot be read is retried and is not a conflict: the second try finds it clean and the task goes on without a rework round", async () => {
		const h = await harness();
		rounds(h, 1);
		h.fakes.CheckBaseMerge.script({ outcome: { kind: "fail", error: "HeartbeatTimeout", message: "git fetch failed (128): could not read from the remote repository" } }, clean());
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			const state = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			assert.equal(state.rework, 0);
		});
		assert.equal(h.fakes.CheckBaseMerge.calls().length, 2, "asked again after the failure");
		const types = await typesOf(h.taskId);
		assert.ok(!types.includes("base_changed") && !types.includes("rework_required"));
	});

	test("a target that stays unreadable is a block of the machine (execution), never a rework round and never an approval", async () => {
		const h = await harness();
		rounds(h, 1);
		const down = { outcome: { kind: "fail", error: "HeartbeatTimeout", message: "git fetch failed (128): could not read from the remote repository" } } as const;
		h.fakes.CheckBaseMerge.script(down, down);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			const state = await until(handle, "blocked", (s) => s.status === "BLOCKED");
			assert.equal(state.blockKind, "execution");
			assert.equal(state.rework, 0);
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.block_kind, "execution");
		assert.match(row.block_reason ?? "", /could not read from the remote repository/u);
		assert.ok(!(await typesOf(h.taskId)).includes("base_changed"));
	});

	// A worktree that is gone from the machine is a machine condition, not the task's fault: after a passing review the task is BLOCKED
	// (execution), never FAILED. The REAL activity and its error mapping answer here (an invalid kind ended the task FAILED).
	test("a worktree gone from the machine at the base check is a block of the machine (execution), not FAILED, after a passing review", async (t) => {
		const h = await harness();
		rounds(h, 1);
		const world = await makeWorld(t);
		const real = createMachineActivities(world.machine().deps).CheckBaseMerge;
		h.overrides.CheckBaseMerge = async (input) => {
			try {
				return await real(input);
			} catch (error) {
				throw asTemporalFailure(error);
			}
		};
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			const state = await until(handle, "blocked or failed", (s) => s.status === "BLOCKED" || s.status === "FAILED");
			assert.equal(state.status, "BLOCKED");
			assert.equal(state.blockKind, "execution");
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.status, "BLOCKED");
		assert.match(row.block_reason ?? "", /no worktree of this machine holds the branch/u);
	});

	test("conflicts that never end are bounded by rework.maxRounds: the task is BLOCKED rework_limit and the reason names the base", async () => {
		const h = await harness();
		rounds(h, 3);
		h.fakes.CheckBaseMerge.script(conflict(["a.txt"]), conflict(["a.txt"]), conflict(["a.txt", "b.txt"], "tip-3"));
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			const state = await until(handle, "blocked", (s) => s.status === "BLOCKED");
			assert.equal(state.blockKind, "rework_limit");
			assert.equal(state.rework, 2, "two rounds were spent, the third conflict is not a third round");
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.block_kind, "rework_limit");
		assert.match(row.block_reason ?? "", /rework\.maxRounds 2 reached: the base main changed.*a\.txt, b\.txt/u);
		const log = await events(h.taskId);
		assert.deepEqual(log.filter((e) => e.type === "base_changed").map((e) => [e.payload.limit, e.payload.tip]), [[false, "tip-1"], [false, "tip-1"], [true, "tip-3"]]);
	});
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// The owner's approval can come hours after the check (temporal.md "The base moved": "At the approval"): the same check runs again before the
// task becomes ACCEPTED, because ACCEPTED is final and a conflict found after it would be left to the owner's hands.

const approve = async (h: Harness, handle: Handle): Promise<string> => {
	const decisionId = nextId();
	const outboxId = nextId();
	await migratorRepo.decisions.record({
		decision: { id: decisionId, taskId: h.taskId, kind: "approve", actorId: owner, channel: "client", idempotencyKey: `key-${decisionId}`, requestHash: "h", deliveryState: "recorded", outboxId, revisionNumber: 1, payload: {} },
		outbox: { id: outboxId, kind: "deliver_decision", taskId: h.taskId, decisionId, payload: { decision_id: decisionId }, state: "pending", attempts: 0 },
	});
	await sendUpdate(handle as never, "approve", decisionId);
	return decisionId;
};

const refusedNotices = async (taskId: string): Promise<{ dedup_key: string }[]> =>
	migratorClient<{ dedup_key: string }[]>`SELECT dedup_key FROM notifications WHERE task_id = ${taskId} AND event_type = 'decision_refused'`;

describe("the approval checks the base again", () => {
	test("a base that moved after the review and conflicts: the approval does not take effect, the task goes to rework with the same event and the owner gets one notice", async () => {
		const h = await harness();
		rounds(h, 2);
		// 1: after the first review (clean), 2: at the approval (the target moved meanwhile), 3: after the review of the carried-over work.
		h.fakes.CheckBaseMerge.script(clean("tip-1"), conflict(["src/a.ts"], "tip-moved"), clean("tip-moved"));
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			const decisionId = await approve(h, handle);
			const again = await until(handle, "reworked and back with the owner", (s) => s.status === "AWAITING_APPROVAL" && s.rework === 1 && s.pendingApproval === null);
			assert.equal(again.rework, 1, "the superseded approval is a rework round");
			assert.equal(h.fakes.PublishArtifacts.calls().length, 0, "nothing was published");
			assert.deepEqual((await refusedNotices(h.taskId)).map((n) => n.dedup_key), [`decision-refused:${decisionId}`], "one notice, keyed by the decision");
		});
		const log = await events(h.taskId);
		const types = log.map((e) => e.type);
		assert.ok(!types.includes("approval_confirmed"), "the approval never took effect");
		const changed = log.find((e) => e.type === "base_changed");
		assert.deepEqual(changed?.payload, { round: 1, target: "main", tip: "tip-moved", paths: ["src/a.ts"], limit: false, from: "AWAITING_APPROVAL", to: "REWORK_REQUIRED" });
		assert.equal(h.fakes.CheckBaseMerge.calls().length, 3);
		assert.equal((await dbRow(h.taskId)).status, "AWAITING_APPROVAL");
	});

	test("a base that is still clean at the approval: the task is ACCEPTED and published", async () => {
		const h = await harness();
		rounds(h, 1);
		h.fakes.CheckBaseMerge.script(clean("tip-1"), clean("tip-2"));
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			await approve(h, handle);
			await handle.result();
		});
		assert.equal(h.fakes.CheckBaseMerge.calls().length, 2, "once before the owner, once at the approval");
		assert.equal(h.fakes.PublishArtifacts.calls().length, 1);
		assert.equal((await dbRow(h.taskId)).status, "ACCEPTED");
		const types = await typesOf(h.taskId);
		assert.ok(types.includes("approval_confirmed") && !types.includes("base_changed"));
		assert.equal((await refusedNotices(h.taskId)).length, 0);
	});

	test("a target that cannot be read at the approval is retried; the retry that finds it clean accepts", async () => {
		const h = await harness();
		rounds(h, 1);
		h.fakes.CheckBaseMerge.script(clean(), { outcome: { kind: "fail", error: "HeartbeatTimeout", message: "git fetch failed (128): could not read from the remote repository" } }, clean("tip-2"));
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			await approve(h, handle);
			await handle.result();
		});
		assert.equal(h.fakes.CheckBaseMerge.calls().length, 3, "asked again after the failure");
		assert.equal((await dbRow(h.taskId)).status, "ACCEPTED");
	});

	test("a target that stays unreadable at the approval blocks the task (execution): the approval is not taken, nothing is published", async () => {
		const h = await harness();
		rounds(h, 1);
		const down = { outcome: { kind: "fail", error: "HeartbeatTimeout", message: "git fetch failed (128): could not read from the remote repository" } } as const;
		h.fakes.CheckBaseMerge.script(clean(), down, down);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			await approve(h, handle);
			const state = await until(handle, "blocked", (s) => s.status === "BLOCKED");
			assert.equal(state.blockKind, "execution");
			assert.equal(state.pendingApproval, null, "the approval is spent: after the block is resolved the owner approves again");
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.block_kind, "execution");
		assert.match(row.block_reason ?? "", /approval.*could not read from the remote repository/u);
		assert.equal(h.fakes.PublishArtifacts.calls().length, 0);
		const types = await typesOf(h.taskId);
		assert.ok(!types.includes("approval_confirmed") && !types.includes("base_changed"));
	});

	test("a conflict at the approval after the rework rounds are spent is BLOCKED rework_limit, and the owner is told the approval did not take effect", async () => {
		const h = await harness();
		rounds(h, 3);
		h.fakes.CheckBaseMerge.script(conflict(["a.txt"]), conflict(["a.txt"]), clean("tip-3"), conflict(["a.txt", "b.txt"], "tip-4"));
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			const waiting = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			assert.equal(waiting.rework, 2);
			const decisionId = await approve(h, handle);
			const state = await until(handle, "blocked", (s) => s.status === "BLOCKED");
			assert.equal(state.blockKind, "rework_limit");
			assert.deepEqual((await refusedNotices(h.taskId)).map((n) => n.dedup_key), [`decision-refused:${decisionId}`]);
		});
		const row = await dbRow(h.taskId);
		assert.match(row.block_reason ?? "", /rework\.maxRounds 2 reached: the base main changed.*a\.txt, b\.txt/u);
		const log = await events(h.taskId);
		assert.deepEqual(log.filter((e) => e.type === "base_changed").map((e) => [e.payload.limit, e.payload.from]), [[false, "VERIFYING"], [false, "VERIFYING"], [true, "AWAITING_APPROVAL"]]);
		assert.equal(h.fakes.PublishArtifacts.calls().length, 0);
	});
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// The same, end to end over real Git: two tasks of one repository change the same lines in parallel.

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
const fwd = (p: string): string => p.replaceAll("\\", "/");

interface Repository {
	readonly paths: GitLayerPaths;
	readonly remote: string;
	readonly dispose: () => Promise<void>;
	/** A task's own worktree and branch, started at the main of the repository (the base the implementer got). */
	readonly worktree: (branch: string) => Promise<string>;
	readonly commit: (wt: string, file: string, text: string) => string;
	/** The task is published and its pull request merged: the remote's main moves to its head. */
	readonly publishAndMerge: (wt: string, branch: string) => Promise<string>;
	readonly mainOfRemote: () => string;
}

const repository = async (): Promise<Repository> => {
	const scratch: OwnedDir = await makeScratch("af-bc-");
	const root = fs.realpathSync(scratch.path);
	const repo = path.join(root, "repo");
	const remote = path.join(root, "remote.git");
	fs.mkdirSync(repo);
	g(repo, "init", "-q", "-b", "main");
	g(repo, "config", "user.name", "t");
	g(repo, "config", "user.email", "t@example.invalid");
	fs.writeFileSync(path.join(repo, "shared.txt"), "one\ntwo\nthree\nfour\nfive\n");
	fs.writeFileSync(path.join(repo, "other.txt"), "other\n");
	g(repo, "add", ".");
	g(repo, "commit", "-q", "-m", "base");
	g(root, "init", "-q", "--bare", remote);
	g(repo, "remote", "add", "origin", fwd(remote));
	g(repo, "push", "-q", "origin", "main");
	const paths: GitLayerPaths = { repoRoot: repo, worktreesRoot: path.join(root, "wt"), sealRoot: path.join(root, "seal"), remotes: { origin: fwd(remote) } };
	let n = 0;
	return {
		paths, remote, dispose: () => disposeScratch(scratch),
		worktree: async (branch) => (await createWorktree(paths, { key: `exec-${(n += 1)}`, branch, baseRef: "main" })).worktreePath,
		commit: (wt, file, text) => { fs.writeFileSync(path.join(wt, file), text); g(wt, "add", file); g(wt, "commit", "-q", "-m", `edit ${file}`); return g(wt, "rev-parse", "HEAD"); },
		publishAndMerge: async (wt, branch) => {
			await publishBranch(paths, { worktreePath: wt, branch, target: "origin" });
			const head = g(wt, "rev-parse", "HEAD");
			g(root, "--git-dir", fwd(remote), "update-ref", "refs/heads/main", head);
			return head;
		},
		mainOfRemote: () => g(root, "--git-dir", fwd(remote), "rev-parse", "main"),
	};
};

/** CheckBaseMerge as the worker does it, over the real Git layer, in the one worktree this task works in. */
const realCheck = (repo: Repository, worktreePath: string, beforeEach: (round: number) => void = () => undefined): ((input: unknown) => Promise<unknown>) => {
	let round = 0;
	return async (input) => {
		round += 1;
		beforeEach(round);
		const { branch, target } = input as { branch: string; target: string };
		try {
			const result = await checkBaseMerge(repo.paths, { worktreePath, branch, target, remote: "origin" });
			return result.status === "clean" ? result : { ...result, paths: [...result.paths] };
		} catch (error) {
			if (error instanceof GitLayerError) throw new ActivityError("HeartbeatTimeout", error.message);
			throw error;
		}
	};
};

describe("two tasks of one repository change the same lines in parallel (real Git)", () => {
	test("the first is published and merged; the second's conflict is found before it is shown to the owner, it is reworked by merging the tip into its own worktree, and no work is lost", async () => {
		const repo = await repository();
		try {
			const h = await harness();
			const branchB = taskBranch(h.taskId);
			const a = await repo.worktree("task/first-task");
			const b = await repo.worktree(branchB);
			repo.commit(a, "shared.txt", "one\ntwo\nFROM-A\nfour\nfive\n");
			const bWork = repo.commit(b, "shared.txt", "one\ntwo\nFROM-B\nfour\nfive\n");
			const tip = await repo.publishAndMerge(a, "task/first-task");

			// The implementer's rework round: it merges the tip the check kept (no network of its own), resolves, commits.
			const carryOver = (round: number): void => {
				if (round !== 2) return;
				assert.equal(g(repo.paths.repoRoot, "rev-parse", baseRefOf(branchB)), tip, "the fetched tip is in the repository, under the ref of the base check");
				assert.throws(() => g(b, "merge", "--no-edit", baseRefOf(branchB)), "the same lines: the merge stops on the conflict");
				fs.writeFileSync(path.join(b, "shared.txt"), "one\ntwo\nFROM-A and FROM-B\nfour\nfive\n");
				g(b, "add", "shared.txt");
				g(b, "commit", "-q", "--no-edit");
			};
			h.overrides.CheckBaseMerge = realCheck(repo, b, carryOver);
			rounds(h, 2);
			const before = { remote: repo.mainOfRemote(), a: g(a, "rev-parse", "HEAD"), bHead: g(b, "rev-parse", "HEAD") };
			await withWorkers(h, async () => {
				const handle = await startLifecycle(h);
				const state = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
				assert.equal(state.rework, 1);
			});
			const changed = (await events(h.taskId)).find((e) => e.type === "base_changed");
			assert.deepEqual([changed?.payload.target, changed?.payload.tip, changed?.payload.paths], ["main", tip, ["shared.txt"]]);
			// Nothing was overwritten: the second task's own commit and the first task's commit are both in its history; the remote's main is untouched by the check.
			assert.equal(g(b, "merge-base", bWork, "HEAD"), bWork);
			assert.equal(g(b, "merge-base", tip, "HEAD"), tip);
			assert.equal(g(a, "rev-parse", "HEAD"), before.a);
			assert.equal(repo.mainOfRemote(), before.remote);
			assert.equal(g(b, "status", "--porcelain"), "");
			assert.equal(h.fakes.PublishArtifacts.calls().length, 0);
		} finally {
			await repo.dispose();
		}
	});

	test("a change that does not overlap is not held back: the second task goes to the owner at once and is published", async () => {
		const repo = await repository();
		try {
			const h = await harness();
			const a = await repo.worktree("task/first-task");
			const b = await repo.worktree(taskBranch(h.taskId));
			repo.commit(a, "shared.txt", "ONE\ntwo\nthree\nfour\nfive\n");
			repo.commit(b, "other.txt", "other, changed by the second task\n");
			await repo.publishAndMerge(a, "task/first-task");
			h.overrides.CheckBaseMerge = realCheck(repo, b);
			rounds(h, 1);
			await withWorkers(h, async () => {
				const handle = await startLifecycle(h);
				const state = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
				assert.equal(state.rework, 0);
			});
			assert.ok(!(await typesOf(h.taskId)).includes("base_changed"));
		} finally {
			await repo.dispose();
		}
	});
});
