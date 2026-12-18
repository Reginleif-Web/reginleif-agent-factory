// Input generators ("cases") of the measurement of the 18 local activities of the Control Worker (plan section 3.1): each case seeds a
// real PostgreSQL with the rows its activity needs, and hands the harness one fresh, JSON-plain input per call. Every call takes the
// real read/write path of the activity: the idempotency keys (task + attempt, execution id, decision id, notice id, run id, ...) are new
// for every call, and the rows the call reads or changes exist beforehand. Nothing here is a mock: the activities are the ones of
// `createControlActivities`, with its results mapped to JSON as the Control Worker returns them.
//
// Seeding runs as the migrator role (`env.admin`, drizzle over the same client) in multi-row inserts of at most BATCH rows; the
// activities run as af_control (`env.repo`, `env.db`). Row ids are random per prepare(), so a second prepare() on the same database
// seeds new rows and never meets the "already done" shortcut of an earlier one. The shared rows (the 20 agents and the one online
// worker of the roster, settings) have fixed ids and are written once (ON CONFLICT DO NOTHING / upsert).
//
// Cases share the global tables (agents, workers, settings). Prepare and measure them in catalog order, as `localCases` lists them:
// MachineLiveness, last, brings the `workers` table to 50 rows and flips their status on every call, which no earlier case reads.
// The inputs of MachineLiveness and RecordRun are a sequence: call i is meant to follow call i-1 (see their notes).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type postgres from "postgres";
import { createControlActivities } from "../control/activities/index.ts";
import { type RecordPrecedentInput } from "../control/activities/record-precedent.ts";
import { OWNER_INPUTS } from "./rules.ts";
import { CHIEF_ENGINEER_AGENT_KEY } from "../control/activities/run-outcomes.ts";
import { allTimeoutKeys, type ActivityName } from "../control/activity-catalog.ts";
import { ENGINEER_SETTING_KEYS } from "../control/engineer-wiring.ts";
import { REQUIRED_LIFECYCLE_KEYS } from "../control/lifecycle-settings.ts";
import { LIVENESS_SETTING_KEYS } from "../control/liveness-settings.ts";
import { STOP_SETTING_KEYS } from "../control/stop-run-effect.ts";
import { CONTRACT_VERSION } from "../contracts/contract-version.ts";
import type { Repo } from "../db/repo/index.ts";
import type { TaskProjection } from "../db/repo/decisions.ts";
import { agents } from "../db/schema/agents.ts";
import { outboxEvents, taskDecisions, taskRevisions } from "../db/schema/decisions.ts";
import { executionPolicies } from "../db/schema/execution-policies.ts";
import { projects } from "../db/schema/projects.ts";
import { taskReviews } from "../db/schema/reviews.ts";
import { routingRules } from "../db/schema/routing-rules.ts";
import { taskRuns } from "../db/schema/runs.ts";
import { settings } from "../db/schema/settings.ts";
import { taskDependencies } from "../db/schema/task-dependencies.ts";
import { tasks } from "../db/schema/tasks.ts";
import { workers } from "../db/schema/workers.ts";

export interface LocalEnv {
	/** postgres.js client as af_migrator: seeds rows, bypasses grants. */
	readonly admin: postgres.Sql;
	/** The Control Worker's repo, connected as af_control. */
	readonly repo: Repo;
	/** The Control Worker's database handle (af_control) the activities that open their own transactions take. */
	readonly db: PostgresJsDatabase<any>;
}

export interface LocalCase {
	/** The catalog name of the activity. */
	readonly name: ActivityName;
	/** Samples per regime: 200, or 100 for CreateChildTasks and RecordPrecedent. */
	readonly samples: number;
	/** What the input is, in words (goes into the report). */
	readonly note: string;
	/** Seeds every row the inputs need (2 x samples calls plus 20 percent spare). Safe to call again: it seeds new rows. */
	prepare(): Promise<void>;
	/** The input of call i, 0 <= i < capacity (2.4 x samples); synchronous, no I/O, JSON-plain (no Date, no undefined, no bigint). */
	input(i: number): unknown;
	/** JSON byte length of input(i). */
	inputSize(i: number): number;
}

/** Inputs a case can hand out: 2 regimes of `samples` calls, plus 20 percent spare. */
export const capacityOf = (samples: number): number => Math.ceil(2 * samples * 1.2);

/** The activity function a case measures: its entry of `createControlActivities`, results mapped as the Control Worker returns them. */
export const activityFunction = (env: LocalEnv, kase: LocalCase): ((input: never) => Promise<unknown>) =>
	(createControlActivities(env.repo, env.db) as unknown as Record<string, (input: never) => Promise<unknown>>)[kase.name]!;

// ---------------------------------------------------------------------------------------------------------------------------------
// Seeding helpers
// ---------------------------------------------------------------------------------------------------------------------------------

type Seed = PostgresJsDatabase<Record<string, never>>;
/** Rows per multi-row INSERT (the widest row, tasks, has about 25 columns: 300 rows stay far below the 65535 parameters of a statement). */
const BATCH = 300;
const batches = <T>(rows: readonly T[]): T[][] => {
	const out: T[][] = [];
	for (let at = 0; at < rows.length; at += BATCH) out.push(rows.slice(at, at + BATCH));
	return out;
};
const newIds = (n: number): string[] => Array.from({ length: n }, () => randomUUID());

const seedProject = async (seed: Seed, label: string): Promise<string> => {
	const id = randomUUID();
	await seed.insert(projects).values({
		id, name: `measure-${label}-${id.slice(0, 8)}`, description: "project of a measurement case", repositoryUrl: `https://example.invalid/measure/${label}.git`,
		defaultBranch: "main", workspacePolicy: "worktree", priority: 1,
	});
	return id;
};

// Fixture limits of the project policy, not production defaults: wide enough that no call is refused by a limit, every one set (an unset
// limit leaves a child proposal open, CreateChildTasks), the cost ceiling above every agent's declared cost (SelectAgent budget filter).
// SelectAgent and RequestReview write a capacity claim for every task they route, and nothing in a measurement releases it (production releases it when
// the task leaves the states that hold an agent). So every limit that counts claims is set above all the calls the two claiming cases make:
// 2 cases x capacityOf(200) inputs, times 2 for a case prepared again. Limits of 50, 10 and 100 refused SelectAgent from its 51st call (phase 5a).
const CLAIM_ROOM = 2 * 2 * capacityOf(200);
const seedPolicy = async (seed: Seed, projectId: string): Promise<void> => {
	await seed.insert(executionPolicies).values({
		id: randomUUID(), projectId, version: 1, network: { mode: "restricted" }, maxConcurrentTasks: CLAIM_ROOM, maxTasksPerAgent: CLAIM_ROOM, maxRunSeconds: 3600,
		maxTokens: 10_000_000, maxCost: "1000", currency: "USD", maxAutoFixes: 1, maxAttempts: 3, maxReworkRounds: 2, maxChildDepth: 3, maxChildrenPerTask: 20,
	});
};

interface TaskSeed { readonly id: string; readonly status?: string; readonly criteria?: readonly unknown[]; readonly constraints?: unknown }
const seedTasks = async (seed: Seed, projectId: string, specs: readonly TaskSeed[]): Promise<void> => {
	const rows = specs.map((spec, n) => ({
		id: spec.id, projectId, title: `measure task ${n}`, description: "a task of a measurement case", priority: 1, status: spec.status ?? "CREATED", currentRevision: 1,
		workflowId: `task-${spec.id}`, depth: 0, originType: "owner", pauseRequested: false, stopping: false, endUnconfirmed: false,
	}));
	for (const chunk of batches(rows)) await seed.insert(tasks).values(chunk);
	const revisions = specs.map((spec) => ({
		id: randomUUID(), taskId: spec.id, revisionNumber: 1, requirements: "Do the work described by the task and report the result.",
		acceptanceCriteria: [...(spec.criteria ?? [])], constraints: spec.constraints ?? {}, changeReason: "initial",
	}));
	for (const chunk of batches(revisions)) await seed.insert(taskRevisions).values(chunk);
};
const freshTasks = async (seed: Seed, projectId: string, n: number, over: Omit<TaskSeed, "id"> = {}): Promise<string[]> => {
	const ids = newIds(n);
	await seedTasks(seed, projectId, ids.map((id) => ({ id, ...over })));
	return ids;
};

interface RunSeed {
	readonly taskId: string;
	readonly role: "planner" | "implementer" | "reviewer";
	readonly agentId?: string | null;
	readonly executionId?: string | null;
	readonly attemptNumber?: number | null;
	readonly status?: string;
	readonly usageMetrics?: unknown;
}
/** Seeds task_runs rows; returns their ids in order. */
const seedRuns = async (seed: Seed, runs: readonly RunSeed[]): Promise<string[]> => {
	const ids = newIds(runs.length);
	const rows = runs.map((run, n) => ({
		id: ids[n]!, taskId: run.taskId, role: run.role, agentId: run.agentId ?? null, executionId: run.executionId === undefined ? randomUUID() : run.executionId,
		attemptNumber: run.attemptNumber ?? null, status: run.status ?? "finished", startedAt: new Date(), finishedAt: new Date(), usageMetrics: run.usageMetrics ?? null,
	}));
	for (const chunk of batches(rows)) await seed.insert(taskRuns).values(chunk);
	return ids;
};

// The roster: 20 enabled agents of four providers, one online machine that runs their adapter, as in the plan ("20 agents"). Fixed ids, written
// once, so SelectAgent sees exactly 20 agents whichever case prepared first; RequestReview, RecordRun, RecordReview and ChooseBlockHandler read
// the same rows. Provider cycles claude, codex, gemini, local (agent k has provider k mod 4), so there are always reviewers of another provider.
const ROSTER_SIZE = 20;
const PROVIDERS = ["claude", "codex", "gemini", "local"] as const;
const rosterAgentId = (k: number): string => `5eed0000-0000-4000-8000-${String(k + 1).padStart(12, "0")}`;
const ROSTER_WORKER_ID = "5eed0000-0000-4000-8000-00000000f001";
/** Fixed last heartbeat of every worker the cases seed; MachineLiveness measures `now` relative to it. */
const HEARTBEAT_AT = new Date("2031-01-01T00:00:00.000Z");
const rosters = new WeakMap<object, Promise<void>>();
const ensureRoster = (seed: Seed, key: object): Promise<void> => {
	let ready = rosters.get(key);
	if (ready === undefined) {
		ready = (async () => {
			await seed.insert(agents).values(Array.from({ length: ROSTER_SIZE }, (_, k) => ({
				id: rosterAgentId(k), name: `measure-agent-${k}`, provider: PROVIDERS[k % PROVIDERS.length]!, adapterType: "cli",
				capabilities: { verified: ["code", "review"], tools: ["read", "edit", "shell"], needsNetwork: false, platforms: ["linux"], cost: 1 + k, roles: ["implementer", "reviewer", "planner"] },
				enabled: true, concurrencyLimit: CLAIM_ROOM, configuration: {},
			}))).onConflictDoNothing();
			await seed.insert(workers).values({
				id: ROSTER_WORKER_ID, name: "measure-roster-worker", platform: "linux", capabilities: { adapters: ["cli"] }, version: "measure", contractVersion: CONTRACT_VERSION,
				lastSeenAt: HEARTBEAT_AT, status: "online", concurrencyLimit: CLAIM_ROOM,
			}).onConflictDoNothing();
		})();
		rosters.set(key, ready);
		ready.catch(() => rosters.delete(key));
	}
	return ready;
};

const upsertSettings = async (seed: Seed, entries: readonly (readonly [string, unknown])[]): Promise<void> => {
	for (const chunk of batches(entries)) {
		await seed.insert(settings).values(chunk.map(([key, value]) => ({ key, value, source: "measure:local-cases" }))).onConflictDoUpdate({
			target: settings.key, set: { value: sql`excluded.value`, source: sql`excluded.source`, rowVersion: sql`${settings.rowVersion} + 1` },
		});
	}
};

// The key set the Control Worker loads at start (plan section 3.5): the activity timeouts of the catalog, liveness, lifecycle, stop and
// chiefEngineer keys, 77 in all. The values are plausible fixture numbers of the right kind, not measured ones (LoadSettings cost does not
// depend on the value, only on the number of rows and their jsonb size).
const SETTING_KEYS: readonly string[] = [...allTimeoutKeys(), ...LIVENESS_SETTING_KEYS, ...REQUIRED_LIFECYCLE_KEYS, ...STOP_SETTING_KEYS, ...ENGINEER_SETTING_KEYS];
const settingValue = (key: string): unknown => {
	const timeout = /^act\.\w+\.([SQHC])$/.exec(key)?.[1];
	if (timeout !== undefined) return { S: 10, Q: 30, H: 15, C: 120 }[timeout];
	const fixed: Record<string, unknown> = {
		"liveness.intervalSeconds": 15, "liveness.silenceSeconds": 60, "attempt.max": 3, "rework.maxRounds": 2, "autoFix.max": 1,
		"stop.orderSeconds": 30, "chiefEngineer.model": "sonnet", "chiefEngineer.maxSeconds": 120,
	};
	if (!(key in fixed)) throw new Error(`no fixture value for setting ${key}`);
	return fixed[key];
};
const seedSettingKeys = (seed: Seed, keys: readonly string[]): Promise<void> => upsertSettings(seed, keys.map((key) => [key, settingValue(key)] as const));

/** n decisions of an active owner on one task, each with its outbox row, in one transaction (the pair the API writes). */
const seedDecisions = async (env: LocalEnv, seed: Seed, taskId: string, n: number): Promise<string[]> => {
	const ownerId = randomUUID();
	await env.admin`INSERT INTO owners (id, name) VALUES (${ownerId}, ${"measure owner"})`;
	const ids = newIds(n);
	const outboxIds = newIds(n);
	await seed.transaction(async (tx) => {
		const outbox = ids.map((decisionId, k) => ({ id: outboxIds[k]!, kind: "deliver_decision", taskId, decisionId, payload: { decision_id: decisionId }, state: "pending", attempts: 0 }));
		for (const chunk of batches(outbox)) await tx.insert(outboxEvents).values(chunk);
		const decisions = ids.map((id, k) => ({
			id, taskId, kind: "pause", actorId: ownerId, engineerRunId: null, channel: "client", idempotencyKey: `key-${id}`, requestHash: "h", deliveryState: "recorded",
			outboxId: outboxIds[k]!, revisionNumber: null, payload: {},
		}));
		for (const chunk of batches(decisions)) await tx.insert(taskDecisions).values(chunk);
	});
	return ids;
};

const lorem = (n: number, seed: string): string => `${seed} ${"the quick brown fox jumps over the lazy dog ".repeat(Math.ceil(n / 44))}`.slice(0, n);

// ---------------------------------------------------------------------------------------------------------------------------------
// The cases
// ---------------------------------------------------------------------------------------------------------------------------------

interface Spec {
	readonly name: ActivityName;
	readonly samples: number;
	readonly note: string;
	/** Seeds the rows and returns `capacity` inputs. */
	build(capacity: number): Promise<readonly unknown[]>;
}

const makeCase = (spec: Spec): LocalCase => {
	let inputs: readonly unknown[] = [];
	let sizes: number[] = [];
	return {
		name: spec.name, samples: spec.samples, note: spec.note,
		prepare: async () => {
			inputs = await spec.build(capacityOf(spec.samples));
			sizes = [];
		},
		input: (i) => {
			if (!Number.isInteger(i) || i < 0 || i >= inputs.length) throw new RangeError(`${spec.name}: no input ${i} (prepared: ${inputs.length})`);
			return inputs[i];
		},
		inputSize: (i) => (sizes[i] ??= Buffer.byteLength(JSON.stringify(inputs[i]))),
	};
};

/** Active registry records the gate's search reads: the order of a small standing registry, not a measured size (the search time grows little with it at this size). */
const GATE_RECORDS = 300;
const GATE_WORDS = ["turbine", "gasket", "flange", "bearing", "coolant", "manifold", "piston", "valve", "rotor", "sensor"] as const;
/** Text of record k; every record has its own word `gk<k>x`, so a question made of this text finds that record. */
const gateRecordText = (k: number): string => `${GATE_WORDS[k % GATE_WORDS.length]} ${GATE_WORDS[(k * 7 + 3) % GATE_WORDS.length]} ${GATE_WORDS[(k * 3 + 1) % GATE_WORDS.length]} gk${k}x`;
const gateRecordsReady = new WeakMap<object, Promise<void>>();
/** Seeds the active records once per database (as the migrator: the records of the gate's registry are written by the registry service, not by af_control). */
const ensureGateRecords = (env: LocalEnv): Promise<void> => {
	let ready = gateRecordsReady.get(env.admin);
	if (ready === undefined) {
		ready = (async () => {
			const have = Number((await env.admin`SELECT count(*)::int AS n FROM registry_records WHERE source_ref LIKE 'measure-gate-%'`)[0]!.n);
			if (have >= GATE_RECORDS) return;
			const rows = Array.from({ length: GATE_RECORDS }, (_, k) => ({ id: randomUUID(), k, text: gateRecordText(k) }));
			for (const chunk of batches(rows)) {
				await env.admin`INSERT INTO registry_records (id, kind, authority, status, scope_type, category, problem, decision, reuse, source, source_ref, created_by) SELECT x.id::uuid, 'decision', 'owner', 'draft', 'global', 'general', x.text, x.text, 'standing', 'import', 'measure-gate-' || x.k, '{}'::jsonb FROM json_to_recordset(${JSON.stringify(chunk)}::json) AS x(id text, k int, text text)`;
			}
			await env.admin`UPDATE registry_records SET status = 'active', status_changed_at = now(), status_changed_by = '{}'::jsonb WHERE source_ref LIKE 'measure-gate-%' AND status = 'draft'`;
		})();
		gateRecordsReady.set(env.admin, ready);
		ready.catch(() => gateRecordsReady.delete(env.admin));
	}
	return ready;
};

const BLOCK_KINDS = ["scope", "dependency", "execution", "usage_limit", "agent_question", "check_environment", "rework_limit"] as const;
const NOTICE_TYPES = ["task_blocked", "approval_required", "no_eligible_agent", "retry_limit_exceeded", "cleanup_stuck"] as const;
const idleProjection = { currentRevision: 1, blockKind: null, blockReason: null, blockHandler: null, resumeTo: null, pauseRequested: false, stopping: false, endUnconfirmed: false, assignedAgentId: null, completed: false };
/** Seconds after HEARTBEAT_AT of the two ticks MachineLiveness alternates: inside and past `liveness.silenceSeconds` (60). */
const TICK_FRESH_MS = 10_000;
const TICK_SILENT_MS = 120_000;
const REVIEW_STEPS = ["review", "answers", "settled"] as const;

export const localCases = (env: LocalEnv): LocalCase[] => {
	const seed: Seed = drizzle(env.admin);
	const roster = () => ensureRoster(seed, env.admin);

	return [
		makeCase({
			name: "PrepareTask", samples: 200, note: "a task with its project and its first revision (3 acceptance criteria); revision 1",
			build: async (n) => {
				const projectId = await seedProject(seed, "prepare-task");
				const criteria = [1, 2, 3].map((k) => ({ id: `crit-${k}`, text: `criterion ${k}` }));
				return (await freshTasks(seed, projectId, n, { criteria })).map((taskId) => ({ taskId, revision: 1 }));
			},
		}),
		makeCase({
			name: "ResolveDependencies", samples: 200, note: "a task at the head of a dependency chain of 5 (6 tasks); its direct dependency alternates between accepted and running",
			build: async (n) => {
				const projectId = await seedProject(seed, "resolve-dependencies");
				const chains = Array.from({ length: n }, () => newIds(6));
				await seedTasks(seed, projectId, chains.flatMap((chain, i) => chain.map((id, k) => ({ id, status: k === 0 ? "WAITING_DEPENDENCIES" : k === 1 && i % 2 === 1 ? "RUNNING" : "ACCEPTED" }))));
				const edges = chains.flatMap((chain) => chain.slice(0, 5).map((id, k) => ({ taskId: id, dependsOnTaskId: chain[k + 1]!, dependencyType: "requires_accepted" })));
				for (const chunk of batches(edges)) await seed.insert(taskDependencies).values(chunk);
				return chains.map((chain) => ({ taskId: chain[0]! }));
			},
		}),
		makeCase({
			name: "SelectAgent", samples: 200, note: "20 agents, one online machine, a project policy and a project routing rule; a routable task, attempt 1",
			build: async (n) => {
				await roster();
				const projectId = await seedProject(seed, "select-agent");
				await seedPolicy(seed, projectId);
				await seed.insert(routingRules).values({ id: randomUUID(), projectId, position: 1, match: {}, preferredAgentIds: [rosterAgentId(3)] });
				return (await freshTasks(seed, projectId, n, { status: "READY", constraints: { role: "implementer" } })).map((taskId) => ({ taskId, attempt: 1 }));
			},
		}),
		makeCase({
			name: "ReadDecision", samples: 200, note: "a recorded `pause` decision of an active owner on a task that allows it",
			build: async (n) => {
				const projectId = await seedProject(seed, "read-decision");
				const [taskId] = await freshTasks(seed, projectId, 1);
				return (await seedDecisions(env, seed, taskId!, n)).map((decisionId) => ({ decisionId }));
			},
		}),
		makeCase({
			name: "RecordDecisionOutcome", samples: 200, note: "an unresolved decision; every 4th call records a refusal, the others `applied`",
			build: async (n) => {
				const projectId = await seedProject(seed, "record-decision-outcome");
				const [taskId] = await freshTasks(seed, projectId, 1);
				return (await seedDecisions(env, seed, taskId!, n)).map((decisionId, i) => i % 4 === 3
					? { decisionId, outcome: "refused", refusalReason: "not_allowed_in_state" } : { decisionId, outcome: "applied" });
			},
		}),
		makeCase({
			name: "PersistTaskEvent", samples: 200, note: "the commit of a CREATED -> PLANNING move with its projection and the expected baseline, one fresh task per call",
			build: async (n) => {
				const projectId = await seedProject(seed, "persist-task-event");
				return (await freshTasks(seed, projectId, n)).map((taskId) => ({
					id: randomUUID(), taskId, runId: null, eventType: "task_moved", actorType: "workflow", actorId: null, payload: { from: "CREATED", to: "PLANNING", attempt: 1 },
					correlationId: null, dedupeKey: `measure:${taskId}:planning`,
					projection: { status: "PLANNING", ...idleProjection } satisfies TaskProjection, expect: { status: "CREATED", ...idleProjection } satisfies TaskProjection,
				}));
			},
		}),
		makeCase({
			name: "NotifyUser", samples: 200, note: "a new notice (fresh id and dedup key, five event types), so the call opens a row",
			build: async (n) => {
				const projectId = await seedProject(seed, "notify-user");
				const [taskId] = await freshTasks(seed, projectId, 1);
				const tag = randomUUID().slice(0, 8);
				return Array.from({ length: n }, (_, i) => ({ id: randomUUID(), eventType: NOTICE_TYPES[i % NOTICE_TYPES.length]!, dedupKey: `measure:${tag}:${i}`, taskId: taskId!, workerId: null }));
			},
		}),
		makeCase({
			name: "CreateChildTasks", samples: 100, note: "a proposal of 5 children (a small dependency graph) of a planning task whose planner run has measured usage; policy limits and the budget roll-up all hold",
			build: async (n) => {
				const projectId = await seedProject(seed, "create-child-tasks");
				await seedPolicy(seed, projectId);
				const criteria = [1, 2, 3, 4, 5].map((k) => ({ id: `crit-${k}`, text: `criterion ${k}` }));
				const parents = await freshTasks(seed, projectId, n, { status: "PLANNING", criteria });
				const executions = newIds(n);
				await seedRuns(seed, parents.map((taskId, i) => ({ taskId, role: "planner" as const, executionId: executions[i]!, attemptNumber: 1, usageMetrics: { tokens_in: 12_000, tokens_out: 3_000, cost_estimate: 0.4 } })));
				return parents.map((parentTaskId, i) => {
					const [p0, p1, p2, p3, p4] = newIds(5) as [string, string, string, string, string];
					const proposal = (id: string, k: number, dependsOn: string[]) => ({ id, title: `child ${k}`, requirements: lorem(240, `requirements of child ${k}`), covers: [`crit-${k}`], ...(dependsOn.length > 0 ? { dependsOn } : {}) });
					return { parentTaskId, executionId: executions[i]!, proposals: [proposal(p0, 1, []), proposal(p1, 2, [p0]), proposal(p2, 3, [p0]), proposal(p3, 4, [p1, p2]), proposal(p4, 5, [])] };
				});
			},
		}),
		makeCase({
			name: "RequestReview", samples: 200, note: "a verifying task with one finished implementer run (provider claude), round 1, two passed mandatory checks; 20 agents to pick a reviewer from",
			build: async (n) => {
				await roster();
				const projectId = await seedProject(seed, "request-review");
				const taskIds = await freshTasks(seed, projectId, n, { status: "VERIFYING" });
				await seedRuns(seed, taskIds.map((taskId) => ({ taskId, role: "implementer" as const, agentId: rosterAgentId(0), attemptNumber: 1 })));
				const checks = [{ name: "unit tests", mandatory: true, status: "passed" }, { name: "lint", mandatory: true, status: "passed" }, { name: "coverage", mandatory: false, status: "not_run" }];
				// The reviewer's place is claimed on the machine of the implementer's run: the roster machine, as the activity measures in production (pick and claim).
				return taskIds.map((taskId) => ({ taskId, round: 1, checks, repairAttempted: false, machineId: ROSTER_WORKER_ID }));
			},
		}),
		makeCase({
			name: "RecordRun", samples: 200,
			note: "pairs of calls on a fresh execution: an even call creates the run (running, with its worktree record), the next odd call ends it (finished); call i follows call i-1",
			build: async (n) => {
				await roster();
				const projectId = await seedProject(seed, "record-run");
				const pairs = Math.ceil(n / 2);
				const taskIds = await freshTasks(seed, projectId, pairs, { status: "ASSIGNED" });
				const executions = newIds(pairs);
				return Array.from({ length: n }, (_, i) => {
					const pair = Math.floor(i / 2);
					const base = { taskId: taskIds[pair]!, executionId: executions[pair]!, role: "implementer", agentId: rosterAgentId(0), workerId: ROSTER_WORKER_ID, attemptNumber: 1 };
					return i % 2 === 0
						? { ...base, status: "running", workspace: { repository: "https://example.invalid/measure/record-run.git", baseCommit: "0123456789abcdef0123456789abcdef01234567", worktreePath: `/worktrees/${executions[pair]!}` } }
						: { ...base, status: "finished" };
				});
			},
		}),
		makeCase({
			name: "RecordReview", samples: 200, note: "the three steps in turn (review with 3 findings, the implementer's answers, the settling review), each on a fresh task with its implementer and reviewer runs",
			build: async (n) => {
				await roster();
				const projectId = await seedProject(seed, "record-review");
				const taskIds = await freshTasks(seed, projectId, n, { status: "VERIFYING" });
				const reviewer = rosterAgentId(1);
				const implementerExecutions = newIds(n);
				const firstRuns = newIds(n);
				const secondRuns = newIds(n);
				await seedRuns(seed, taskIds.map((taskId, i) => ({ taskId, role: "implementer" as const, agentId: rosterAgentId(0), attemptNumber: 1, executionId: implementerExecutions[i]! })));
				const reviewerRunIds = await seedRuns(seed, taskIds.flatMap((taskId, i) => [
					{ taskId, role: "reviewer" as const, agentId: reviewer, executionId: firstRuns[i]! },
					{ taskId, role: "reviewer" as const, agentId: reviewer, executionId: secondRuns[i]! },
				]));
				// The first review of a task exists beforehand for the steps that refer to it: `answers` and `settled`.
				const firstReviewIds = newIds(n);
				const findings = [{ key: "f1", kind: "defect", text: "a defect of the change" }, { key: "f2", kind: "suggestion", text: "a suggestion" }];
				const priors = taskIds.flatMap((taskId, i) => REVIEW_STEPS[i % REVIEW_STEPS.length] === "review" ? []
					: [{ id: firstReviewIds[i]!, taskId, runId: reviewerRunIds[2 * i]!, reviewerId: reviewer, round: 1, disputesReviewId: null, verdict: "fail", findings }]);
				for (const chunk of batches(priors)) await seed.insert(taskReviews).values(chunk);
				return taskIds.map((taskId, i) => {
					const step = REVIEW_STEPS[i % REVIEW_STEPS.length]!;
					if (step === "review") {
						return { step, taskId, reviewId: randomUUID(), executionId: firstRuns[i]!, reviewerId: reviewer, round: 1, verdict: "fail",
							findings: [{ key: "f1", kind: "defect", text: lorem(200, "a defect") }, { key: "f2", kind: "requirement_change", text: lorem(120, "a requirement") }, { key: "f3", kind: "suggestion", text: lorem(80, "a suggestion") }] };
					}
					if (step === "answers") {
						return { step, reviewId: firstReviewIds[i]!, executionId: implementerExecutions[i]!, answers: [{ key: "f1", outcome: "accepted", reason: "fixed" }, { key: "f2", outcome: "disputed", reason: "out of scope" }] };
					}
					return { step, taskId, reviewId: randomUUID(), disputesReviewId: firstReviewIds[i]!, executionId: secondRuns[i]!, reviewerId: reviewer, round: 2,
						outcomes: [{ key: "f1", outcome: "confirmed", reason: "still a defect" }, { key: "f2", outcome: "dismissed", reason: "out of scope" }] };
				});
			},
		}),
		makeCase({
			name: "LoadSettings", samples: 200, note: `one snapshot of the ${SETTING_KEYS.length} keys of the Control Worker start (activity timeouts, liveness, lifecycle, stop, chiefEngineer)`,
			build: async (n) => {
				await seedSettingKeys(seed, SETTING_KEYS);
				return Array.from({ length: n }, () => ({ keys: SETTING_KEYS }));
			},
		}),
		makeCase({
			name: "RecordPrecedent", samples: 100,
			note: "a draft precedent of a project scope through RegistryService (no embedder in this path), a fresh run and one of the three cases per call; the result is cut to id, kind, status",
			build: async (n) => {
				const projectId = await seedProject(seed, "record-precedent");
				const [taskId] = await freshTasks(seed, projectId, 1);
				const runIds = await seedRuns(seed, Array.from({ length: n }, () => ({ taskId: taskId!, role: "implementer" as const })));
				const cases = ["dispute", "block", "question"] as const;
				return runIds.map((runId, i): RecordPrecedentInput => ({
					taskId: taskId!, runId, case: cases[i % cases.length]!, kind: "precedent", scope: { type: "project", projectId }, category: "general",
					problem: lorem(300, `problem ${i}`), decision: lorem(200, `decision ${i}`), grounds: lorem(150, "grounds"), consequences: lorem(100, "consequences"),
					summary: `summary ${i}`, evidence: { source: "measure" },
				}));
			},
		}),
		makeCase({
			name: "AskQuestionGate", samples: 200,
			note: `a question of an agent (kind agent_question) with its inquiry, token and run; the real registry search with no embedder (the production path of the activity) over ${GATE_RECORDS} active records, registry.gateTimeoutMs ${OWNER_INPUTS.gateTimeoutMs}; every 5th question is the text of a record (the gate attaches the hits, up to the search limit, to the inquiry), the others pass`,
			build: async (n) => {
				await upsertSettings(seed, [["registry.gateTimeoutMs", OWNER_INPUTS.gateTimeoutMs]]);
				await ensureGateRecords(env);
				const projectId = await seedProject(seed, "ask-question-gate");
				const taskIds = await freshTasks(seed, projectId, n, { status: "RUNNING" });
				const executions = newIds(n);
				const runIds = await seedRuns(seed, taskIds.map((taskId, i) => ({ taskId, role: "implementer" as const, executionId: executions[i]!, attemptNumber: 1, status: "running" })));
				const tokenId = randomUUID();
				const sessionRef = `measure-gate-${tokenId.slice(0, 8)}`;
				await env.admin`INSERT INTO api_tokens (id, name, role, session_ref, prefix, token_hash) VALUES (${tokenId}, ${"measure gate token"}, 'registry', ${sessionRef}, ${sessionRef}, ${sessionRef})`;
				const inquiryIds = newIds(n);
				for (const chunk of batches(inquiryIds.map((id, i) => ({ id, run: runIds[i]! })))) {
					await env.admin`INSERT INTO registry_inquiries (id, token_id, session_ref, run_id, project_id, problem, category) SELECT x.id::uuid, ${tokenId}::uuid, ${sessionRef}, x.run::uuid, ${projectId}::uuid, 'a question of an agent', 'general' FROM json_to_recordset(${JSON.stringify(chunk)}::json) AS x(id text, run text)`;
				}
				return taskIds.map((taskId, i) => ({
					taskId, executionId: executions[i]!, kind: "agent_question", inquiryId: inquiryIds[i]!, tokenId, sessionRef,
					question: i % 5 === 0 ? gateRecordText(Math.floor(i / 5) % GATE_RECORDS) : `${lorem(160, `which of the two options should ${i} take`)}`,
				}));
			},
		}),
		makeCase({
			name: "ReadBlockFacts", samples: 200,
			note: "the seven block kinds in turn; it reads the chief engineer's agent, the workers and the policy, and a usage limit also the enabled agents",
			build: async (n) => {
				await roster();
				await upsertSettings(seed, [[CHIEF_ENGINEER_AGENT_KEY, rosterAgentId(2)]]);
				return Array.from({ length: n }, (_, i) => ({ kind: BLOCK_KINDS[i % BLOCK_KINDS.length]! }));
			},
		}),
		makeCase({
			name: "ChooseBlockHandler", samples: 200,
			note: "the seven block kinds in turn (an agent's question raised by a question on every other scope), the chief engineer available: a pure decision over its input, no read",
			build: async (n) => Array.from({ length: n }, (_, i) => ({ kind: BLOCK_KINDS[i % BLOCK_KINDS.length]!, engineerAvailable: true, ...(i % 2 === 0 ? { raisedByQuestion: true } : {}) })),
		}),
		makeCase({
			name: "CaptureRegulationVersion", samples: 200,
			note: "a run with no regulation version captured, an active regulation version exists; each call captures it into a fresh run",
			build: async (n) => {
				const projectId = await seedProject(seed, "capture-regulation");
				const [taskId] = await freshTasks(seed, projectId, 1);
				const active = await env.admin`SELECT id FROM regulation_versions WHERE status = 'active' LIMIT 1`;
				if (active.length === 0) {
					const id = randomUUID();
					await env.admin`INSERT INTO regulation_versions (id, status) VALUES (${id}, 'draft')`;
					await env.admin`UPDATE regulation_versions SET status = 'active' WHERE id = ${id}`;
				}
				return (await seedRuns(seed, Array.from({ length: n }, () => ({ taskId: taskId!, role: "implementer" as const, status: "running" })))).map((runId) => ({ runId }));
			},
		}),
		makeCase({
			name: "MachineLiveness", samples: 200,
			note: "a pass over 50 `workers` rows; the ticks alternate between inside and past the silence limit, so after a first pass that changes nothing every call flips all 50 workers (offline with a notice, then online again, notice resolved); call i follows call i-1",
			build: async (n) => {
				await upsertSettings(seed, LIVENESS_SETTING_KEYS.map((key) => [key, settingValue(key)] as const));
				const existing = Number((await env.admin`SELECT count(*)::int AS n FROM workers`)[0]!.n);
				const missing = Math.max(0, 50 - existing);
				await seed.insert(workers).values(Array.from({ length: missing }, (_, k) => ({
					id: randomUUID(), name: `measure-liveness-${randomUUID().slice(0, 8)}-${k}`, platform: "linux", capabilities: { adapters: ["cli"] }, version: "measure",
					contractVersion: CONTRACT_VERSION, status: "online", concurrencyLimit: 10,
				})));
				// A repeatable start: every worker online and fresh as of HEARTBEAT_AT, no open offline notice left by an earlier run.
				await seed.update(workers).set({ status: "online", lastSeenAt: HEARTBEAT_AT, contractVersion: CONTRACT_VERSION, rowVersion: sql`${workers.rowVersion} + 1` }).where(sql`${workers.status} <> 'disabled'`);
				await env.admin`UPDATE notifications SET state = 'resolved', resolved_at = now() WHERE event_type = 'worker_offline' AND state = 'open'`;
				return Array.from({ length: n }, (_, i) => ({ now: new Date(HEARTBEAT_AT.getTime() + (i % 2 === 0 ? TICK_FRESH_MS : TICK_SILENT_MS)).toISOString(), contractVersion: CONTRACT_VERSION }));
			},
		}),
	];
};
