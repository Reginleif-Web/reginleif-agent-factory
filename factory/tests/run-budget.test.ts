// Run-level token and cost budgets in the TaskWorkflow (spec 17; temporal.md "Run budgets"). The owner's decision: when a run exhausts the
// budget, the run is stopped, the task is PAUSED, and the owner gets exactly one notice; the owner decides what next (resume, with more
// budget or without, cancel) through the ordinary pause and resume. A subscription agent has no price: no cost is counted or shown for it.
// Real Postgres bench and the real SelectAgent and RecordRun, time-skipping Temporal, fake machine activities. No wall-clock sleeps.
// The numbers are arbitrary fixtures chosen for their order; none is a product default.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import { stateQuery } from "../workflows/task.ts";
import type { TaskState } from "../workflows/task-state.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { ActivityError, MACHINE_ACTIVITY_NAMES, SAMPLE_USAGE, type CollectOutcomeValue, type RunUsageValue } from "../contracts/machine-activities.ts";
import { createMachineFakes, type MachineFakes } from "./fakes/machine-activities.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { collected, planned, reviewPass } from "./fakes/outcomes.ts";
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

const ids = (n: number): string => `2b000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const owner = ids(1);
/** An agent that declares a price per run (`capabilities.cost`), and a subscription agent that declares none. */
const priced = ids(3);
const subscription = ids(4);
const reviewer = ids(5);
const MACHINE = MACHINE_WORKER_ID;
let counter = 100;
const nextId = (): string => ids(counter++);

type Handle = WorkflowHandle;

/** A planner run's usage with the tokens the provider reported (SAMPLE_USAGE: 1000 in, 200 out, no cost) or without them. */
const PLANNER_TOKENS = 1200;
const usageOf = (over: Partial<RunUsageValue>): RunUsageValue => ({ ...SAMPLE_USAGE, ...over });
const withUsage = (outcome: CollectOutcomeValue, usage: RunUsageValue): CollectOutcomeValue => ({ ...outcome, usage } as CollectOutcomeValue);
const unmeasured: RunUsageValue = { source: "estimated", provider: "test", model: "test-model", startedAt: null, endedAt: null, wallSeconds: 60 };

interface Scenario { taskId: string; projectId: string; policyId: string | null }
/** A project with its own execution policy (the budget is the policy's `max_tokens` and `max_cost`; null leaves it unset) and one task in it; only `agent` may be routed to. */
const scenario = async (limits: { maxTokens?: number; maxCost?: string } | null, agent: string): Promise<Scenario> => {
	const projectId = nextId();
	await migratorRepo.projects.create({ id: projectId, name: `budget-${projectId}`, repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	const policyId = limits === null ? null : nextId();
	if (policyId !== null) await migratorRepo.policies.create({ id: policyId, projectId, allowedCommands: ["node"], autoAcceptLowRisk: false, ...limits });
	await migratorClient`UPDATE agents SET enabled = (id = ${agent}) WHERE id IN (${priced}, ${subscription})`;
	const taskId = nextId();
	await migratorRepo.tasks.create({ id: taskId, projectId, title: `budget-${taskId}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [], constraints: {} });
	return { taskId, projectId, policyId };
};

const seedDecision = async (taskId: string, kind: "resume" | "pause" | "cancel"): Promise<string> => {
	const decisionId = nextId();
	const outboxId = nextId();
	await migratorRepo.decisions.record({
		decision: { id: decisionId, taskId, kind, actorId: owner, channel: "client", idempotencyKey: `key-${decisionId}`, requestHash: "h", deliveryState: "recorded", outboxId, revisionNumber: null, payload: {} },
		outbox: { id: outboxId, kind: "deliver_decision", taskId, decisionId, payload: { decision_id: decisionId }, state: "pending", attempts: 0 },
	});
	return decisionId;
};

interface Harness { taskId: string; handle: Handle | null; fakes: MachineFakes; aborts: Set<AbortController>; noticeFailsOnce: boolean }

const harness = async (s: Scenario, plannerOutcome: CollectOutcomeValue | null = withUsage(planned(), SAMPLE_USAGE)): Promise<Harness> => {
	const fakes = createMachineFakes(MACHINE);
	// null: the test scripts the planner's run itself.
	if (plannerOutcome !== null) scriptPlannerRun(fakes, plannerOutcome);
	return { taskId: s.taskId, handle: null, fakes, aborts: new Set(), noticeFailsOnce: false };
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

/** The real activities (the real router and run record), with the review pick stubbed as in the other lifecycle suites. A `noticeFailsOnce` harness runs the first notice, then fails it: the retry runs it again. */
const controlActivities = (h: Harness) => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	const RequestReview = (async () => ({ kind: "reviewer", agentId: reviewer, provider: "reviewer-provider", existingReviewId: null })) as unknown as ControlActivities["RequestReview"];
	const NotifyUser: ControlActivities["NotifyUser"] = async (input) => {
		const result = await real.NotifyUser(input);
		if (h.noticeFailsOnce && input.eventType === "budget_exceeded") {
			h.noticeFailsOnce = false;
			throw ApplicationFailure.retryable("the notice was written, but its result was lost", "DbUnavailable");
		}
		return result;
	};
	return { ...real, RequestReview, NotifyUser };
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
	assert.fail(`${label}: not reached, the last state was ${last?.status}`);
};

const exited = { outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } } as const;
/** The implementer's run ends over budget at its first look, with the usage it had reported. */
const overBudget = (usage: RunUsageValue) => ({ outcome: { kind: "succeed", output: { state: "over_budget", logOffset: 0, usage } } }) as const;

type Row = { status: string; resume_to: string | null };
const dbRow = async (taskId: string): Promise<Row> => (await migratorClient<Row[]>`SELECT status, resume_to FROM tasks WHERE id = ${taskId}`)[0]!;
const notices = async (taskId: string, eventType = "budget_exceeded"): Promise<{ dedup_key: string; occurrences: number; state: string }[]> =>
	[...(await migratorClient<{ dedup_key: string; occurrences: number; state: string }[]>`SELECT dedup_key, occurrences, state FROM notifications WHERE task_id = ${taskId} AND event_type = ${eventType}`)];
const lifecycleEvents = async (taskId: string, type: string): Promise<{ payload: Record<string, unknown> }[]> =>
	[...(await migratorClient<{ payload: Record<string, unknown> }[]>`SELECT payload FROM task_events WHERE task_id = ${taskId} AND event_type = ${`lifecycle_${type}`} ORDER BY seq`)];
const runRows = async (taskId: string): Promise<{ role: string; status: string; error_code: string | null; usage_metrics: Record<string, number> | null; agent_id: string }[]> =>
	[...(await migratorClient<{ role: string; status: string; error_code: string | null; usage_metrics: Record<string, number> | null; agent_id: string }[]>`SELECT role, status, error_code, usage_metrics, agent_id FROM task_runs WHERE task_id = ${taskId} ORDER BY created_at, role`)];
const sideRunsOf = async (handle: Handle): Promise<number> => Object.keys((await handle.query(stateQuery)).sideRuns).length;
const monitorBudgets = (h: Harness): unknown[] => h.fakes.MonitorExecution.calls().map((call) => (call as { budget?: unknown }).budget);
const routedDecisions = async (taskId: string): Promise<{ chosen: unknown; failedFilters: string[]; budget?: { spent: { tokens: number; tokensUnknown: boolean; cost: number; costUnknown: boolean } }; allowance?: unknown }[]> =>
	(await migratorClient<{ payload: never }[]>`SELECT payload FROM task_events WHERE task_id = ${taskId} AND event_type = 'agent_routed' ORDER BY seq`).map((r) => r.payload);

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migratorClient = connectBench(bench.migratorUrl);
	await insertMachineWorker(migratorClient);
	// The real router needs a machine that lists the adapter of the agents.
	await migratorClient`UPDATE workers SET capabilities = ${JSON.stringify({ adapters: ["cli"] })}::jsonb WHERE id = ${MACHINE}`;
	migratorRepo = createRepo(drizzle(migratorClient));
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
	await migratorClient`INSERT INTO owners (id, name) VALUES (${owner}, 'active owner')`;
	await migratorClient`INSERT INTO agents (id, provider, adapter_type, enabled, capabilities) VALUES
		(${priced}, 'priced-provider', 'cli', true, ${JSON.stringify({ cost: 1 })}::jsonb),
		(${subscription}, 'subscription-provider', 'cli', false, ${JSON.stringify({})}::jsonb),
		(${reviewer}, 'reviewer-provider', 'cli', false, ${JSON.stringify({})}::jsonb)`;
	await seedTestTimeouts(migratorRepo.settings);
	await migratorRepo.settings.set("attempt.max", 3, null);
	await migratorRepo.settings.set("rework.maxRounds", 2, null);
	await migratorRepo.settings.set("autoFix.max", 0, null);
	// Infra retries are bounded at 2 attempts (the smallest bound that still retries once): a scripted HeartbeatTimeout is retried once.
	await migratorRepo.settings.set("retry.infra.maxAttempts", 2, null);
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

describe("a run that crosses the budget is stopped, the task is paused, the owner is told once", () => {
	test("tokens: the run is cut at its allowance, also when the monitor call and the notice are retried", async () => {
		const s = await scenario({ maxTokens: 5000 }, priced);
		const h = await harness(s);
		h.noticeFailsOnce = true;
		// The first look of the run fails (retried once by Temporal), the next one finds the run over its allowance.
		h.fakes.PrepareWorkspace.script({ outcome: { kind: "succeed", output: { worktreePath: "/work/impl", baseCommit: "abc123" } } });
		h.fakes.StartAgentExecution.script({ outcome: { kind: "succeed", output: { launchId: "launch-impl" } } });
		h.fakes.MonitorExecution.script({ outcome: { kind: "fail", error: "HeartbeatTimeout" } }, overBudget(usageOf({ tokensIn: 3000, tokensOut: 900 })));
		let paused: TaskState;
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			paused = await until(handle, "paused", (state) => state.status === "PAUSED");
		});
		assert.equal(paused!.resumeTo, "ASSIGNED", "the owner's resume starts the run again");
		assert.deepEqual(await dbRow(h.taskId), { status: "PAUSED", resume_to: "ASSIGNED" });
		// The machine was given what is left of the budget after the planner's run: 5000 less its 1200 tokens.
		// Both calls (the failed one and its retry) carry it; the planner's run was watched on the whole budget, which was still all there.
		const allowance = { tokens: 5000 - PLANNER_TOKENS, cost: null };
		assert.deepEqual(monitorBudgets(h), [{ tokens: 5000, cost: null }, allowance, allowance]);
		assert.equal(h.fakes.StopExecution.executed(), 1, "the run is stopped by the ordinary stop path");
		assert.equal(h.fakes.CollectResults.executed(), 1, "only the planner's run was collected: the stopped one is not");
		const impl = (await runRows(h.taskId)).find((r) => r.role === "implementer")!;
		assert.equal(impl.status, "cancelled");
		assert.equal(impl.error_code, "budget_exceeded");
		assert.deepEqual(impl.usage_metrics, { tokens_in: 3000, tokens_out: 900, wall_seconds: 60 }, "the spend the stop was decided on is recorded; no cost for an agent whose usage carried none");
		const sent = await notices(h.taskId);
		assert.equal(sent.length, 1, "exactly one notice");
		assert.equal(sent[0]!.occurrences, 1, "the retried notice did not raise it again");
		assert.equal((await lifecycleEvents(h.taskId, "run_budget_exhausted")).length, 1);
	});

	test("cost: a priced run over its money allowance is stopped likewise", async () => {
		const s = await scenario({ maxCost: "2.5" }, priced);
		const h = await harness(s);
		h.fakes.MonitorExecution.script(overBudget(usageOf({ tokensIn: 10, tokensOut: 10, costEstimate: 3 })));
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "paused", (state) => state.status === "PAUSED");
		});
		// The planner reported no cost: its cost is unknown, never zero, so the whole 2.5 is the allowance of the run (a lower bound of the spend).
		assert.deepEqual(monitorBudgets(h).filter((b) => b !== undefined), [{ tokens: null, cost: 2.5 }, { tokens: null, cost: 2.5 }], "the planner's run and the implementer's");
		assert.deepEqual(await dbRow(h.taskId), { status: "PAUSED", resume_to: "ASSIGNED" });
		const impl = (await runRows(h.taskId)).find((r) => r.role === "implementer")!;
		assert.equal(impl.usage_metrics?.cost_estimate, 3);
		assert.equal((await notices(h.taskId)).length, 1);
		assert.equal(h.fakes.StopExecution.executed(), 1);
	});

	test("a priced planner run is cut at its allowance too: the run is stopped, the task is paused in PLANNING, one notice; a resume with no more budget is refused before a run", async () => {
		const s = await scenario({ maxTokens: 5000 }, priced);
		const h = await harness(s, null);
		h.fakes.PrepareWorkspace.script({ outcome: { kind: "succeed", output: { worktreePath: "/work/plan", baseCommit: "abc123" } } });
		h.fakes.StartAgentExecution.script({ outcome: { kind: "succeed", output: { launchId: "launch-plan" } } });
		h.fakes.MonitorExecution.script(overBudget(usageOf({ tokensIn: 4800, tokensOut: 400 })));
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			const paused = await until(handle, "paused", (state) => state.status === "PAUSED");
			assert.equal(paused.resumeTo, "PLANNING", "the owner's resume plans again");
			assert.deepEqual(await dbRow(h.taskId), { status: "PAUSED", resume_to: "PLANNING" });
			assert.deepEqual(monitorBudgets(h), [{ tokens: 5000, cost: null }], "the planner's run was watched on the whole budget it was granted");
			assert.ok(h.fakes.StopExecution.executed() >= 1, "the planner's run is stopped by the ordinary stop path");
			assert.equal(h.fakes.CollectResults.executed(), 0, "the stopped run is not collected");
			const planner = (await runRows(h.taskId)).find((r) => r.role === "planner")!;
			assert.equal(planner.status, "cancelled");
			assert.equal(planner.error_code, "budget_exceeded");
			assert.deepEqual(planner.usage_metrics, { tokens_in: 4800, tokens_out: 400, wall_seconds: 60 }, "the spend the stop was decided on is recorded");
			assert.deepEqual((await notices(h.taskId)).map((n) => [n.dedup_key, n.occurrences]), [[`budget_exceeded:${h.taskId}:${s.policyId}`, 1]]);
			const events = await lifecycleEvents(h.taskId, "run_budget_exhausted");
			assert.deepEqual(events.map((e) => e.payload.where), ["plan-run"]);
			assert.equal(await sideRunsOf(handle), 0, "the stopped planner run left the workflow state");

			// Resumed with the budget as it was: the 5200 tokens the run spent exhaust it, so the start is refused and the owner is not told again.
			await sendUpdate(handle as never, "resume", await seedDecision(h.taskId, "resume"));
			for (let round = 0; round < 20000 && (await lifecycleEvents(h.taskId, "run_budget_exhausted")).length < 2; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
			assert.deepEqual((await lifecycleEvents(h.taskId, "run_budget_exhausted")).map((e) => e.payload.where), ["plan-run", "plan"]);
			await until(handle, "paused again", (state) => state.status === "PAUSED");
			assert.equal((await notices(h.taskId)).length, 1);
			assert.equal(h.fakes.StartAgentExecution.executed(), 1, "no second planner run");
		});
	});

	test("a task whose budget is already spent does not start: it is paused before the run, with one notice; the owner resumes", async () => {
		// The planner's 1200 tokens exhaust a budget of 1000: the implementer's run never starts.
		const s = await scenario({ maxTokens: 1000 }, priced);
		const h = await harness(s);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "paused", (state) => state.status === "PAUSED");
			assert.equal(h.fakes.StartAgentExecution.executed(), 1, "only the planner's run started");
			assert.deepEqual(await dbRow(h.taskId), { status: "PAUSED", resume_to: "ASSIGNED" });
			assert.deepEqual((await notices(h.taskId)).map((n) => [n.dedup_key, n.occurrences]), [[`budget_exceeded:${h.taskId}:${s.policyId}`, 1]]);

			// Resumed with the budget as it was: the task is paused again and the owner is not told a second time (one notice per crossing).
			await sendUpdate(handle as never, "resume", await seedDecision(h.taskId, "resume"));
			for (let round = 0; round < 20000 && (await lifecycleEvents(h.taskId, "run_budget_exhausted")).length < 2; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal((await lifecycleEvents(h.taskId, "run_budget_exhausted")).length, 2, "the resume was checked again and refused again");
			await until(handle, "paused again", (state) => state.status === "PAUSED");
			assert.equal((await notices(h.taskId)).length, 1);
			assert.equal(h.fakes.StartAgentExecution.executed(), 1);

			// The owner raises the budget (a new policy version) and resumes: the run starts and the task goes on to its approval.
			await migratorRepo.policies.create({ id: nextId(), projectId: s.projectId, allowedCommands: ["node"], autoAcceptLowRisk: false, maxTokens: 100000 });
			h.fakes.MonitorExecution.script(exited, exited);
			h.fakes.CollectResults.script({ outcome: { kind: "succeed", output: collected() } }, { outcome: { kind: "succeed", output: reviewPass() } });
			await sendUpdate(handle as never, "resume", await seedDecision(h.taskId, "resume"));
			await until(handle, "awaiting approval", (state) => state.status === "AWAITING_APPROVAL");
		});
		assert.equal((await notices(h.taskId)).length, 1, "raising the budget and going on raised no second notice");
	});

	test("the decision stored for the refused start names the filter and the spend", async () => {
		const s = await scenario({ maxTokens: 1000 }, priced);
		const h = await harness(s);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "paused", (state) => state.status === "PAUSED");
		});
		const refused = (await routedDecisions(h.taskId)).filter((d) => d.chosen === null);
		assert.equal(refused.length, 1);
		assert.deepEqual(refused[0]!.failedFilters, ["run_budget"]);
		assert.equal(refused[0]!.budget?.spent.tokens, PLANNER_TOKENS);
	});
});

describe("agents that report no price or no figure", () => {
	test("a subscription agent is limited by wall time and the number of runs, not by tokens or cost: it is not paused and shows no cost", async () => {
		// A budget far below what the runs report: it does not apply to an agent with no price.
		const s = await scenario({ maxTokens: 10, maxCost: "0.01" }, subscription);
		const h = await harness(s, withUsage(planned(), usageOf({ costEstimate: 7 })));
		h.fakes.MonitorExecution.script(exited, exited);
		h.fakes.CollectResults.script({ outcome: { kind: "succeed", output: withUsage(collected(), usageOf({ tokensIn: 9000, tokensOut: 9000, costEstimate: 40, wallSeconds: 321 })) } }, { outcome: { kind: "succeed", output: reviewPass() } });
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (state) => state.status === "AWAITING_APPROVAL");
		});
		assert.deepEqual(monitorBudgets(h).filter((b) => b !== undefined), [], "no allowance reaches the machine");
		assert.equal((await notices(h.taskId)).length, 0);
		const runs = (await runRows(h.taskId)).filter((r) => r.agent_id === subscription);
		assert.ok(runs.length >= 2);
		for (const run of runs) assert.equal(run.usage_metrics === null || !("cost_estimate" in run.usage_metrics), true, "a cost is never shown for an agent with no price");
		const impl = runs.find((r) => r.role === "implementer")!;
		assert.equal(impl.usage_metrics?.wall_seconds, 321, "the wall time is counted");
		assert.equal(impl.usage_metrics?.tokens_in, 9000);
	});

	test("a priced run that reported no tokens is not counted as zero: the spend is reported unknown and the task goes on", async () => {
		const s = await scenario({ maxTokens: 100 }, priced);
		const h = await harness(s, withUsage(planned(), unmeasured));
		h.fakes.MonitorExecution.script(exited, exited);
		h.fakes.CollectResults.script({ outcome: { kind: "succeed", output: withUsage(collected(), unmeasured) } }, { outcome: { kind: "succeed", output: reviewPass() } });
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (state) => state.status === "AWAITING_APPROVAL");
		});
		assert.equal((await notices(h.taskId)).length, 0, "a spend nobody measured is not a crossing");
		const planner = (await runRows(h.taskId)).find((r) => r.role === "planner")!;
		assert.deepEqual(planner.usage_metrics, { wall_seconds: 60 }, "no tokens_in and no tokens_out: the figure is absent, not 0");
		const decisions = await routedDecisions(h.taskId);
		const implementer = decisions.find((d) => d.chosen !== null && d.budget !== undefined && d.budget.spent.tokensUnknown)!;
		assert.ok(implementer, "the decision reports the spend as unknown");
		assert.equal(implementer.budget!.spent.tokens, 0);
		assert.deepEqual(monitorBudgets(h).filter((b) => b !== undefined), [{ tokens: 100, cost: null }, { tokens: 100, cost: null }], "the machine still cuts on what the run itself reports (the planner's run and the implementer's)");
	});
});

describe("a task with no budget set", () => {
	for (const [label, limits] of [["no execution policy", null], ["a policy with no token and no cost limit", {}]] as const) {
		test(`is unaffected: ${label}`, async () => {
			const s = await scenario(limits, priced);
			const h = await harness(s);
			h.fakes.MonitorExecution.script(exited, exited);
			h.fakes.CollectResults.script({ outcome: { kind: "succeed", output: withUsage(collected(), usageOf({ tokensIn: 1e9, tokensOut: 1e9, costEstimate: 1e9 })) } }, { outcome: { kind: "succeed", output: reviewPass() } });
			await withWorkers(h, async () => {
				const handle = await startLifecycle(h);
				await until(handle, "awaiting approval", (state) => state.status === "AWAITING_APPROVAL");
			});
			assert.deepEqual(monitorBudgets(h).filter((b) => b !== undefined), []);
			assert.equal((await notices(h.taskId)).length, 0);
			for (const decision of await routedDecisions(h.taskId)) {
				assert.equal(decision.budget, undefined, "no budget is stored when none is set");
				assert.equal(decision.allowance, undefined);
			}
		});
	}
});
