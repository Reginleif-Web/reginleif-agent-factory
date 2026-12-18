// TaskWorkflow run outcomes (temporal.md "Run outcomes", "Reviewer and findings"): every typed outcome of the machine run contract
// (contract 2) reaches its handler, and the DB rows (tasks, task_runs, task_events, notifications, task_reviews,
// review_finding_outcomes, task_proposals) show the handler's effect. Real Postgres bench, time-skipping Temporal, fake machine
// activities on queue `machine-m1` that return the scripted outcomes. No wall-clock sleeps: the usage-limit wait is crossed with
// the time-skipping clock (`env.sleep`).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowHandle } from "@temporalio/client";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { CHIEF_ENGINEER_AGENT_KEY } from "../control/activities/run-outcomes.ts";
import { RecordRun } from "../control/activities/record-run.ts";
import { CONTROL_QUEUE, taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { stateQuery } from "../workflows/task.ts";
import type { TaskState } from "../workflows/task-state.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { ActivityError, CollectOutcome, MACHINE_ACTIVITY_NAMES } from "../contracts/machine-activities.ts";
import type { CollectOutcomeValue } from "../contracts/machine-activities.ts";
import { createMachineFakes, type MachineFakes } from "./fakes/machine-activities.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { collected, died, limited, questioned, reviewFail, reviewPass, settled, unclear } from "./fakes/outcomes.ts";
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

const ids = (n: number): string => `29000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const owner = ids(1);
const project = ids(2);
const agent = ids(3);
const reviewer = ids(4);
const chief = ids(5);
const MACHINE = MACHINE_WORKER_ID;
let counter = 100;
const nextId = (): string => ids(counter++);

type Handle = WorkflowHandle;
type Row = { status: string; block_kind: string | null; block_handler: string | null; block_reason: string | null };

const dbRow = async (taskId: string): Promise<Row> => (await migratorClient<Row[]>`SELECT status, block_kind, block_handler, block_reason FROM tasks WHERE id = ${taskId}`)[0]!;

const newTask = async (): Promise<string> => {
	const id = nextId();
	await migratorRepo.tasks.create({ id, projectId: project, title: `outcomes-${id}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
	return id;
};

/** What a test controls about one task: the scripted machine fakes. */
interface Harness {
	taskId: string;
	handle: Handle | null;
	fakes: MachineFakes;
	aborts: Set<AbortController>;
}

/** Every task crosses PLANNING first: its planner run is scripted to succeed with no proposals, so the test's own scripts queue behind it. */
const harness = async (): Promise<Harness> => {
	const fakes = createMachineFakes(MACHINE);
	scriptPlannerRun(fakes);
	return { taskId: await newTask(), handle: null, fakes, aborts: new Set() };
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

const controlActivities = () => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	const SelectAgent: ControlActivities["SelectAgent"] = async () => ({ chosen: { agentId: agent, workerId: MACHINE } }) as Awaited<ReturnType<ControlActivities["SelectAgent"]>>;
	// The review trigger demands another agent and provider than the implementer's; the real router is covered by its own tests.
	const RequestReview = (async () => ({ kind: "reviewer", agentId: reviewer, provider: "reviewer-provider", existingReviewId: null })) as unknown as ControlActivities["RequestReview"];
	return { ...real, SelectAgent, RequestReview };
};

const withWorkers = async <T>(h: Harness, body: () => Promise<T>): Promise<T> => {
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: controlActivities(), enableNonLocalActivities: false,
		// No workflow cache and so no sticky queue: see task-lifecycle.test.ts.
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

/** Polls the `state` query until `done` holds; a bounded count of yields, no clock. */
const until = async (handle: Handle, label: string, done: (state: TaskState) => boolean): Promise<TaskState> => {
	let last: TaskState | null = null;
	for (let round = 0; round < 20000; round += 1) {
		last = await handle.query(stateQuery);
		if (done(last)) return last;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.fail(`${label}: not reached, the last state was ${last?.status} (${JSON.stringify({ block: last?.blockKind })})`);
};

/** Scripts the end of `n` runs (implementer and reviewer runs alike): MonitorExecution reports `exited` n times. */
const monitorExits = (h: Harness, n: number): void => {
	const exited = { outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } } as const;
	h.fakes.MonitorExecution.script(...Array.from({ length: n }, () => exited));
};

/** The outcomes CollectResults returns for the runs in order; the contract validates each. */
const collects = (h: Harness, ...outcomes: CollectOutcomeValue[]): void => {
	h.fakes.CollectResults.script(...outcomes.map((output) => ({ outcome: { kind: "succeed", output } }) as const));
};

const events = async (taskId: string): Promise<string[]> => {
	const rows = await migratorClient<{ event_type: string }[]>`SELECT event_type FROM task_events WHERE task_id = ${taskId} ORDER BY seq`;
	return rows.map((r) => r.event_type).filter((t) => t.startsWith("lifecycle_")).map((t) => t.slice("lifecycle_".length));
};

/** `expected` appears in `actual` in this order (other events may sit between). */
const assertInOrder = (actual: string[], expected: string[]): void => {
	let at = 0;
	for (const type of actual) if (type === expected[at]) at += 1;
	assert.equal(at, expected.length, `events ${JSON.stringify(actual)} hold ${JSON.stringify(expected)} in order`);
};

/** The task's implementation-path runs as sorted "role:status" strings (an error code is appended when the run has one); the planner run is task-planning.test.ts's. */
const runs = async (taskId: string): Promise<string[]> => {
	const rows = await migratorClient<{ role: string; status: string; error_code: string | null }[]>`SELECT role, status, error_code FROM task_runs WHERE task_id = ${taskId} AND role <> 'planner'`;
	return rows.map((r) => `${r.role}:${r.status}${r.error_code === null ? "" : `:${r.error_code}`}`).sort();
};

const notices = async (taskId: string): Promise<{ event_type: string; dedup_key: string; state: string; occurrences: number }[]> =>
	[...(await migratorClient<{ event_type: string; dedup_key: string; state: string; occurrences: number }[]>`SELECT event_type, dedup_key, state, occurrences FROM notifications WHERE task_id = ${taskId} ORDER BY event_type, dedup_key`)];

const outcomeRows = async (taskId: string): Promise<string[]> => {
	const rows = await migratorClient<{ finding_key: string; outcome: string }[]>`SELECT finding_key, outcome FROM review_finding_outcomes WHERE review_id IN (SELECT id FROM task_reviews WHERE task_id = ${taskId})`;
	return rows.map((r) => `${r.finding_key}:${r.outcome}`).sort();
};

const defect = (key: string) => ({ key, kind: "defect" as const, text: `defect ${key}` });
const disputedTechnical = (key: string) => ({ key, answer: "disputed" as const, scope: "technical" as const, reason: "the finding is wrong" });
const accepted = (key: string) => ({ key, answer: "accepted" as const, scope: "technical" as const, reason: "fixed" });

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migratorClient = connectBench(bench.migratorUrl);
	await insertMachineWorker(migratorClient);
	migratorRepo = createRepo(drizzle(migratorClient));
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
	await migratorClient`INSERT INTO owners (id, name) VALUES (${owner}, 'active owner')`;
	// `enabled` has no default (database.md agents): a seeded agent that is meant to act says so.
	await migratorClient`INSERT INTO agents (id, provider, enabled) VALUES (${agent}, 'implementer-provider', true), (${reviewer}, 'reviewer-provider', true)`;
	await migratorRepo.projects.create({ id: project, name: "outcomes-test", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	// Timeouts that no load reaches (tests/temporal/timeouts.ts); the limits fail closed at 0, so they are set: 3 runs a round, 2 rework
	// rounds, a usage-limit wait up to 100 s, the question gate's search budget (the search is unavailable in the bench: the gate fails open).
	await seedTestTimeouts(migratorRepo.settings);
	await migratorRepo.settings.set("attempt.max", 3, null);
	await migratorRepo.settings.set("rework.maxRounds", 2, null);
	await migratorRepo.settings.set("autoFix.max", 0, null);
	// The chief engineer post is assigned to a live enabled agent (the placeholder setting until the position tables of phase 5), so
	// the chief_engineer handler is reachable; the tests of an unassigned or suspended post are in task-planning.test.ts.
	await migratorClient`INSERT INTO agents (id, provider, adapter_type, enabled) VALUES (${chief}, 'chief-provider', 'cli', true)`;
	// The chief engineer counts as available only when routing could run it: an online machine that lists its adapter.
	await migratorClient`INSERT INTO workers (id, name, platform, status, capabilities) VALUES (${randomUUID()}, 'engineer-machine', 'linux', 'online', ${JSON.stringify({ adapters: ["cli"] })}::jsonb)`;
	// Infra retries of a machine activity are bounded at 2 attempts (a bench value: the smallest bound that still retries once), so a
	// scripted HeartbeatTimeout that repeats surfaces as a failed activity instead of being retried until the schedule-to-close ends it.
	await migratorRepo.settings.set("retry.infra.maxAttempts", 2, null);
	await migratorRepo.settings.set(CHIEF_ENGINEER_AGENT_KEY, chief, null);
	await migratorRepo.settings.set("limit.maxWait", 100, null);
	await migratorRepo.settings.set("registry.gateTimeoutMs", 100, null);
	env = await startTimeSkipping();
});

after(async () => {
	await env?.teardown();
	await controlClient?.end();
	await migratorClient?.end();
	await bench?.dispose();
});

/** The usage-limit gate a `limit` run recorded on the harness agent (RecordRun, agent-adapters.md "Limit state is recorded"). */
const agentGate = async (): Promise<{ gateBlocked?: boolean; gateResetAt?: string | null }> =>
	((await migratorClient<{ configuration: { gateBlocked?: boolean; gateResetAt?: string | null } | null }[]>`SELECT configuration FROM agents WHERE id = ${agent}`)[0]!.configuration) ?? {};

describe("RecordRun limit gate", () => {
	afterEach(async () => { await migratorClient`UPDATE agents SET configuration = NULL WHERE id = ${agent}`; });
	const limitRun = (now: Date, limitWaitSeconds: number) =>
		newTask().then((taskId) => RecordRun(drizzle(controlClient), { taskId, executionId: randomUUID(), role: "implementer", agentId: agent, attemptNumber: 1, status: "failed", errorCode: "usage_limit", limitWaitSeconds }, now));
	const NOW = new Date("2030-01-01T00:00:00.000Z");

	test("the gate is merged into configuration: other keys survive, also a concurrent update of another key", async () => {
		await migratorClient`UPDATE agents SET configuration = ${JSON.stringify({ keep: "yes" })}::jsonb WHERE id = ${agent}`;
		await Promise.all([limitRun(NOW, 60), migratorClient`UPDATE agents SET configuration = coalesce(configuration, '{}'::jsonb) || ${JSON.stringify({ other: 7 })}::jsonb WHERE id = ${agent}`]);
		assert.deepEqual(await agentGate(), { keep: "yes", other: 7, gateBlocked: true, gateResetAt: "2030-01-01T00:01:00.000Z" });
	});

	test("the reset time is now + the wait, and an earlier reset never shortens a later one", async () => {
		await limitRun(NOW, 600);
		await limitRun(NOW, 60);
		assert.equal((await agentGate()).gateResetAt, "2030-01-01T00:10:00.000Z");
		await limitRun(NOW, 900);
		assert.equal((await agentGate()).gateResetAt, "2030-01-01T00:15:00.000Z");
	});
});

describe("typed run outcomes reach their handlers", () => {
	// The agent row is shared by the tests: a gate one of them recorded must not decide the next one's availability checks.
	afterEach(async () => { await migratorClient`UPDATE agents SET configuration = NULL WHERE id = ${agent}`; });

	test("limit with a known reset within limit.maxWait: a usage_limit_wait notice, a durable wait, then a rerun", async () => {
		const h = await harness();
		monitorExits(h, 3);
		collects(h, limited(30), collected(), reviewPass());
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			// The wait is a timer of the workflow: poll the notice (queries do not advance time), then cross the reset.
			let waiting = false;
			for (let round = 0; round < 20000 && !waiting; round += 1) {
				waiting = (await notices(h.taskId)).some((n) => n.event_type === "usage_limit_wait");
				if (!waiting) await new Promise<void>((resolve) => setImmediate(resolve));
			}
			assert.ok(waiting, "the usage_limit_wait notice went out");
			assert.equal((await dbRow(h.taskId)).status, "RUNNING", "the task waits where the run stopped, it is not blocked");
			await env.sleep(31_000);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		const wait = (await notices(h.taskId)).filter((n) => n.event_type === "usage_limit_wait");
		assert.equal(wait.length, 1);
		assert.equal(wait[0]!.dedup_key, `usage_limit_wait:${h.taskId}:implementer:1`);
		assert.equal((await dbRow(h.taskId)).status, "AWAITING_APPROVAL");
		assert.equal((await dbRow(h.taskId)).block_kind, null);
		assert.deepEqual(await runs(h.taskId), ["implementer:failed:usage_limit", "implementer:finished", "reviewer:finished"]);
		assertInOrder(await events(h.taskId), ["usage_limit_elapsed", "run_finished", "review_passed"]);
		const gate = await agentGate();
		assert.equal(gate.gateBlocked, true, "the limit run marked the agent");
		const resetIn = Date.parse(gate.gateResetAt ?? "") - Date.now();
		assert.ok(resetIn > 0 && resetIn <= 30_000, `the gate carries the reset time (now + 30 s), got ${resetIn} ms`);
	});

	for (const [label, waitSeconds] of [["an unknown reset", null], ["a reset beyond limit.maxWait", 500]] as const) {
		test(`limit with ${label}: BLOCKED usage_limit for the chief engineer, no owner notice`, async () => {
			const h = await harness();
			monitorExits(h, 1);
			collects(h, limited(waitSeconds));
			await withWorkers(h, async () => {
				const handle = await startLifecycle(h);
				await until(handle, "blocked", (s) => s.status === "BLOCKED");
			});
			const row = await dbRow(h.taskId);
			assert.equal(row.status, "BLOCKED");
			assert.equal(row.block_kind, "usage_limit");
			assert.equal(row.block_handler, "chief_engineer");
			assert.deepEqual(await runs(h.taskId), ["implementer:failed:usage_limit"]);
			assertInOrder(await events(h.taskId), ["usage_limit"]);
			const gate = await agentGate();
			assert.equal(gate.gateBlocked, true, "the limit run marked the agent");
			// limit.maxWait is 100 s in this suite: an unknown reset clears the gate by itself at now + that setting.
			if (waitSeconds === null) { const resetIn = Date.parse(gate.gateResetAt ?? "") - Date.now(); assert.ok(resetIn > 0 && resetIn <= 100_000, `an unknown reset: the gate clears at now + limit.maxWait, got ${resetIn} ms`); }
			else assert.ok(Date.parse(gate.gateResetAt ?? "") > Date.now() + 400_000, "the gate carries now + the wait");
			assert.deepEqual(await notices(h.taskId), [], "a chief-engineer block raises no owner notice and no wait notice");
		});
	}

	test("question: through the question gate to BLOCKED agent_question for the chief engineer, no task_blocked notice (the owner decision of 1 Dec)", async () => {
		const h = await harness();
		monitorExits(h, 1);
		collects(h, questioned());
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "blocked", (s) => s.status === "BLOCKED");
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.block_kind, "agent_question");
		assert.equal(row.block_handler, "chief_engineer");
		const blocked = (await notices(h.taskId)).filter((n) => n.event_type === "task_blocked");
		assert.equal(blocked.length, 0, "the owner is told of the engineer's answer later (engineer_decision), not of the question");
		assert.deepEqual(await runs(h.taskId), ["implementer:finished"]);
		assertInOrder(await events(h.taskId), ["agent_question"]);
	});

	test("died: the retry class starts a new attempt, the dead run is recorded as died", async () => {
		const h = await harness();
		monitorExits(h, 3);
		collects(h, died(), collected(), reviewPass());
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		assert.equal((await dbRow(h.taskId)).status, "AWAITING_APPROVAL");
		assert.deepEqual(await runs(h.taskId), ["implementer:died", "implementer:finished", "reviewer:finished"]);
		assertInOrder(await events(h.taskId), ["run_lost", "run_finished", "review_passed"]);
	});

	test("died on every attempt of the round: BLOCKED execution for the chief engineer", async () => {
		const h = await harness();
		monitorExits(h, 3);
		collects(h, died(), died(), died());
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "blocked", (s) => s.status === "BLOCKED");
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.block_kind, "execution");
		assert.equal(row.block_handler, "chief_engineer");
		assert.deepEqual(await runs(h.taskId), ["implementer:died", "implementer:died", "implementer:died"]);
		assertInOrder(await events(h.taskId), ["run_lost", "run_lost", "attempts_exhausted"]);
	});

	// D16: an unclear run is never run twice; InspectWorkspace (read-only) decides. The fake's sample inspection is a clean tree at
	// head `abc123`, the same commit PrepareWorkspace's sample starts from, so "nothing was committed".
	const unclearBlocks = async (inspection: { outcome: { kind: "succeed"; output: { clean: boolean; head: string } } } | null, // null: the inspection fails
 expected: { clean: boolean | null; head: string | null; inspected: boolean }): Promise<void> => {
		const h = await harness();
		monitorExits(h, 1);
		collects(h, unclear("the worker lost the report"));
		if (inspection !== null) h.fakes.InspectWorkspace.script(inspection);
		else {
			// HeartbeatTimeout is the only error the contract allows and it is an infra failure: Temporal retries it, up to retry.infra.maxAttempts (2).
			const silent = { outcome: { kind: "fail", error: "HeartbeatTimeout", message: "the inspection stopped answering" } } as const;
			h.fakes.InspectWorkspace.script(silent, silent);
		}
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "blocked", (s) => s.status === "BLOCKED");
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.block_kind, "execution");
		assert.equal(row.block_handler, "chief_engineer");
		assert.match(row.block_reason ?? "", /^run outcome unclear: the worker lost the report \(/);
		assert.deepEqual(await runs(h.taskId), ["implementer:unclear"]);
		assertInOrder(await events(h.taskId), ["run_unclear"]);
		const payload = (await migratorClient<{ payload: Record<string, unknown> }[]>`SELECT payload FROM task_events WHERE task_id = ${h.taskId} AND event_type = 'lifecycle_run_unclear'`)[0]!.payload;
		assert.equal(payload.inspected, expected.inspected);
		assert.equal(payload.clean, expected.clean);
		assert.equal(payload.head, expected.head);
		assert.equal(h.fakes.InspectWorkspace.calls().length, inspection === null ? 2 : 1, "one inspection (a failing one retried once by Temporal), no second run");
		assert.equal(h.fakes.StartAgentExecution.calls().length, 2, "planner and implementer: the unclear run was not run again");
	};

	test("unclear with nothing committed (the head is the base commit): BLOCKED execution, without a retry", async () => {
		await unclearBlocks({ outcome: { kind: "succeed", output: { clean: true, head: "abc123" } } }, { inspected: true, clean: true, head: "abc123" });
	});

	test("unclear with a dirty tree: BLOCKED execution, the half-done work is not taken as finished", async () => {
		await unclearBlocks({ outcome: { kind: "succeed", output: { clean: false, head: "def456" } } }, { inspected: true, clean: false, head: "def456" });
	});

	test("unclear when the inspection itself fails: BLOCKED execution, the failure counts as not inspected", async () => {
		await unclearBlocks(null, { inspected: false, clean: null, head: null });
	});

	test("unclear with a clean tree whose head moved past the base commit: the run is settled and the task goes on to verification", async () => {
		const h = await harness();
		monitorExits(h, 2);
		collects(h, unclear("the worker lost the report"), reviewPass());
		h.fakes.InspectWorkspace.script({ outcome: { kind: "succeed", output: { clean: true, head: "def456" } } });
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		assert.equal((await dbRow(h.taskId)).block_kind, null);
		assertInOrder(await events(h.taskId), ["run_unclear_settled", "review_passed"]);
		// Two inspections: the unclear run's own, and the one that reads the implementer's head for the review's detached worktree
		// (agent-adapters.md, "A read-only role (`review`, `settle`) has its own worktree": the workflow names the head in `baseRef`).
		assert.equal(h.fakes.InspectWorkspace.calls().length, 2);
		assert.equal(h.fakes.StartAgentExecution.calls().length, 3, "planner, implementer, reviewer: the unclear run was not run again");
	});
});

describe("review findings and the settling reviewer", () => {
	test("a disputed technical defect is settled by one reviewer run; dismissed, the task goes on to a passing review; other findings become proposals", async () => {
		const h = await harness();
		monitorExits(h, 5);
		collects(h,
			collected(),
			reviewFail([defect("d1"), { key: "s1", kind: "suggestion", text: "rename the helper" }, { key: "r1", kind: "requirement_change", text: "the limit should be configurable" }]),
			collected({ findingAnswers: [disputedTechnical("d1")] }),
			settled([{ key: "d1", outcome: "dismissed", reason: "the code does what the requirement says" }]),
			reviewPass(),
		);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		assert.equal((await dbRow(h.taskId)).status, "AWAITING_APPROVAL");
		assert.deepEqual(await runs(h.taskId), ["implementer:finished", "implementer:finished", "reviewer:finished", "reviewer:finished", "reviewer:finished"]);

		const reviews = await migratorClient<{ verdict: string | null; settling: boolean }[]>`SELECT verdict, disputes_review_id IS NOT NULL AS settling FROM task_reviews WHERE task_id = ${h.taskId}`;
		assert.equal(reviews.length, 3, "the failing review, the settling review and the passing review");
		assert.equal(reviews.filter((r) => r.settling).length, 1, "exactly one review settles a dispute");
		assert.deepEqual(reviews.filter((r) => !r.settling).map((r) => r.verdict).sort(), ["fail", "pass"]);
		const outcomes = await outcomeRows(h.taskId);
		assert.ok(outcomes.includes("d1:disputed") && outcomes.includes("d1:dismissed"), `the answer and the verdict are recorded: ${JSON.stringify(outcomes)}`);
		const proposals = await migratorClient<{ kind: string; state: string }[]>`SELECT kind, state FROM task_proposals WHERE task_id = ${h.taskId}`;
		assert.deepEqual(proposals.map((p) => `${p.kind}:${p.state}`).sort(), ["requirement_change:open", "suggestion:open"]);
		assertInOrder(await events(h.taskId), ["review_started", "rework_required", "run_finished", "review_passed"]);
	});

	test("a confirmed settlement sends the task to REWORK_REQUIRED and the next round passes", async () => {
		const h = await harness();
		monitorExits(h, 6);
		collects(h,
			collected(),
			reviewFail([defect("d1")]),
			collected({ findingAnswers: [disputedTechnical("d1")] }),
			settled([{ key: "d1", outcome: "confirmed", reason: "the defect is real" }]),
			collected(),
			reviewPass(),
		);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		const outcomes = await outcomeRows(h.taskId);
		assert.ok(outcomes.includes("d1:disputed") && outcomes.includes("d1:confirmed"), JSON.stringify(outcomes));
		const kinds = await events(h.taskId);
		assert.equal(kinds.filter((t) => t === "rework_required").length, 2, "one rework for the failing review, one for the confirmed defect");
		assertInOrder(kinds, ["rework_required", "rework_required", "run_finished", "review_passed"]);
	});

	test("defects accepted every round: after rework.maxRounds the task is BLOCKED rework_limit for the chief engineer", async () => {
		const h = await harness();
		monitorExits(h, 6);
		collects(h,
			collected(), reviewFail([defect("d1")]),
			collected({ findingAnswers: [accepted("d1")] }), reviewFail([defect("d2")]),
			collected({ findingAnswers: [accepted("d2")] }), reviewFail([defect("d3")]),
		);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "blocked", (s) => s.status === "BLOCKED");
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.block_kind, "rework_limit");
		assert.equal(row.block_handler, "chief_engineer");
		assert.deepEqual((await outcomeRows(h.taskId)).filter((o) => o.endsWith(":accepted")), ["d1:accepted", "d2:accepted"]);
		assertInOrder(await events(h.taskId), ["rework_required", "rework_required", "rework_limit"]);
	});

	test("a dispute about the requirements goes to BLOCKED scope for the chief engineer, no settling run", async () => {
		const h = await harness();
		monitorExits(h, 3);
		collects(h,
			collected(),
			reviewFail([defect("d1")]),
			collected({ findingAnswers: [{ key: "d1", answer: "disputed", scope: "requirements", reason: "the requirement contradicts itself" }] }),
		);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "blocked", (s) => s.status === "BLOCKED");
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.block_kind, "scope");
		assert.equal(row.block_handler, "chief_engineer");
		assert.ok((await outcomeRows(h.taskId)).includes("d1:owner"));
		assert.equal((await notices(h.taskId)).filter((n) => n.event_type === "task_blocked").length, 0);
		assert.deepEqual((await runs(h.taskId)).filter((r) => r.startsWith("reviewer:")), ["reviewer:finished"], "only the first review ran");
		assertInOrder(await events(h.taskId), ["rework_required", "finding_disputed"]);
	});
});

describe("the contract refuses an unknown outcome", () => {
	test("an outcome of an unknown status or with missing fields fails validation, also when scripted into the fake", async () => {
		const bogus = { status: "bogus", reason: "x" };
		assert.throws(() => CollectOutcome.parse(bogus));
		assert.throws(() => CollectOutcome.parse({ status: "question", question: "no ids" }));
		assert.throws(() => CollectOutcome.parse({ status: "review", verdict: "maybe", findings: [] }));
		const h = await harness();
		assert.throws(() => h.fakes.CollectResults.script({ outcome: { kind: "succeed", output: bogus } } as never));
	});
});
