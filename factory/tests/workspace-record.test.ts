// A task run end to end on the fakes writes the `workspaces` rows that a cleanup order reads, and the order then removes those
// worktrees. The defect this pins: nothing in production wrote `workspaces`, so a real cleanup order found no worktree and ended
// `done` having done nothing (the tests of the order inserted the row by hand). Here the rows come only from the production path:
// TaskWorkflow, its PrepareWorkspace results, RecordRun. Real PostgreSQL (one disposable database per file), the time-skipping
// Temporal server, the real control activities (SelectAgent stubbed), scripted machine fakes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowHandle } from "@temporalio/client";
import { allTimeoutKeys } from "../control/activity-catalog.ts";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { createCleanupEffect } from "../control/cleanup-effect.ts";
import { createMachineOrders } from "../control/machine-orders.ts";
import { machineQueue } from "../contracts/machine-queue.ts";
import { CONTROL_QUEUE, taskWorkflowId } from "../control/workflow-client.ts";
import { ActivityError, MACHINE_ACTIVITY_NAMES, SAMPLE_OUTPUTS } from "../contracts/machine-activities.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { stateQuery } from "../workflows/task.ts";
import type { TaskState } from "../workflows/task-state.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { collected, planned, reviewPass } from "./fakes/outcomes.ts";
import { createMachineFakes, type MachineFakes } from "./fakes/machine-activities.ts";
import { MACHINE_WORKER_ID, insertMachineWorker } from "./fakes/machine-worker.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { controlBundle } from "./temporal/task-stub.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof connectBench>;
let adminRepo: Repo;
let controlRepo: Repo;
let env: TestWorkflowEnvironment;

const ids = (n: number): string => `2b000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const project = ids(2);
const implementerAgent = ids(3);
const reviewerAgent = ids(4);
/** The machine's own text name: it registers with it; the queue is named by the worker row's id, never by this (contracts/machine-queue.ts). */
const MACHINE_NAME = "workspace-record-machine";
const REPO_URL = "https://example.invalid/workspace-record.git";
const PLAN_PATH = "/worktrees/plan-run";
const IMPLEMENT_PATH = "/worktrees/implement-run";
const REVIEW_PATH = "/worktrees/review-run";

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	admin = connectBench(bench.migratorUrl);
	adminRepo = createRepo(drizzle(admin));
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
	await insertMachineWorker(admin);
	await admin`UPDATE workers SET machine_id = ${MACHINE_NAME} WHERE id = ${MACHINE_WORKER_ID}`;
	await admin`INSERT INTO agents (id, provider, adapter_type, capabilities, enabled) VALUES (${implementerAgent}, 'provA', 'cli', ${JSON.stringify({ roles: ["implementer"] })}::jsonb, true)`;
	await admin`INSERT INTO agents (id, provider, capabilities, enabled) VALUES (${reviewerAgent}, 'provB', ${JSON.stringify({ roles: ["reviewer"] })}::jsonb, true)`;
	await adminRepo.projects.create({ id: project, name: "workspace-record", repositoryUrl: REPO_URL, defaultBranch: "main", workspacePolicy: "worktree" });
	for (const key of allTimeoutKeys()) await adminRepo.settings.set(key, 7, null);
	await adminRepo.settings.set("attempt.max", 3, null);
	await adminRepo.settings.set("rework.maxRounds", 2, null);
	await adminRepo.settings.set("autoFix.max", 0, null);
	await adminRepo.settings.set("retry.infra.maxAttempts", 0, null);
	env = await startTimeSkipping();
});

after(async () => {
	await env?.teardown();
	await controlClient?.end();
	await admin?.end();
	await bench?.dispose();
});

const withMachines = async <T>(fakes: MachineFakes, cleanupCalls: string[], body: () => Promise<T>): Promise<T> => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	const SelectAgent: ControlActivities["SelectAgent"] = async () => ({ chosen: { agentId: implementerAgent, workerId: MACHINE_WORKER_ID } }) as Awaited<ReturnType<ControlActivities["SelectAgent"]>>;
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: { ...real, SelectAgent }, enableNonLocalActivities: false, maxCachedWorkflows: 0,
	});
	const activities: Record<string, (input: unknown) => Promise<unknown>> = {};
	for (const name of MACHINE_ACTIVITY_NAMES) {
		activities[name] = async (input) => {
			try { return await fakes[name].run(input, { signal: Context.current().cancellationSignal }); } catch (error) {
				if (error instanceof ActivityError) throw ApplicationFailure.create({ type: error.kind, nonRetryable: !error.retryable, message: error.message });
				throw error;
			}
		};
	}
	// One queue per machine, the one the workflow routes to and the cleanup order is sent to (contracts/machine-queue.ts): the cleanup
	// activity is served on it with the others, as the real executor does (worker/executor.ts).
	activities.CleanupWorkspace = async (input) => { cleanupCalls.push((input as { worktreePath: string }).worktreePath); return { status: "removed" as const }; };
	const machine = await Worker.create({ connection: env.nativeConnection, taskQueue: machineQueue(MACHINE_WORKER_ID), activities });
	return control.runUntil(machine.runUntil(body()));
};

const until = async (handle: WorkflowHandle, label: string, done: (state: TaskState) => boolean): Promise<TaskState> => {
	let last: TaskState | null = null;
	for (let round = 0; round < 4000; round += 1) {
		last = await handle.query(stateQuery);
		if (done(last)) return last;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.fail(`${label}: not reached, the last state was ${last?.status}`);
};

describe("the workspace record of a run", () => {
	test("a task run writes one workspaces row per prepared worktree, and the cleanup order removes them", { timeout: 180_000 }, async () => {
		const taskId = ids(100);
		await adminRepo.tasks.create({ id: taskId, projectId: project, title: "workspace record", priority: 1 }, { id: ids(101), requirements: "test", acceptanceCriteria: [], constraints: {} });
		const fakes = createMachineFakes(MACHINE_WORKER_ID);
		// The planner's run (the first of every task), then the implementer's run and the review of it, each with a worktree of its own
		// (agent-adapters.md: a read-only role, review or settle, has its own detached worktree, recorded with its run).
		fakes.PrepareWorkspace.script({ outcome: { kind: "succeed", output: { worktreePath: PLAN_PATH, baseCommit: "plan-base" } } });
		fakes.StartAgentExecution.script({ outcome: { kind: "succeed", output: SAMPLE_OUTPUTS.StartAgentExecution } });
		fakes.MonitorExecution.script({ outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } });
		fakes.CollectResults.script({ outcome: { kind: "succeed", output: planned() } });
		fakes.PrepareWorkspace.script({ outcome: { kind: "succeed", output: { worktreePath: IMPLEMENT_PATH, baseCommit: "impl-base" } } });
		fakes.PrepareWorkspace.script({ outcome: { kind: "succeed", output: { worktreePath: REVIEW_PATH, baseCommit: "review-base" } } });
		fakes.MonitorExecution.script({ outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } });
		fakes.MonitorExecution.script({ outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } });
		fakes.CollectResults.script({ outcome: { kind: "succeed", output: collected() } });
		fakes.CollectResults.script({ outcome: { kind: "succeed", output: reviewPass() } });

		const cleanupCalls: string[] = [];
		await withMachines(fakes, cleanupCalls, async () => {
			const handle = await env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(taskId), args: [{ taskId }] });
			await until(handle, "awaiting approval", (state) => state.status === "AWAITING_APPROVAL");

			type Row = { id: string; worker_id: string; repository: string; base_commit: string; branch: string; worktree_path: string; state: string };
			const rows = await admin<Row[]>`SELECT id, worker_id, repository, base_commit, branch, worktree_path, state FROM workspaces WHERE task_id = ${taskId} ORDER BY created_at, id`;
			assert.deepEqual(rows.map((row) => [row.branch, row.worktree_path, row.base_commit, row.repository, row.worker_id, row.state]), [
				[`plan/${taskId}`, PLAN_PATH, "plan-base", REPO_URL, MACHINE_WORKER_ID, "done"],
				[`task/${taskId}`, IMPLEMENT_PATH, "impl-base", REPO_URL, MACHINE_WORKER_ID, "done"],
				[`task/${taskId}`, REVIEW_PATH, "review-base", REPO_URL, MACHINE_WORKER_ID, "done"],
			], "one row per worktree PrepareWorkspace made, held by the machine of the run, done because the runs ended");
			const linked = await admin<{ role: string; workspace_id: string }[]>`SELECT role, workspace_id FROM task_runs WHERE task_id = ${taskId} AND workspace_id IS NOT NULL ORDER BY role`;
			assert.deepEqual(linked.map((run) => [run.role, run.workspace_id]), [["implementer", rows[1]!.id], ["planner", rows[0]!.id], ["reviewer", rows[2]!.id]], "the run row names its own worktree");

			// The cleanup order of the task, as the API records it (an outbox row of kind `cleanup`), carried out by the relay's effect.
			const effect = createCleanupEffect({ tasks: controlRepo.tasks, orders: createMachineOrders(env.client, controlRepo.settings) });
			await effect({ task_id: taskId, force: false }, { id: randomUUID(), createdAt: null });
			assert.deepEqual(cleanupCalls, [PLAN_PATH, IMPLEMENT_PATH, REVIEW_PATH], "CleanupWorkspace ran on the machine for each worktree of the task, in the order they were made");
			assert.deepEqual((await admin<{ state: string }[]>`SELECT state FROM workspaces WHERE task_id = ${taskId} ORDER BY created_at, id`).map((row) => row.state), ["cleaned", "cleaned", "cleaned"]);
			assert.equal((await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM workspaces WHERE task_id = ${taskId} AND cleaned_at IS NOT NULL`)[0]!.n, 3);
			await handle.terminate("test ended").catch(() => undefined); // time skipping may have ended it already; the teardown ends any other
		});
	});
});
