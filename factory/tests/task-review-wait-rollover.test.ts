// A task that waits for a reviewer's (or settler's) place is a parked wait like `assign` and `plan`: the run rolls over (Continue-As-New) while
// it waits, so any number of wakes never grows one history toward the server's limit (temporal.md "Continue-As-New", "Reviewer (D20)").
// Every wake costs a signal, a workflow task and a RequestReview call. The test server does not enforce the 51,200-event limit, so the settings
// bound `history.maxEvents` stands in for it. Real Postgres, time-skipping Temporal, the production workflow, the REAL RequestReview; the machine
// activities are fakes. The first test can also save the history of the first run (`SAVE_REVIEW_WAIT_HISTORY=<file>`): that is how
// tests/replay/recorded/review-wait-unparked.json was recorded, on the code before the patch `review-wait-parked`.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowHandle } from "@temporalio/client";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { createOutboxRelay, type RelayRepo } from "../control/outbox-relay.ts";
import { CONTROL_QUEUE, createWorkflowClient, taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { HISTORY_MAX_EVENTS_KEY, wakeSignal } from "../workflows/task.ts";
import { connectBench, createDatabaseBench, jsonb } from "./database-bench.ts";
import { ActivityError, MACHINE_ACTIVITY_NAMES, type CollectOutcomeValue } from "../contracts/machine-activities.ts";
import { collected, reviewFail, reviewPass, settled } from "./fakes/outcomes.ts";
import { createMachineFakes, type MachineFakes } from "./fakes/machine-activities.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { startTimeSkipping } from "./temporal/bench.ts";
import { TEST_WORKFLOW_TASK_TIMEOUT_SECONDS, seedTestTimeouts } from "./temporal/timeouts.ts";
import { controlBundle } from "./temporal/task-stub.ts";
import { MACHINE_WORKER_ID, insertMachineWorker } from "./fakes/machine-worker.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let migratorClient: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof connectBench>;
let migratorRepo: Repo;
let controlRepo: Repo;
let env: TestWorkflowEnvironment;

const ids = (n: number): string => `2d000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const project = ids(2);
const agent = ids(3);
/** The only reviewer: a Codex agent, which the machine runs one job of at a time. */
const codexReviewer = ids(4);
const MACHINE = MACHINE_WORKER_ID;
let counter = 100;
const nextId = (): string => ids(counter++);

/** The stand-in for the server's limit (events of one run). Source: any value below the cost of WAKES wakes, which is at least 5 events each. */
const MAX_EVENTS = 60;
/**
 * The settler waits after the run was collected: a run that restarts there repeats the monitor, the collect and the answers (about 50 events), so
 * its bound is higher than the reviewer's, else every wake would roll over and the test would pay a restart per wake.
 */
const SETTLER_MAX_EVENTS = 150;
/** Wakes of the waiting task: each costs at least 5 events (signal, workflow task, RequestReview), so the old code reaches about 5 x WAKES events. */
const WAKES = 40;
/** What one run may reach: the bound, plus the events of the step that parks (a wake, its check) and slack for the start of the run. */
const RUN_SLACK = 60;
const DOOMED = ["BLOCKED", "FAILED", "CANCELLED", "REJECTED"];

const dbStatus = async (taskId: string): Promise<string> => (await migratorClient<{ status: string }[]>`SELECT status FROM tasks WHERE id = ${taskId}`)[0]!.status;
const lookOf = async (taskId: string): Promise<string> => {
	const row = (await migratorClient<{ status: string; block_kind: string | null; block_reason: string | null }[]>`SELECT status, block_kind, block_reason FROM tasks WHERE id = ${taskId}`)[0]!;
	return `status ${row.status}${row.block_kind === null ? "" : ` ${row.block_kind} (${row.block_reason})`}`;
};
const untilRow = async (label: string, taskId: string, done: () => Promise<boolean>): Promise<void> => {
	for (let round = 0; round < 300000; round += 1) {
		if (await done()) return;
		if (DOOMED.includes(await dbStatus(taskId))) assert.fail(`${label}: the task ended instead (${await lookOf(taskId)})`);
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.fail(`${label}: not reached (${await lookOf(taskId)})`);
};
const noticeSent = (taskId: string, who: "review" | "settle") => async (): Promise<boolean> =>
	(await migratorClient`SELECT 1 FROM notifications WHERE task_id = ${taskId} AND dedup_key = ${`no_eligible_agent:${taskId}:${who}`}`).length > 0;

const newTask = async (): Promise<string> => {
	const id = nextId();
	await migratorRepo.tasks.create({ id, projectId: project, title: `review-wait-${id}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
	return id;
};

/** Another task's Codex job: holds the machine's one Codex place. */
const codexJob = async (): Promise<string> => {
	const id = nextId();
	await migratorClient`INSERT INTO tasks(id, project_id, title, status, origin_type, depth, workflow_id, current_revision) VALUES (${id}, ${project}, 'other-codex-job', 'RUNNING', 'owner', 0, ${`task-${id}`}, 1)`;
	await migratorClient`INSERT INTO capacity_claims(id, decision_key, task_id, project_id, agent_id, worker_id, exclusive_key) VALUES (${randomUUID()}, ${`test:${id}`}, ${id}, ${project}, ${codexReviewer}, ${MACHINE}, ${`codex@${MACHINE}`})`;
	await migratorClient`INSERT INTO task_runs(id, task_id, role, agent_id, worker_id, execution_id, status, attempt_number) VALUES (${randomUUID()}, ${id}, 'implementer', ${codexReviewer}, ${MACHINE}, ${randomUUID()}, 'running', 1)`;
	return id;
};
const jobEnds = async (taskId: string): Promise<void> => {
	await migratorClient`UPDATE tasks SET status = 'PAUSED', resume_to = 'RUNNING' WHERE id = ${taskId}`;
	await migratorClient`UPDATE task_runs SET status = 'finished' WHERE task_id = ${taskId}`;
};

interface Harness {
	taskId: string;
	handle: WorkflowHandle | null;
	fakes: MachineFakes;
	aborts: Set<AbortController>;
	/** Calls of the real RequestReview for this task: one per wake of the waiting task, plus the first check. */
	requests: number;
	/** The execution id of the implementer's second run, whose monitor and report stay the same however often the workflow restarts at it (the settler test). */
	disputeRun: string | null;
	implementStarts: number;
	dispute: CollectOutcomeValue | null;
}

const harness = async (): Promise<Harness> => {
	const fakes = createMachineFakes(MACHINE);
	scriptPlannerRun(fakes);
	return { taskId: await newTask(), handle: null, fakes, aborts: new Set(), requests: 0, disputeRun: null, implementStarts: 0, dispute: null };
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
				const { executionId, agentId, role } = input as { executionId: string; agentId: string; role: string };
				if (name === "StartAgentExecution") {
					if (role === "implement") {
						h.implementStarts += 1;
						if (h.dispute !== null && h.implementStarts === 2) h.disputeRun = executionId;
					}
					const codex = (await migratorClient`SELECT 1 FROM agents WHERE id = ${agentId} AND adapter_type = 'codex'`).length > 0;
					const live = codex ? await migratorClient`SELECT r.execution_id FROM task_runs r JOIN agents a ON a.id = r.agent_id WHERE a.adapter_type = 'codex' AND r.worker_id = ${MACHINE} AND r.status NOT IN ('finished', 'failed', 'died', 'cancelled') AND r.execution_id <> ${executionId}` : [];
					if (live.length > 0) throw new ActivityError("HeartbeatTimeout", `codex busy: ${String(live[0]!.execution_id)} has not ended`);
				}
				// A run that already ended answers the same again: the workflow asks after each restart (Continue-As-New) and a script would be spent.
				if (h.disputeRun !== null && executionId === h.disputeRun && name === "MonitorExecution") return { state: "exited", logOffset: 0 };
				if (h.disputeRun !== null && executionId === h.disputeRun && name === "CollectResults") return h.dispute;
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
	const SelectAgent: ControlActivities["SelectAgent"] = async () =>
		({ chosen: { agentId: agent, workerId: MACHINE } }) as Awaited<ReturnType<ControlActivities["SelectAgent"]>>;
	const RequestReview: ControlActivities["RequestReview"] = async (input) => {
		const answer = await real.RequestReview(input);
		if (input.taskId === h.taskId) h.requests += 1;
		return answer;
	};
	return { ...real, SelectAgent, RequestReview };
};

const withWorkers = async <T>(h: Harness, body: () => Promise<T>): Promise<T> => {
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: controlActivities(h), enableNonLocalActivities: false, maxCachedWorkflows: 0,
	});
	const machine = await Worker.create({ connection: env.nativeConnection, taskQueue: h.fakes.PrepareWorkspace.queue!, activities: machineActivities(h) });
	try {
		return await control.runUntil(machine.runUntil(body()));
	} finally {
		for (const abort of h.aborts) abort.abort(new Error("test ended"));
	}
};

const startLifecycle = async (h: Harness): Promise<WorkflowHandle> => {
	h.handle = await env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(h.taskId), args: [{ taskId: h.taskId }], workflowTaskTimeout: `${TEST_WORKFLOW_TASK_TIMEOUT_SECONDS} seconds` });
	return h.handle;
};
const relayOf = () => createOutboxRelay({ repo: controlRepo as unknown as RelayRepo, workflows: createWorkflowClient(env.client), owner: "review-wait-relay" });

const monitorExits = (h: Harness, times: number): void => {
	for (let i = 0; i < times; i += 1) h.fakes.MonitorExecution.script({ outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } });
};
const collects = (h: Harness, ...outcomes: CollectOutcomeValue[]): void => {
	for (const output of outcomes) h.fakes.CollectResults.script({ outcome: { kind: "succeed", output } });
};

/** Wakes the waiting task WAKES times, each one answered by its own RequestReview call before the next; the runs seen and the longest history come back. */
const wakeMany = async (h: Harness, handle: WorkflowHandle): Promise<{ runs: Set<string>; peak: number }> => {
	const runs = new Set<string>();
	let peak = 0;
	for (let i = 0; i < WAKES; i += 1) {
		const before = h.requests;
		const started = await handle.describe();
		await handle.signal(wakeSignal);
		// A wake costs the signal, a workflow task and the call's marker: the next wake is sent once the run has recorded them (or has rolled
		// over). A signal sent while a workflow task is still completing is refused by the server together with the task's commands, which would
		// make every roll-over fail here: wakes come one at a time, as the relay delivers them.
		let described = started;
		for (let round = 0; ; round += 1) {
			assert.ok(round < 300000, `wake ${i}: the run did not take it in (${await lookOf(h.taskId)}; ${h.requests - before} calls)`);
			described = await handle.describe();
			if (described.runId !== started.runId || described.historyLength >= started.historyLength + 5) break;
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		runs.add(described.runId);
		peak = Math.max(peak, described.historyLength);
	}
	return { runs, peak };
};

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migratorClient = connectBench(bench.migratorUrl);
	await insertMachineWorker(migratorClient);
	migratorRepo = createRepo(drizzle(migratorClient));
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
	const roles = (names: string[]): string => jsonb({ roles: names });
	await migratorClient`INSERT INTO agents (id, name, provider, adapter_type, capabilities, enabled) VALUES (${agent}, 'implementer', 'provA', 'cli', ${roles(["implementer"])}::text::jsonb, true)`;
	await migratorClient`INSERT INTO agents (id, name, provider, adapter_type, capabilities, enabled) VALUES (${codexReviewer}, 'codex-reviewer', 'provB', 'codex', ${roles(["implementer", "reviewer"])}::text::jsonb, true)`;
	await migratorRepo.projects.create({ id: project, name: "review-wait-test", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	await seedTestTimeouts(migratorRepo.settings);
	await migratorRepo.settings.set("attempt.max", 3, null);
	await migratorRepo.settings.set("rework.maxRounds", 2, null);
	await migratorRepo.settings.set("autoFix.max", 0, null);
	await migratorRepo.settings.set("retry.infra.maxAttempts", 2, null);
	env = await startTimeSkipping();
});

after(async () => {
	await env?.teardown();
	await controlClient?.end();
	await migratorClient?.end();
	await bench?.dispose();
});

describe("a task that waits for a place across many wakes rolls over instead of growing one history", () => {
	test("the reviewer wait: continues as new while it waits, stays bounded, and the review runs once a place frees", async () => {
		const job = await codexJob();
		const h = await harness();
		await migratorRepo.settings.set(HISTORY_MAX_EVENTS_KEY, MAX_EVENTS, null);
		monitorExits(h, 2);
		collects(h, collected(), reviewPass());
		let first = "";
		const seen = await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			first = (await handle.describe()).runId;
			await untilRow("the review waits", h.taskId, noticeSent(h.taskId, "review"));
			assert.equal(await dbStatus(h.taskId), "VERIFYING");
			const woken = await wakeMany(h, handle);
			await jobEnds(job);
			await relayOf().pressOnce();
			await untilRow("the review ran", h.taskId, async () => (await dbStatus(h.taskId)) === "AWAITING_APPROVAL");
			await handle.terminate("test done");
			return woken;
		});
		const save = process.env.SAVE_REVIEW_WAIT_HISTORY;
		if (save !== undefined && save !== "") {
			// The SDK stamps each task event with `<pid>@<host>`, and failures carry stack traces with local paths: neither is read by replay.
			const history = await env.client.workflow.getHandle(taskWorkflowId(h.taskId), first).fetchHistory();
			writeFileSync(save, JSON.stringify(JSON.parse(historyToJSON(history).replace(/"identity":\s*"[^"]*"/g, '"identity": "replay-bench"').replace(/"stackTrace":\s*"(?:[^"\\]|\\.)*"/g, '"stackTrace": ""'))));
		}
		assert.ok(seen.runs.size > 1, `the run continued as new while it waited (${seen.runs.size} run seen over ${WAKES} wakes, longest ${seen.peak} events)`);
		assert.ok(seen.peak <= MAX_EVENTS + RUN_SLACK, `a run reached ${seen.peak} events, expected at most ${MAX_EVENTS + RUN_SLACK}`);
		assert.deepEqual((h.fakes.StartAgentExecution.calls() as { role: string }[]).map((s) => s.role), ["plan", "implement", "review"]);
		assert.equal(await dbStatus(h.taskId), "AWAITING_APPROVAL", "never BLOCKED while it waited");
	});

	test("the settler wait: the same, the task waiting in RUNNING with its dispute collected", async () => {
		const defect = { key: "d1", kind: "defect" as const, text: "defect d1" };
		const h = await harness();
		await migratorRepo.settings.set(HISTORY_MAX_EVENTS_KEY, SETTLER_MAX_EVENTS, null);
		h.dispute = collected({ findingAnswers: [{ key: "d1", answer: "disputed", scope: "technical", reason: "the finding is wrong" }] });
		let job = "";
		monitorExits(h, 4);
		collects(h, collected(), reviewFail([defect]), settled([{ key: "d1", outcome: "dismissed", reason: "the code does what the requirement says" }]), reviewPass());
		const seen = await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			// The job is placed once the second implementer run has started: the review before it met a free machine.
			await untilRow("the second implementer run starts", h.taskId, async () => h.disputeRun !== null);
			job = await codexJob();
			await untilRow("the settler waits", h.taskId, noticeSent(h.taskId, "settle"));
			assert.equal(await dbStatus(h.taskId), "RUNNING");
			const woken = await wakeMany(h, handle);
			await jobEnds(job);
			await relayOf().pressOnce();
			await untilRow("the dispute is settled and the task is through", h.taskId, async () => (await dbStatus(h.taskId)) === "AWAITING_APPROVAL");
			await handle.terminate("test done");
			return woken;
		});
		assert.ok(seen.runs.size > 1, `the run continued as new while it waited (${seen.runs.size} run seen over ${WAKES} wakes)`);
		assert.ok(seen.peak <= SETTLER_MAX_EVENTS + RUN_SLACK, `a run reached ${seen.peak} events, expected at most ${SETTLER_MAX_EVENTS + RUN_SLACK}`);
		assert.ok((await migratorClient<{ decision_key: string }[]>`SELECT decision_key FROM capacity_claims WHERE task_id = ${h.taskId}`).some((r) => r.decision_key.startsWith("settle:")), "the settler took its place");
	});
});
