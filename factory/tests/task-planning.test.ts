// TaskWorkflow PLANNING (temporal.md "Planning"): every task crosses PLANNING first. The planner is a first-class run (role `plan`, a
// side run with its own stable id); its decomposition proposals go through CreateChildTasks (D19) with the child limits of the
// task's project policy, and its outcome decides the next state: READY, BLOCKED `scope` for proposals outside the requirements, a
// counted retry, or BLOCKED `execution` when the planner's attempts are spent. Also here: the chief engineer's availability read from
// data (ChooseBlockHandler). Real Postgres bench, time-skipping Temporal, fake machine activities on queue `machine-m1`.
//
// What stays in the harness only: the workflow never records run usage (RecordRun has no usage input and the collect report carries
// none), so in production a decomposition proposal that passes the earlier checks stays open as `budget_unmeasured` until the adapters
// report usage. Tests that need children measure the planner run in the harness (`measure`), one test leaves it unmeasured.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { childId } from "../control/activities/create-child-tasks.ts";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowHandle } from "@temporalio/client";
import { createControlActivities, type ControlActivities } from "../control/activities/index.ts";
import { ChooseBlockHandler, type ChooseBlockHandlerInput } from "../control/activities/block-handler.ts";
import { CHIEF_ENGINEER_AGENT_KEY, ReadBlockFacts } from "../control/activities/run-outcomes.ts";
import { createOutboxRelay, type RelayRepo } from "../control/outbox-relay.ts";
import { CONTROL_QUEUE, createWorkflowClient, taskWorkflowId } from "../control/workflow-client.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { stateQuery, wakeSignal } from "../workflows/task.ts";
import type { TaskState } from "../workflows/task-state.ts";
import { connectBench, createDatabaseBench, jsonb } from "./database-bench.ts";
import { ActivityError, MACHINE_ACTIVITY_NAMES } from "../contracts/machine-activities.ts";
import type { CollectOutcomeValue } from "../contracts/machine-activities.ts";
import { createMachineFakes, type MachineFakes } from "./fakes/machine-activities.ts";
import { scriptPlannerRun } from "./fakes/planner.ts";
import { collected, died, planned, reviewPass } from "./fakes/outcomes.ts";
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

const ids = (n: number): string => `2a000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const owner = ids(1);
const defaultProject = ids(2);
const agent = ids(3);
const reviewer = ids(4);
const chief = ids(5);
const engineerWorker = randomUUID();
const MACHINE = MACHINE_WORKER_ID;
let counter = 100;
const nextId = (): string => ids(counter++);

type Handle = WorkflowHandle;
type Row = { status: string; block_kind: string | null; block_handler: string | null; block_reason: string | null };

const dbRow = async (taskId: string): Promise<Row> => (await migratorClient<Row[]>`SELECT status, block_kind, block_handler, block_reason FROM tasks WHERE id = ${taskId}`)[0]!;

/** The limits of one project policy. Source of the defaults: test inputs, roomy enough that only the limit a test names can bind. */
interface Limits { maxChildDepth: number | null; maxChildrenPerTask: number | null; maxTokens: number | null; maxCost: string | null; maxAttempts?: number | null; maxReworkRounds?: number | null; maxAutoFixes?: number | null }
const ROOMY: Limits = { maxChildDepth: 2, maxChildrenPerTask: 5, maxTokens: 1000, maxCost: "10" };
/** The attempt, rework and auto-fix limits of every project policy unless a scenario unsets one (0 auto-fixes is a configured value). */
const OTHER_LIMITS = { maxAttempts: 3, maxReworkRounds: 2, maxAutoFixes: 0 };

/** A project of its own with an immutable policy of its own: policies are versioned per project, so a scenario with other limits needs another project. */
const projectWith = async (limits: Limits): Promise<string> => {
	const id = nextId();
	await migratorRepo.projects.create({ id, name: `planning-${id}`, repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	await migratorRepo.policies.create({ id: nextId(), projectId: id, allowedCommands: ["node"], autoAcceptLowRisk: false, ...OTHER_LIMITS, ...limits });
	return id;
};

const CRITERIA = [{ id: "c1", text: "first" }, { id: "c2", text: "second" }];

const newTask = async (projectId: string): Promise<string> => {
	const id = nextId();
	await migratorRepo.tasks.create({ id, projectId, title: `planning-${id}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: CRITERIA, constraints: {} });
	return id;
};

interface Usage { tokensIn: number; tokensOut: number; cost: number }

/** What a test controls about one task: the scripted machine fakes, the agent supply, and the usage the harness records for the planner run. */
interface Harness {
	taskId: string;
	handle: Handle | null;
	fakes: MachineFakes;
	aborts: Set<AbortController>;
	agentAvailable: boolean;
	/** Written to the planner run's `usage_metrics` before CreateChildTasks (harness only, see the header); null leaves it unmeasured. */
	measure: Usage | null;
	proposalCalls: { executionId: string; parentTaskId: string; count: number }[];
}

const harness = async (opts: { projectId?: string; planner?: CollectOutcomeValue[]; measure?: Usage | null } = {}): Promise<Harness> => {
	const fakes = createMachineFakes(MACHINE);
	for (const outcome of opts.planner ?? [planned()]) scriptPlannerRun(fakes, outcome);
	// Source of the default: any small measured spend; the policies' maxTokens (1000) and maxCost (10) are far above it.
	const measure = opts.measure === undefined ? { tokensIn: 10, tokensOut: 5, cost: 0.1 } : opts.measure;
	return { taskId: await newTask(opts.projectId ?? defaultProject), handle: null, fakes, aborts: new Set(), agentAvailable: true, measure, proposalCalls: [] };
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

const controlActivities = (h: Harness) => {
	const real = createControlActivities(controlRepo, drizzle(controlClient));
	// The planner (attempt < 0) and the implementer are both refused while no agent is available; the real router has its own tests.
	const SelectAgent: ControlActivities["SelectAgent"] = async () => {
		if (!h.agentAvailable) throw ApplicationFailure.nonRetryable("no agent allowed by profile", "NoEligibleAgent");
		return { chosen: { agentId: agent, workerId: MACHINE } } as Awaited<ReturnType<ControlActivities["SelectAgent"]>>;
	};
	const RequestReview = (async () => ({ kind: "reviewer", agentId: reviewer, provider: "reviewer-provider", existingReviewId: null })) as unknown as ControlActivities["RequestReview"];
	const CreateChildTasks: ControlActivities["CreateChildTasks"] = async (input) => {
		h.proposalCalls.push({ executionId: "executionId" in input ? input.executionId : input.runId, parentTaskId: input.parentTaskId, count: input.proposals.length });
		if (h.measure !== null) {
			const usage = { tokens_in: h.measure.tokensIn, tokens_out: h.measure.tokensOut, cost_estimate: h.measure.cost };
			await migratorClient`UPDATE task_runs SET usage_metrics = ${jsonb(usage)}::text::jsonb WHERE task_id = ${input.parentTaskId} AND role = 'planner'`;
		}
		return real.CreateChildTasks(input);
	};
	return { ...real, SelectAgent, RequestReview, CreateChildTasks };
};

const withWorkers = async <T>(h: Harness, body: () => Promise<T>): Promise<T> => {
	const control = await Worker.create({
		connection: env.nativeConnection, taskQueue: CONTROL_QUEUE, workflowBundle: await controlBundle(),
		activities: controlActivities(h), enableNonLocalActivities: false,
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

const reopen = (h: Harness): Handle => (h.handle = env.client.workflow.getHandle(taskWorkflowId(h.taskId)));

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

/** The implementer run and the reviewer run after READY end at once: a report, then a review that passes. */
const implementationPath = (h: Harness): void => {
	const exited = { outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } } as const;
	h.fakes.MonitorExecution.script(exited, exited);
	h.fakes.CollectResults.script(
		{ outcome: { kind: "succeed", output: collected() } },
		{ outcome: { kind: "succeed", output: reviewPass() } },
	);
};

const events = async (taskId: string): Promise<string[]> => {
	const rows = await migratorClient<{ event_type: string }[]>`SELECT event_type FROM task_events WHERE task_id = ${taskId} ORDER BY seq`;
	return rows.map((r) => r.event_type).filter((t) => t.startsWith("lifecycle_")).map((t) => t.slice("lifecycle_".length));
};

const eventPayloads = async (taskId: string, type: string): Promise<Record<string, unknown>[]> =>
	(await migratorClient<{ payload: Record<string, unknown> }[]>`SELECT payload FROM task_events WHERE task_id = ${taskId} AND event_type = ${`lifecycle_${type}`} ORDER BY seq`).map((r) => r.payload);

/** `expected` appears in `actual` in this order (other events may sit between). */
const assertInOrder = (actual: string[], expected: string[]): void => {
	let at = 0;
	for (const type of actual) if (type === expected[at]) at += 1;
	assert.equal(at, expected.length, `events ${JSON.stringify(actual)} hold ${JSON.stringify(expected)} in order`);
};

const plannerRuns = async (taskId: string): Promise<string[]> => {
	const rows = await migratorClient<{ status: string; error_code: string | null }[]>`SELECT status, error_code FROM task_runs WHERE task_id = ${taskId} AND role = 'planner' ORDER BY created_at, id`;
	return rows.map((r) => `${r.status}${r.error_code === null ? "" : `:${r.error_code}`}`);
};

const proposalRows = async (taskId: string): Promise<{ id: string; state: string; child_task_id: string | null; run_id: string | null; kind: string }[]> =>
	[...(await migratorClient<{ id: string; state: string; child_task_id: string | null; run_id: string | null; kind: string }[]>`SELECT id, state, child_task_id, run_id, kind FROM task_proposals WHERE task_id = ${taskId} ORDER BY id`)];

const notices = async (taskId: string): Promise<{ event_type: string; dedup_key: string; occurrences: number }[]> =>
	[...(await migratorClient<{ event_type: string; dedup_key: string; occurrences: number }[]>`SELECT event_type, dedup_key, occurrences FROM notifications WHERE task_id = ${taskId} ORDER BY event_type, dedup_key`)];

const proposal = (covers: string[], over: Partial<{ id: string; title: string; requirements: string; dependsOn: string[] }> = {}) => ({ id: randomUUID(), title: "part", requirements: "do the part", covers, ...over });

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migratorClient = connectBench(bench.migratorUrl);
	await insertMachineWorker(migratorClient);
	migratorRepo = createRepo(drizzle(migratorClient));
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
	await migratorClient`INSERT INTO owners (id, name) VALUES (${owner}, 'active owner')`;
	await migratorClient`INSERT INTO agents (id, provider, enabled) VALUES (${agent}, 'implementer-provider', true), (${reviewer}, 'reviewer-provider', true), (${chief}, 'chief-provider', true)`;
	// The chief engineer must be routable to count as available (routing's agent filters): an adapter type, and an online machine that lists it.
	await migratorClient`UPDATE agents SET adapter_type = 'cli' WHERE id = ${chief}`;
	await migratorClient`INSERT INTO workers (id, name, platform, status, capabilities) VALUES (${engineerWorker}, 'engineer-machine', 'linux', 'online', ${JSON.stringify({ adapters: ["cli"] })}::jsonb)`;
	await migratorRepo.projects.create({ id: defaultProject, name: "planning-default", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
	await migratorRepo.policies.create({ id: nextId(), projectId: defaultProject, allowedCommands: ["node"], autoAcceptLowRisk: false, ...ROOMY, maxAttempts: 3, maxReworkRounds: 2, maxAutoFixes: 0 });
	// Same bench settings as task-outcomes.test.ts: timeouts that no load reaches (tests/temporal/timeouts.ts), the lifecycle limits the
	// start check requires, the placeholder setting that names the chief engineer.
	await seedTestTimeouts(migratorRepo.settings);
	await migratorRepo.settings.set("attempt.max", 3, null);
	await migratorRepo.settings.set("rework.maxRounds", 2, null);
	await migratorRepo.settings.set("autoFix.max", 0, null);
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

describe("the planner run and its proposals", () => {
	test("no proposals: one planner run, then READY and on to the implementation path", async () => {
		const h = await harness();
		implementationPath(h);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		assert.deepEqual(await plannerRuns(h.taskId), ["finished"]);
		assert.equal(h.proposalCalls.length, 0, "no proposals, no CreateChildTasks call");
		assertInOrder(await events(h.taskId), ["side_run_started", "side_run_ended", "planned", "run_started"]);
		assert.equal(h.fakes.PrepareWorkspace.executed(), 3, "the planner's workspace, the implementer's and the reviewer's own");
		assert.equal(h.fakes.CollectResults.executed(), 3, "planner, implementer, reviewer");
	});

	test("proposals covering known criteria: children are auto-created, the planner's run id is the call's, the parent goes on", async () => {
		const h = await harness({ planner: [planned([proposal(["c1"]), proposal(["c2"])])] });
		implementationPath(h);
		let state: TaskState | null = null;
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			state = await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		const rows = await proposalRows(h.taskId);
		assert.equal(rows.length, 2);
		assert.deepEqual(rows.map((r) => r.state), ["auto_created", "auto_created"]);
		assert.ok(rows.every((r) => r.kind === "decomposition" && r.child_task_id !== null));
		assert.deepEqual([...state!.childIds].sort(), rows.map((r) => r.child_task_id!).sort(), "the workflow state carries the created children");
		const [planner] = await migratorClient<{ id: string; execution_id: string }[]>`SELECT id, execution_id FROM task_runs WHERE task_id = ${h.taskId} AND role = 'planner'`;
		assert.equal(h.proposalCalls.length, 1);
		assert.equal(h.proposalCalls[0]!.executionId, planner!.execution_id, "CreateChildTasks gets the planner run's execution id");
		assert.ok(rows.every((r) => r.run_id === planner!.id), "every proposal row names the planner run");
		for (const row of rows) {
			const [child] = await migratorClient<{ status: string; origin_type: string; depth: number; parent_task_id: string | null }[]>`SELECT status, origin_type, depth, parent_task_id FROM tasks WHERE id = ${row.child_task_id}`;
			assert.deepEqual({ ...child }, { status: "CREATED", origin_type: "decomposition", depth: 1, parent_task_id: h.taskId });
		}
		const [revision] = await migratorClient<{ acceptance_criteria: { id: string }[] }[]>`SELECT acceptance_criteria FROM task_revisions WHERE task_id = ${rows[0]!.child_task_id}`;
		assert.equal(revision!.acceptance_criteria.length, 1, "a child's revision carries only the criteria its proposal covers");
		assertInOrder(await events(h.taskId), ["side_run_started", "side_run_ended", "planned"]);
		const [planned1] = await eventPayloads(h.taskId, "planned");
		assert.equal((planned1!.created as string[]).length, 2);
	});

	test("children get a start_workflow row: the relay starts them, a stated order makes the second wait; a repeat adds no row of either kind", async () => {
		const first = proposal(["c1"]);
		const second = proposal(["c2"], { dependsOn: [first.id] });
		const h = await harness({ planner: [planned([first, second])] });
		implementationPath(h);
		await withWorkers(h, async () => {
			await until(await startLifecycle(h), "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			// The scripts are one queue per activity: the children's planner runs (no proposals) are queued only now, after the parent used its own.
			scriptPlannerRun(h.fakes, planned());
			scriptPlannerRun(h.fakes, planned());
			const rows = await proposalRows(h.taskId);
			const [a, b] = [first.id, second.id].map((id) => rows.find((r) => r.id === childId(h.taskId, id, "proposal"))!.child_task_id!) as [string, string];
			try {
				const startRows = async () => [...(await migratorClient<{ task_id: string; state: string }[]>`SELECT task_id, state FROM outbox_events WHERE kind = 'start_workflow' AND task_id IN (${a}, ${b}) ORDER BY task_id`)];
				assert.deepEqual((await startRows()).map((r) => r.state), ["pending", "pending"]);
				const edges = () => migratorClient<{ task_id: string; depends_on_task_id: string; dependency_type: string }[]>`SELECT task_id, depends_on_task_id, dependency_type FROM task_dependencies WHERE task_id IN (${a}, ${b})`;
				assert.deepEqual([...(await edges())].map((r) => ({ ...r })), [{ task_id: b, depends_on_task_id: a, dependency_type: "requires_accepted" }]);
				// A repeat of the same call is a replay of the proposal rows: no second task, outbox or dependency row.
				await migratorClient`UPDATE outbox_events SET state = 'done' WHERE kind = 'start_workflow' AND state = 'pending' AND task_id NOT IN (${a}, ${b})`;
				await controlActivities(h).CreateChildTasks({ parentTaskId: h.taskId, runId: rows[0]!.run_id!, proposals: [first, second] });
				assert.equal((await startRows()).length, 2);
				assert.equal((await edges()).length, 1);
				const relay = createOutboxRelay({ repo: controlRepo as unknown as RelayRepo, workflows: createWorkflowClient(env.client), owner: "planning-relay" });
					// The relay presses twice so the two children never compete for the one control worker (an unscripted run answers at once and spins): the second goes first.
					await migratorClient`UPDATE outbox_events SET state = 'done' WHERE kind = 'start_workflow' AND task_id = ${a}`;
					await relay.pressOnce();
					// The database row is polled, not the workflow state query: a parked child re-runs its dependency check on every replay.
					for (let round = 0; round < 30000 && (await dbRow(b)).status !== "WAITING_DEPENDENCIES"; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
					assert.equal((await dbRow(b)).status, "WAITING_DEPENDENCIES", "the second child waits for the first, which has not been started");
					assert.equal((await dbRow(a)).status, "CREATED");
					await migratorClient`UPDATE outbox_events SET state = 'pending' WHERE kind = 'start_workflow' AND task_id = ${a}`;
					await relay.pressOnce();
					assert.equal((await env.client.workflow.getHandle(taskWorkflowId(a)).describe()).status.name, "RUNNING", "the first child's workflow runs once the relay has started it");
					assert.notEqual((await dbRow(a)).status, "ACCEPTED");
					assert.equal((await dbRow(b)).status, "WAITING_DEPENDENCIES", "the second child is not started before the first is ACCEPTED");
			} finally {
				// The children run on the bench's unscripted fakes and would block the workers' shutdown: end them and their activities first.
				for (const id of [a, b]) await env.client.workflow.getHandle(taskWorkflowId(id)).terminate("test ended").catch(() => undefined);
				for (const abort of h.aborts) abort.abort(new Error("test ended"));
			}
		});
	});

	// Each scenario has its own project and so its own policy (policies are immutable and versioned per project).
	const refused: { label: string; limits: Limits; proposals: number; measure?: Usage | null; reason: string }[] = [
		{ label: "a policy limit that is not set", limits: { ...ROOMY, maxChildrenPerTask: null }, proposals: 1, reason: "limit_unset" },
		{ label: "an unset attempt limit", limits: { ...ROOMY, maxAttempts: null }, proposals: 1, reason: "limit_unset" },
		{ label: "an unset rework limit", limits: { ...ROOMY, maxReworkRounds: null }, proposals: 1, reason: "limit_unset" },
		{ label: "an unset auto-fix limit", limits: { ...ROOMY, maxAutoFixes: null }, proposals: 1, reason: "limit_unset" },
		{ label: "the depth limit (a child would be deeper than maxChildDepth)", limits: { ...ROOMY, maxChildDepth: 0 }, proposals: 1, reason: "depth" },
		{ label: "the children limit", limits: { ...ROOMY, maxChildrenPerTask: 0 }, proposals: 1, reason: "children" },
		// Source: 60 + 40 tokens spent equals the limit of 100, and the spend must stay below it (create-child-tasks.ts, `>=`).
		{ label: "the token budget spent", limits: { ...ROOMY, maxTokens: 100 }, proposals: 1, measure: { tokensIn: 60, tokensOut: 40, cost: 0.1 }, reason: "budget" },
		{ label: "the cost budget spent", limits: { ...ROOMY, maxCost: "1" }, proposals: 1, measure: { tokensIn: 1, tokensOut: 1, cost: 1 }, reason: "budget" },
		{ label: "a spend that was never measured", limits: ROOMY, proposals: 1, measure: null, reason: "budget_unmeasured" },
	];
	for (const scenario of refused) {
		test(`${scenario.label}: the proposal stays open, no child, the parent is not blocked`, async () => {
			const h = await harness({ projectId: await projectWith(scenario.limits), planner: [planned(Array.from({ length: scenario.proposals }, () => proposal(["c1"])))], measure: scenario.measure === undefined ? undefined : scenario.measure });
			implementationPath(h);
			await withWorkers(h, async () => {
				const handle = await startLifecycle(h);
				await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
			});
			const rows = await proposalRows(h.taskId);
			assert.deepEqual(rows.map((r) => [r.state, r.child_task_id]), [["open", null]]);
			const [planned1] = await eventPayloads(h.taskId, "planned");
			const reported = (planned1!.open as { proposalId: string; reason: string }[])[0]!;
			assert.deepEqual(planned1!.open, [{ proposalId: reported.proposalId, reason: scenario.reason }]);
			assert.equal(rows[0]!.id, childId(h.taskId, reported.proposalId, "proposal"), "the row id is derived from the planner's plan-local id");
			assert.deepEqual(planned1!.created, []);
			const [counted] = await migratorClient<{ n: string }[]>`SELECT count(*)::text AS n FROM tasks WHERE parent_task_id = ${h.taskId}`;
			assert.equal(counted!.n, "0", "no child task");
		});
	}

	test("the children limit counts the children of the same call: with a limit of 1 the second proposal is refused", async () => {
		const h = await harness({ projectId: await projectWith({ ...ROOMY, maxChildrenPerTask: 1 }), planner: [planned([proposal(["c1"]), proposal(["c2"])])] });
		implementationPath(h);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		const rows = await proposalRows(h.taskId);
		assert.deepEqual(rows.map((r) => r.state).sort(), ["auto_created", "open"]);
		const [planned1] = await eventPayloads(h.taskId, "planned");
		assert.deepEqual((planned1!.open as { reason: string }[]).map((o) => o.reason), ["children"]);
		assert.equal((planned1!.created as string[]).length, 1);
	});

	for (const [label, covers, reason] of [["an unknown criterion", ["nope"], "covers_unknown"], ["no criterion at all", [], "covers_empty"]] as const) {
		test(`a proposal covering ${label}: BLOCKED scope for the chief engineer, no task_blocked notice, no child`, async () => {
			const h = await harness({ planner: [planned([proposal([...covers])])] });
			await withWorkers(h, async () => {
				const handle = await startLifecycle(h);
				await until(handle, "blocked", (s) => s.status === "BLOCKED");
			});
			const row = await dbRow(h.taskId);
			assert.equal(row.status, "BLOCKED");
			assert.equal(row.block_kind, "scope");
			assert.equal(row.block_handler, "chief_engineer");
			assert.ok(row.block_reason!.includes(reason), row.block_reason!);
			assert.deepEqual((await notices(h.taskId)).map((n) => n.event_type), []);
			assertInOrder(await events(h.taskId), ["side_run_ended", "plan_out_of_scope"]);
			assert.deepEqual((await proposalRows(h.taskId)).map((r) => [r.state, r.child_task_id]), [["open", null]]);
			assert.deepEqual(await plannerRuns(h.taskId), ["finished"]);
			assert.equal(h.fakes.PrepareWorkspace.executed(), 1, "the implementation path did not start");
		});
	}
});

describe("a planner run that gives no plan", () => {
	test("a reported failure and a death are retried and counted; the third run plans", async () => {
		const h = await harness({ planner: [collected({ finalStatus: "failed" }), died(), planned()] });
		implementationPath(h);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		assert.deepEqual(await plannerRuns(h.taskId), ["failed:agent_failed", "died", "finished"]);
		const retries = await eventPayloads(h.taskId, "plan_retry");
		assert.deepEqual(retries.map((p) => p.failures), [1, 2]);
		assertInOrder(await events(h.taskId), ["plan_retry", "plan_retry", "planned"]);
		assert.equal(h.fakes.PrepareWorkspace.executed(), 5, "three planner runs, the implementer and the reviewer's own workspace");
	});

	test("attempt.max failed planner runs: BLOCKED execution for the chief engineer, planner attempts do not reach the implementation path", async () => {
		const h = await harness({ planner: [died(), died(), died()] });
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "blocked", (s) => s.status === "BLOCKED");
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.block_kind, "execution");
		assert.equal(row.block_handler, "chief_engineer");
		assert.ok(row.block_reason!.includes("attempt.max reached"), row.block_reason!);
		assert.deepEqual((await plannerRuns(h.taskId)).length, 3);
		assertInOrder(await events(h.taskId), ["plan_retry", "plan_retry", "plan_attempts_exhausted"]);
		assert.equal(h.fakes.PrepareWorkspace.executed(), 3);
	});
});

describe("no agent for the planner", () => {
	test("the task stays PLANNING, the notice goes out once, and a wake after a worker restart selects again", async () => {
		const h = await harness();
		h.agentAvailable = false;
		implementationPath(h);
		await withWorkers(h, async () => {
			const handle = await startLifecycle(h);
			await until(handle, "no agent wait", (s) => s.status === "PLANNING" && s.planSelectionSeq === 0 && s.runSeq === 0 && h.fakes.PrepareWorkspace.executed() === 0 && s.noAgentNoticeAttempt === null);
			let noticed = false;
			for (let round = 0; round < 20000 && !noticed; round += 1) {
				noticed = (await notices(h.taskId)).length > 0;
				if (!noticed) await new Promise<void>((resolve) => setImmediate(resolve));
			}
			assert.ok(noticed, "the no_eligible_agent notice went out");
			assert.equal((await dbRow(h.taskId)).status, "PLANNING");
			assert.deepEqual((await notices(h.taskId)).map((n) => [n.event_type, n.dedup_key, Number(n.occurrences)]), [["no_eligible_agent", `no_eligible_agent:${h.taskId}:plan`, 1]]);
		});

		// The workers are gone: the workflow is replayed by new ones and still waits; the agent shows up and a wake ends the wait.
		h.agentAvailable = true;
		await withWorkers(h, async () => {
			const handle = reopen(h);
			assert.equal((await handle.query(stateQuery)).status, "PLANNING");
			await handle.signal(wakeSignal);
			await until(handle, "awaiting approval", (s) => s.status === "AWAITING_APPROVAL");
		});
		assert.equal((await notices(h.taskId)).length, 1, "the notice was not repeated");
		assertInOrder(await events(h.taskId), ["no_eligible_agent", "agent_reselect", "side_run_started", "planned"]);
		assert.deepEqual(await plannerRuns(h.taskId), ["finished"]);
	});
});

describe("the chief engineer's availability comes from data (ReadBlockFacts, then the pure ChooseBlockHandler)", () => {
	// The two steps the workflow takes: the read of the facts, then the pure decision over them.
	const decide = async (input: Pick<ChooseBlockHandlerInput, "kind" | "cause">) => {
		const facts = await ReadBlockFacts(controlRepo, input);
		const cause = facts.noEnabledAgentCanRun === undefined ? input.cause : { ...input.cause, noEnabledAgentCanRun: facts.noEnabledAgentCanRun };
		return ChooseBlockHandler({ kind: input.kind, engineerAvailable: facts.engineerAvailable, ...(cause === undefined ? {} : { cause }) });
	};
	const withChief = async (agentId: string, body: () => Promise<void>): Promise<void> => {
		await migratorRepo.settings.set(CHIEF_ENGINEER_AGENT_KEY, agentId, null);
		try {
			await body();
		} finally {
			await migratorRepo.settings.set(CHIEF_ENGINEER_AGENT_KEY, chief, null);
		}
	};
	const waiting = async (): Promise<boolean> => (await decide({ kind: "execution" })).waiting;

	test("an enabled agent without a suspension holds the post: the handler does not wait", async () => {
		assert.equal(await waiting(), false);
	});

	test("an unassigned post (an empty setting) makes the engineer unavailable: the block waits", async () => {
		await withChief("", async () => assert.equal(await waiting(), true));
	});

	test("an assignment to an agent that does not exist makes the engineer unavailable", async () => {
		await withChief(randomUUID(), async () => assert.equal(await waiting(), true));
	});

	test("a disabled agent is unavailable", async () => {
		const disabled = nextId();
		await migratorClient`INSERT INTO agents (id, provider, enabled) VALUES (${disabled}, 'disabled-provider', false)`;
		await withChief(disabled, async () => assert.equal(await waiting(), true));
	});

	test("an agent with an open rights suspension is unavailable", async () => {
		// A suspension is not removable (migration 0007 makes it append-only), so this agent exists for this test alone.
		const suspended = nextId();
		await migratorClient`INSERT INTO agents (id, provider, adapter_type, enabled) VALUES (${suspended}, 'suspended-provider', 'cli', true)`;
		await withChief(suspended, async () => {
			assert.equal(await waiting(), false, "available before the suspension");
			await migratorClient`INSERT INTO rights_suspensions(id, agent_id, event_key, reason) VALUES (${randomUUID()}, ${suspended}, ${randomUUID()}, 'owner_stop')`;
			assert.equal(await waiting(), true);
		});
	});

	// Limit and outage are the routing filters `gate` (the usage-limit gate, cleared when the limit resets) and `worker_online` /
	// `adapter_on_worker` (no online machine runs the adapter): availability uses the same functions as SelectAgent.
	test("an engineer at a usage limit is unavailable, the request waits; when the limit resets the engineer is available again", async () => {
		const limited = nextId();
		await migratorClient`INSERT INTO agents (id, provider, adapter_type, enabled) VALUES (${limited}, 'limited-provider', 'cli', true)`;
		await withChief(limited, async () => {
			assert.equal(await waiting(), false, "available before the limit");
			await migratorClient`UPDATE agents SET configuration = ${JSON.stringify({ gateBlocked: true })}::jsonb WHERE id = ${limited}`;
			assert.equal(await waiting(), true, "the limit is spent: the request waits");
			await migratorClient`UPDATE agents SET configuration = ${JSON.stringify({ gateBlocked: false })}::jsonb WHERE id = ${limited}`;
			assert.equal(await waiting(), false, "the limit reset: available again");
		});
	});

	test("an engineer whose machine is offline is unavailable, and available again when the machine returns", async () => {
		try {
			await migratorClient`UPDATE workers SET status = 'offline' WHERE id = ${engineerWorker}`;
			assert.equal(await waiting(), true, "no online machine: the request waits");
		} finally {
			await migratorClient`UPDATE workers SET status = 'online' WHERE id = ${engineerWorker}`;
		}
		assert.equal(await waiting(), false);
	});

	test("an engineer whose adapter no online machine runs is unavailable", async () => {
		const other = nextId();
		await migratorClient`INSERT INTO agents (id, provider, adapter_type, enabled) VALUES (${other}, 'other-provider', 'unlisted-adapter', true)`;
		await withChief(other, async () => assert.equal(await waiting(), true));
	});

	test("an unavailable engineer: the block handler stays chief_engineer and waits (G13), the workflow row says chief_engineer", async () => {
		const h = await harness({ planner: [died(), died(), died()] });
		await withChief("", async () => {
			await withWorkers(h, async () => {
				const handle = await startLifecycle(h);
				await until(handle, "blocked", (s) => s.status === "BLOCKED");
			});
		});
		const row = await dbRow(h.taskId);
		assert.equal(row.block_kind, "execution");
		assert.equal(row.block_handler, "chief_engineer");
		assert.deepEqual((await notices(h.taskId)).map((n) => n.event_type), [], "a waiting chief-engineer block raises no owner notice");
	});

	test("usage_limit: the owner is reached only when no enabled agent can run (data fills noEnabledAgentCanRun)", async () => {
		// The agents of this file are enabled and not suspended: some agent can run, so the cause is filled with false.
		const answer = await decide({ kind: "usage_limit" });
		assert.equal(answer.handler, "chief_engineer");
		assert.equal(answer.notifyOwner, false);
	});
});
