// Generates the saved workflow histories of factory/tests/replay/*.json (testing.md "Workflow replay"). NOT a test: it is run on
// demand (`node tests/replay/generate.ts` from factory/) and needs the Docker Postgres bench and the time-skipping Temporal server,
// like the lifecycle tests. Each state path of TaskWorkflow is driven once on the time-skipping bench with the same real control
// activities and scripted fake machine activities the lifecycle tests use; the history of the run is saved as JSON.
// The histories hold only bench data (invented ids, "test" requirements, fake outputs), no secrets and no host paths.
// Regenerate only for an intentional workflow change behind PatchGate, never to silence a failing replay.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { allTimeoutKeys } from "../../control/activity-catalog.ts";
import { createControlActivities, type ControlActivities } from "../../control/activities/index.ts";
import { CHIEF_ENGINEER_AGENT_KEY } from "../../control/activities/run-outcomes.ts";
import { CONTROL_QUEUE, taskWorkflowId } from "../../control/workflow-client.ts";
import { migrate } from "../../db/migrate.ts";
import { createRepo, type Repo } from "../../db/repo/index.ts";
import { stableId } from "../../workflows/stable-id.ts";
import { stateQuery, wakeSignal } from "../../workflows/task.ts";
import type { TaskState, UpdateKind } from "../../workflows/task-state.ts";
import { connectBench, createDatabaseBench, jsonb } from "../database-bench.ts";
import { ActivityError, MACHINE_ACTIVITY_NAMES } from "../../contracts/machine-activities.ts";
import type { CollectOutcomeValue } from "../../contracts/machine-activities.ts";
import { createMachineFakes, type MachineFakes } from "../fakes/machine-activities.ts";
import { collected, died, limited, planned, questioned, reviewFail, reviewPass, settled } from "../fakes/outcomes.ts";
import { scriptPlannerRun } from "../fakes/planner.ts";
import { startTimeSkipping } from "../temporal/bench.ts";
import { controlBundle, sendUpdate } from "../temporal/task-stub.ts";
import { MACHINE_WORKER_ID, insertMachineWorker } from "../fakes/machine-worker.ts";

const OUT_DIR = dirname(fileURLToPath(import.meta.url));

const ids = (n: number): string => `61000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const owner = ids(1);
const plainProject = ids(2);
const plannerProject = ids(3);
const agent = ids(4);
const reviewer = ids(5);
const chief = ids(6);
const MACHINE = MACHINE_WORKER_ID;
let counter = 100;
const nextId = (): string => ids(counter++);

type Handle = Parameters<typeof sendUpdate>[0];

let migratorClient: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof connectBench>;
let migratorRepo: Repo;
let controlRepo: Repo;
let env: TestWorkflowEnvironment;

const CRITERIA = [{ id: "c1", text: "first" }, { id: "c2", text: "second" }];

const newTask = async (projectId: string, acceptanceCriteria: readonly { id: string; text: string }[]): Promise<string> => {
	const id = nextId();
	await migratorRepo.tasks.create({ id, projectId, title: `replay-${id}`, priority: 1 }, { id: nextId(), requirements: "test", acceptanceCriteria: [...acceptanceCriteria], constraints: {} });
	return id;
};

/** The limits are read once at workflow start: set them before the workflow starts. 0 is the fail-closed default. */
const limits = async (value: { attemptMax?: number; reworkMax?: number; autoFixMax?: number; infraMax?: number }): Promise<void> => {
	await migratorRepo.settings.set("attempt.max", value.attemptMax ?? 3, null);
	await migratorRepo.settings.set("rework.maxRounds", value.reworkMax ?? 2, null);
	await migratorRepo.settings.set("autoFix.max", value.autoFixMax ?? 0, null);
	await migratorRepo.settings.set("retry.infra.maxAttempts", value.infraMax ?? 0, null);
};

/** An owner decision (actor set, channel client). */
const seedDecision = async (taskId: string, kind: UpdateKind, extra: { revisionNumber?: number | null; payload?: unknown } = {}): Promise<string> => {
	const decisionId = nextId();
	const outboxId = nextId();
	await migratorRepo.decisions.record({
		decision: { id: decisionId, taskId, kind, actorId: owner, channel: "client", idempotencyKey: `key-${decisionId}`, requestHash: "h", deliveryState: "recorded", outboxId, revisionNumber: extra.revisionNumber ?? null, payload: extra.payload ?? {} },
		outbox: { id: outboxId, kind: "deliver_decision", taskId, decisionId, payload: { decision_id: decisionId }, state: "pending", attempts: 0 },
	});
	return decisionId;
};

interface Gate { promise: Promise<void>; open: () => void }
const gate = (): Gate => {
	let open!: () => void;
	const promise = new Promise<void>((resolve) => { open = resolve; });
	return { promise, open };
};

interface Harness {
	taskId: string;
	handle: Handle | null;
	fakes: MachineFakes;
	agentAvailable: boolean;
	gates: Map<string, Gate>;
	seen: { name: string; executionId: string }[];
	aborts: Set<AbortController>;
	withPlannerUsage: boolean;
}

const plannerRun = (taskId: string): string => stableId("run", taskId, "plan", 1);
const implementerRun = (taskId: string): string => stableId("run", taskId, "implement", 2);
const reviewerRun = (taskId: string): string => stableId("run", taskId, "review", 3);

/** Every task crosses PLANNING first: its planner run is scripted first, so a path's own scripts queue behind it. */
const harness = async (projectId: string, criteria: readonly { id: string; text: string }[], planner?: CollectOutcomeValue): Promise<Harness> => {
	const fakes = createMachineFakes(MACHINE);
	scriptPlannerRun(fakes, planner);
	return { taskId: await newTask(projectId, criteria), handle: null, fakes, agentAvailable: true, gates: new Map(), seen: [], aborts: new Set(), withPlannerUsage: planner !== undefined };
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
				const executionId = (input as { executionId: string }).executionId;
				// A gate named by activity and execution holds one run; a gate named by the activity alone holds every run but the planner's.
				const hold = h.gates.get(`${name}:${executionId}`) ?? (executionId === plannerRun(h.taskId) ? undefined : h.gates.get(name));
				h.seen.push({ name, executionId });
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
	const SelectAgent: ControlActivities["SelectAgent"] = (async (input: { attempt: number }) => {
		// The planner's selection uses a negative attempt: only the implementer's selection sees "no agent".
		if (!h.agentAvailable && input.attempt >= 0) throw ApplicationFailure.nonRetryable("no agent allowed by profile", "NoEligibleAgent");
		return { chosen: { agentId: agent, workerId: MACHINE } };
	}) as unknown as ControlActivities["SelectAgent"];
	// The review trigger demands another agent and provider than the implementer's; the real router is covered by its own tests.
	const RequestReview = (async () => ({ kind: "reviewer", agentId: reviewer, provider: "reviewer-provider", existingReviewId: null })) as unknown as ControlActivities["RequestReview"];
	// The planner's run reports usage before its children are created (the child creation checks the parent's budget).
	const CreateChildTasks: ControlActivities["CreateChildTasks"] = async (input) => {
		if (h.withPlannerUsage) {
			await migratorClient`UPDATE task_runs SET usage_metrics = ${jsonb({ tokens_in: 10, tokens_out: 5, cost_estimate: 0.1 })}::text::jsonb WHERE task_id = ${input.parentTaskId} AND role = 'planner'`;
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
		for (const abort of h.aborts) abort.abort(new Error("generator ended"));
	}
};

const startLifecycle = async (h: Harness): Promise<Handle> => {
	h.handle = await env.client.workflow.start("TaskWorkflow", { taskQueue: CONTROL_QUEUE, workflowId: taskWorkflowId(h.taskId), args: [{ taskId: h.taskId }] });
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

/** Waits until the fake machine saw `name` for `executionId`. */
const untilSeen = async (h: Harness, name: string, executionId: string): Promise<void> => {
	for (let round = 0; round < 20000; round += 1) {
		if (h.seen.some((s) => s.name === name && s.executionId === executionId)) return;
		// A query round trip paces the loop (a bare setImmediate loop would spend its rounds in milliseconds).
		await h.handle!.query(stateQuery);
	}
	assert.fail(`${name} of ${executionId} was never reached`);
};

/** MonitorExecution reports `exited` n times (implementer and reviewer runs alike). */
const monitorExits = (h: Harness, n: number): void => {
	const exited = { outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } } as const;
	h.fakes.MonitorExecution.script(...Array.from({ length: n }, () => exited));
};

const collects = (h: Harness, ...outcomes: CollectOutcomeValue[]): void => {
	h.fakes.CollectResults.script(...outcomes.map((output) => ({ outcome: { kind: "succeed", output } }) as const));
};

/** A run the review approves: `priorRuns` implementer runs ended before it, then this run, then the reviewer's run. */
const approvedRun = (h: Harness, priorRuns = 0): void => {
	monitorExits(h, priorRuns + 2);
	collects(h, ...Array.from({ length: priorRuns + 1 }, () => collected()), reviewPass());
};

const checksResult = (h: Harness, status: "passed" | "failed" | "not_run"): void =>
	h.fakes.RunAutomatedChecks.script({ outcome: { kind: "succeed", output: { checkId: "unit", status, exitCode: status === "not_run" ? null : status === "passed" ? 0 : 1, logRef: "log-1" } } });

const blocked = (kind: string) => (s: TaskState): boolean => s.status === "BLOCKED" && s.blockKind === kind;
const awaitingApproval = (s: TaskState): boolean => s.status === "AWAITING_APPROVAL";

const defect = (key: string) => ({ key, kind: "defect" as const, text: `defect ${key}` });
const disputedTechnical = (key: string) => ({ key, answer: "disputed" as const, scope: "technical" as const, reason: "the finding is wrong" });
const proposal = (covers: string[]) => ({ id: randomUUID(), title: "part", requirements: "do the part", covers });

interface PathSpec {
	readonly file: string;
	readonly limits?: Parameters<typeof limits>[0];
	/** A project with a policy and acceptance criteria, for the planner's children. */
	readonly planner?: () => CollectOutcomeValue;
	/** Scripts the fakes (after the planner's run) and returns the driver that moves the started workflow to the path's end. */
	readonly prepare: (h: Harness) => (handle: Handle) => Promise<void>;
}

const PATHS: readonly PathSpec[] = [
	{
		file: "happy-path",
		prepare: (h) => {
			approvedRun(h);
			return async (handle) => {
				await until(handle, "awaiting approval", awaitingApproval);
				const approved = await sendUpdate(handle, "approve", await seedDecision(h.taskId, "approve", { revisionNumber: 1 }));
				assert.equal(approved.outcome, "applied");
				await until(handle, "accepted", (s) => s.status === "ACCEPTED");
			};
		},
	},
	{
		file: "no-agent",
		prepare: (h) => {
			h.agentAvailable = false;
			approvedRun(h);
			return async (handle) => {
				await until(handle, "no agent wait", (s) => s.status === "ASSIGNED" && s.noAgentNoticeAttempt !== null);
				h.agentAvailable = true;
				const allowed = await sendUpdate(handle, "allow_agent", await seedDecision(h.taskId, "allow_agent", { payload: { agent_id: agent } }));
				assert.equal(allowed.outcome, "applied");
				await until(handle, "awaiting approval", awaitingApproval);
			};
		},
	},
	{
		file: "block-resume",
		limits: { infraMax: 1 },
		prepare: (h) => {
			approvedRun(h);
			h.fakes.StartAgentExecution.script({ outcome: { kind: "fail", error: "HeartbeatTimeout" } });
			return async (handle) => {
				const state = await until(handle, "execution block", blocked("execution"));
				const retry = await seedDecision(h.taskId, "resolve_block", { revisionNumber: state.revision, payload: { block_kind: "execution", choice: "retry" } });
				assert.equal((await sendUpdate(handle, "resolve_block", retry)).outcome, "applied");
				await until(handle, "awaiting approval", awaitingApproval);
			};
		},
	},
	{
		file: "repair-loop",
		limits: { autoFixMax: 1 },
		prepare: (h) => {
			monitorExits(h, 2);
			checksResult(h, "not_run");
			checksResult(h, "not_run");
			return async (handle) => { await until(handle, "check_environment block", blocked("check_environment")); };
		},
	},
	{
		file: "review-findings",
		prepare: (h) => {
			monitorExits(h, 5);
			collects(
				h,
				collected(),
				reviewFail([defect("d1"), { key: "s1", kind: "suggestion", text: "rename the helper" }, { key: "r1", kind: "requirement_change", text: "the limit should be configurable" }]),
				collected({ findingAnswers: [disputedTechnical("d1")] }),
				settled([{ key: "d1", outcome: "dismissed", reason: "the code does what the requirement says" }]),
				reviewPass(),
			);
			return async (handle) => { await until(handle, "awaiting approval", awaitingApproval); };
		},
	},
	{
		file: "question",
		prepare: (h) => {
			monitorExits(h, 1);
			collects(h, questioned());
			return async (handle) => { await until(handle, "agent question block", blocked("agent_question")); };
		},
	},
	{
		file: "usage-limit-wait",
		prepare: (h) => {
			monitorExits(h, 3);
			collects(h, limited(30), collected(), reviewPass());
			return async (handle) => {
				// The wait is a timer of the workflow: poll the notice (queries do not advance time), then cross the reset.
				let waiting = false;
				for (let round = 0; round < 20000 && !waiting; round += 1) {
					waiting = (await migratorClient`SELECT 1 FROM notifications WHERE task_id = ${h.taskId} AND event_type = 'usage_limit_wait'`).length > 0;
					if (!waiting) await new Promise<void>((resolve) => setImmediate(resolve));
				}
				assert.ok(waiting, "the usage_limit_wait notice went out");
				await env.sleep(31_000);
				await until(handle, "awaiting approval", awaitingApproval);
			};
		},
	},
	{
		file: "died-blocked",
		prepare: (h) => {
			monitorExits(h, 3);
			collects(h, died(), died(), died());
			return async (handle) => { await until(handle, "execution block", blocked("execution")); };
		},
	},
	{
		file: "planner-children",
		planner: () => planned([proposal(["c1"]), proposal(["c2"])]),
		prepare: (h) => {
			monitorExits(h, 2);
			collects(h, collected(), reviewPass());
			return async (handle) => { await until(handle, "awaiting approval", awaitingApproval); };
		},
	},
	{
		file: "stop",
		prepare: (h) => {
			// The reviewer's run is held in its monitor, so the task is VERIFYING with one side run when the owner stops it.
			const held = gate();
			h.gates.set(`MonitorExecution:${reviewerRun(h.taskId)}`, held);
			monitorExits(h, 2);
			return async (handle) => {
				await until(handle, "verifying with a side run", (s) => s.status === "VERIFYING" && Object.keys(s.sideRuns).length === 1);
				await untilSeen(h, "MonitorExecution", reviewerRun(h.taskId));
				const stopped = await sendUpdate(handle, "cancel", await seedDecision(h.taskId, "cancel"));
				assert.equal(stopped.outcome, "applied");
				await until(handle, "cancelled", (s) => s.status === "CANCELLED");
			};
		},
	},
	{
		file: "pause",
		prepare: (h) => {
			const monitorGate = gate();
			h.gates.set("MonitorExecution", monitorGate);
			monitorExits(h, 2);
			collects(h, collected(), reviewPass());
			return async (handle) => {
				await untilSeen(h, "MonitorExecution", implementerRun(h.taskId));
				const paused = await sendUpdate(handle, "pause", await seedDecision(h.taskId, "pause"));
				assert.equal(paused.outcome, "applied");
				assert.equal((await handle.query(stateQuery)).pauseRequested, true);
				monitorGate.open();
				const state = await until(handle, "paused", (s) => s.status === "PAUSED");
				assert.equal(state.resumeTo, "VERIFYING");
				const resumed = await sendUpdate(handle, "resume", await seedDecision(h.taskId, "resume"));
				assert.equal(resumed.outcome, "applied");
				await until(handle, "awaiting approval", awaitingApproval);
			};
		},
	},
	{
		file: "cancel",
		prepare: (h) => {
			h.gates.set("MonitorExecution", gate());
			return async (handle) => {
				await until(handle, "running", (s) => s.status === "RUNNING");
				await untilSeen(h, "MonitorExecution", implementerRun(h.taskId));
				const cancelled = await sendUpdate(handle, "cancel", await seedDecision(h.taskId, "cancel"));
				assert.equal(cancelled.outcome, "applied");
				assert.equal(cancelled.status, "CANCELLING");
				await until(handle, "cancelled", (s) => s.status === "CANCELLED");
			};
		},
	},
];

/** A path that was never driven to its end would save a history that proves nothing: the driver asserts its states first. */
const savePath = async (spec: PathSpec): Promise<void> => {
	await limits(spec.limits ?? {});
	const plannerOutcome = spec.planner?.();
	const h = await harness(plannerOutcome === undefined ? plainProject : plannerProject, plannerOutcome === undefined ? [] : CRITERIA, plannerOutcome);
	const drive = spec.prepare(h);
	const handle = await withWorkers(h, async () => {
		const started = await startLifecycle(h);
		await drive(started);
		return started;
	});
	const history = await handle.fetchHistory();
	// The SDK stamps every task event with `<pid>@<host name>` as the worker identity: the host name is not saved. Replay never reads it.
	// Failure stack traces hold absolute source paths of this machine; replay never reads them either.
	const saved = JSON.stringify(JSON.parse(historyToJSON(history)
		.replace(/"identity":\s*"[^"]*"/g, '"identity": "replay-bench"')
		.replace(/"stackTrace":\s*"(?:[^"\\]|\\.)*"/g, '"stackTrace": ""')));
	writeFileSync(join(OUT_DIR, `${spec.file}.json`), saved);
	// A workflow left open (a BLOCKED task) must not run on into the next path.
	if ((await handle.describe()).status.name === "RUNNING") await handle.terminate("history saved");
	console.log(`${spec.file}: ${(history.events ?? []).length} events`);
};

const main = async (): Promise<void> => {
	const bench = await createDatabaseBench(import.meta.url);
	migratorClient = connectBench(bench.migratorUrl);
	await insertMachineWorker(migratorClient);
	controlClient = connectBench(bench.controlUrl);
	try {
		await migrate({ url: bench.migratorUrl });
		migratorRepo = createRepo(drizzle(migratorClient));
		controlRepo = createRepo(drizzle(controlClient));
		await migratorClient`INSERT INTO owners (id, name) VALUES (${owner}, 'active owner')`;
		await migratorClient`INSERT INTO agents (id, provider, enabled) VALUES (${agent}, 'implementer-provider', true), (${reviewer}, 'reviewer-provider', true)`;
		await migratorRepo.projects.create({ id: plainProject, name: "replay-plain", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
		await migratorRepo.projects.create({ id: plannerProject, name: "replay-planner", repositoryUrl: "https://example.invalid/repo.git", defaultBranch: "main", workspacePolicy: "worktree" });
		// Roomy limits (bench values): only the planner path creates children, two of them.
		await migratorRepo.policies.create({ id: nextId(), projectId: plannerProject, allowedCommands: ["node"], autoAcceptLowRisk: false, maxChildDepth: 2, maxChildrenPerTask: 5, maxTokens: 1000, maxCost: "10", maxAttempts: 3, maxReworkRounds: 2, maxAutoFixes: 0 });
		// Every timeout 7 s (below the 10 s workflow task timeout; no real time passes on the time-skipping clock).
		for (const key of allTimeoutKeys()) await migratorRepo.settings.set(key, 7, null);
		// The chief engineer handles blocks: a live enabled agent on an online machine that lists its adapter.
		await migratorClient`INSERT INTO agents (id, provider, adapter_type, enabled) VALUES (${chief}, 'chief-provider', 'cli', true)`;
		await migratorClient`INSERT INTO workers (id, name, platform, status, capabilities) VALUES (${randomUUID()}, 'engineer-machine', 'linux', 'online', ${JSON.stringify({ adapters: ["cli"] })}::jsonb)`;
		await migratorRepo.settings.set(CHIEF_ENGINEER_AGENT_KEY, chief, null);
		await migratorRepo.settings.set("limit.maxWait", 100, null);
		await migratorRepo.settings.set("registry.gateTimeoutMs", 100, null);
		env = await startTimeSkipping();
		try {
			const only = process.argv[2];
			for (const spec of PATHS) if (only === undefined || only === spec.file) await savePath(spec);
		} finally {
			await env.teardown();
		}
	} finally {
		await controlClient.end();
		await migratorClient.end();
		await bench.dispose();
	}
};

void wakeSignal;
await main();
