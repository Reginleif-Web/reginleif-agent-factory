// The `wake` outbox rows (temporal.md "Wake-ups", database.md "Wake rows"): a task that waits (WAITING_DEPENDENCIES, or ASSIGNED / PLANNING
// after NoEligibleAgent) is told to look again by a `wake` row that PostgreSQL writes in the transaction of the change that can free it.
// This file checks the writer on a real database, without Temporal: which change writes a row for which waiting task (and for no other),
// that the row is part of its cause's transaction (a rolled-back cause leaves none), that several causes of one transaction give one
// row per task, and the time-based cause, a usage-limit gate that has run out (the settle function the Control Worker calls).
// The end-to-end path (relay and workflow) is tests/task-wake.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { beforeEach, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "../db/migrate.ts";
import { MACHINE_EXCLUSIVE_ADAPTER_TYPES } from "../adapters/machine-exclusive.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { seedAcceptance } from "./review-evidence.ts";

const bench = databaseBench(import.meta.url);
let sql: ReturnType<typeof connectBench>;
let controlSql: ReturnType<typeof connectBench>;
let controlRepo: Repo;

const agent = randomUUID();
const limitedWorker = randomUUID();
const freeWorker = randomUUID();
/** Two projects per test: the capacity of one is not the capacity of the other. */
let project = "";
let otherProject = "";

const newProject = async (withRepository = true): Promise<string> => {
	const id = randomUUID();
	await sql`INSERT INTO projects(id, name, repository_url, default_branch, workspace_policy) VALUES (${id}, ${`wake-${id}`}, ${withRepository ? "https://example.invalid/repo.git" : null}, 'main', 'worktree')`;
	return id;
};
const insertTask = async (projectId: string, status: string): Promise<string> => {
	const id = randomUUID();
	await sql`INSERT INTO tasks(id, project_id, title, status, origin_type, depth, workflow_id, current_revision) VALUES (${id}, ${projectId}, 'wake-causes', ${status}, 'owner', 0, ${`task-${id}`}, 1)`;
	return id;
};
const dependsOn = async (task: string, dependency: string): Promise<void> => {
	await sql`INSERT INTO task_dependencies(task_id, depends_on_task_id, dependency_type) VALUES (${task}, ${dependency}, 'requires_accepted')`;
};
const insertRun = async (task: string, worker: string, status: string): Promise<string> => {
	const id = randomUUID();
	await sql`INSERT INTO task_runs(id, task_id, role, agent_id, worker_id, execution_id, status, attempt_number) VALUES (${id}, ${task}, 'implementer', ${agent}, ${worker}, ${randomUUID()}, ${status}, 1)`;
	return id;
};

/** The capacity claim SelectAgent writes for a routed task (migration 0022); the default pair is an agent and a machine without limits. */
const claim = async (task: string, projectId: string | null, options: { agentId?: string; worker?: string; exclusiveKey?: string | null } = {}): Promise<string> => {
	const id = randomUUID();
	await sql`INSERT INTO capacity_claims(id, decision_key, task_id, project_id, agent_id, worker_id, exclusive_key) VALUES (${id}, ${`wake-test:${id}`}, ${task}, ${projectId}, ${options.agentId ?? agent}, ${options.worker ?? freeWorker}, ${options.exclusiveKey ?? null})`;
	return id;
};
/** A task that holds a place: its state and its claim. */
const holding = async (projectId: string, status: string, options: Parameters<typeof claim>[2] = {}): Promise<string> => {
	const id = await insertTask(projectId, status);
	await claim(id, projectId, options);
	return id;
};

/** The highest outbox `seq` now: the mark a test reads the rows after. */
const mark = async (): Promise<bigint> => BigInt((await sql<{ s: string }[]>`SELECT coalesce(max(seq), 0)::text AS s FROM outbox_events`)[0]!.s);
const wakesAfter = async (since: bigint): Promise<string[]> =>
	(await sql<{ task_id: string }[]>`SELECT task_id FROM outbox_events WHERE kind = 'wake' AND seq > ${since.toString()}::bigint ORDER BY task_id`).map((r) => r.task_id);
/** Runs `cause` and returns the tasks that got a wake row because of it, sorted. */
const woken = async (cause: () => Promise<unknown>): Promise<string[]> => {
	const since = await mark();
	await cause();
	return wakesAfter(since);
};
const sorted = (...tasks: string[]): string[] => [...tasks].sort();

before(async () => {
	const ready = await bench;
	await migrate({ url: ready.migratorUrl });
	sql = connectBench(ready.migratorUrl);
	controlSql = connectBench(ready.controlUrl);
	controlRepo = createRepo(drizzle(controlSql));
	await sql`INSERT INTO agents(id, name, provider, adapter_type, enabled) VALUES (${agent}, 'wake-agent', 'claude', 'claude', true)`;
	await sql`INSERT INTO workers(id, name, platform, status, concurrency_limit, capabilities) VALUES (${limitedWorker}, 'limited', 'linux', 'online', 1, ${jsonb({ adapters: ["claude"] })}::text::jsonb), (${freeWorker}, 'free', 'linux', 'online', NULL, ${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
});

// Every test starts with no task that waits or holds anything (the retirement of the earlier tests' tasks is itself a set of causes, read before the test's own mark).
beforeEach(async () => {
	await sql`UPDATE tasks SET status = 'CANCELLED', resume_to = NULL WHERE status NOT IN ('ACCEPTED', 'REJECTED', 'CANCELLED', 'FAILED') AND origin_type <> 'standing'`;
	project = await newProject();
	otherProject = await newProject();
});

describe("a dependency settles: the dependents that wait are woken", () => {
	// A state each final state is legally reached from (task_transitions).
	const reachedFrom = { ACCEPTED: "AWAITING_APPROVAL", REJECTED: "AWAITING_APPROVAL", CANCELLED: "AWAITING_APPROVAL", FAILED: "VERIFYING" } as const;
	for (const [final, from] of Object.entries(reachedFrom)) {
		test(`the dependency ends ${final}: its dependents in WAITING_DEPENDENCIES and READY get a row, nobody else`, async () => {
			const dependency = await insertTask(project, from);
			if (final === "ACCEPTED") await seedAcceptance(sql, dependency);
			const waiting = await insertTask(project, "WAITING_DEPENDENCIES");
			const ready = await insertTask(project, "READY");
			const running = await insertTask(project, "RUNNING");
			const removedEdge = await insertTask(project, "WAITING_DEPENDENCIES");
			await insertTask(project, "WAITING_DEPENDENCIES");
			for (const task of [waiting, ready, running, removedEdge]) await dependsOn(task, dependency);
			await sql`UPDATE task_dependencies SET removed_at = now() WHERE task_id = ${removedEdge}`;
			const got = await woken(() => sql`UPDATE tasks SET status = ${final} WHERE id = ${dependency}`);
			assert.deepEqual(got, sorted(waiting, ready), "the waiting dependent and the READY one; not the running one, not the removed edge, not an unrelated task");
		});
	}

	test("a dependency edge that is removed wakes its dependent", async () => {
		const dependency = await insertTask(project, "RUNNING");
		const waiting = await insertTask(project, "WAITING_DEPENDENCIES");
		await dependsOn(waiting, dependency);
		assert.deepEqual(await woken(() => sql`UPDATE task_dependencies SET removed_at = now() WHERE task_id = ${waiting}`), [waiting]);
	});

	test("a dependency that moves between states that are not final wakes nobody", async () => {
		const dependency = await insertTask(project, "RUNNING");
		const waiting = await insertTask(project, "WAITING_DEPENDENCIES");
		await dependsOn(waiting, dependency);
		assert.deepEqual(await woken(() => sql`UPDATE tasks SET status = 'VERIFYING' WHERE id = ${dependency}`), []);
	});
});

describe("capacity frees: the tasks that wait for an agent are woken (ASSIGNED and PLANNING, of the scope the capacity belongs to)", () => {
	test("a task that held a claim leaves the holding states: the waiters of its project, not of another, and not itself", async () => {
		const holder = await holding(project, "RUNNING");
		const assigned = await insertTask(project, "ASSIGNED");
		const planning = await insertTask(project, "PLANNING");
		await insertTask(project, "RUNNING");
		await insertTask(otherProject, "ASSIGNED");
		const got = await woken(() => sql`UPDATE tasks SET status = 'PAUSED', resume_to = 'RUNNING' WHERE id = ${holder}`);
		assert.deepEqual(got, sorted(assigned, planning));
	});

	test("a holder that goes on holding (RUNNING to VERIFYING) keeps its claim and frees nothing", async () => {
		const holder = await holding(project, "RUNNING");
		await insertTask(project, "ASSIGNED");
		assert.deepEqual(await woken(() => sql`UPDATE tasks SET status = 'VERIFYING' WHERE id = ${holder}`), []);
	});

	test("a holder that ends in a final state wakes the waiters of its project (a task can be deleted only after that, so it holds nothing then)", async () => {
		const ended = await holding(project, "VERIFYING");
		const waiter = await insertTask(project, "ASSIGNED");
		assert.deepEqual(await woken(() => sql`UPDATE tasks SET status = 'FAILED' WHERE id = ${ended}`), [waiter]);
		assert.deepEqual(await woken(() => sql`UPDATE tasks SET deleted_at = now() WHERE id = ${ended}`), [], "the claim is already released");
	});

	test("a claim on an agent with a concurrency limit, on a machine with one, or on a machine-exclusive adapter wakes the waiters of every project", async () => {
		const limitedAgent = randomUUID();
		await sql`INSERT INTO agents(id, name, provider, adapter_type, enabled, concurrency_limit) VALUES (${limitedAgent}, ${`limited-${limitedAgent}`}, 'claude', 'claude', true, 1)`;
		const here = await insertTask(project, "ASSIGNED");
		const there = await insertTask(otherProject, "PLANNING");
		const onAgent = await holding(project, "RUNNING", { agentId: limitedAgent });
		const onMachine = await holding(project, "RUNNING", { worker: limitedWorker });
		const exclusive = await holding(project, "RUNNING", { exclusiveKey: `codex@${freeWorker}` });
		for (const holder of [onAgent, onMachine, exclusive]) {
			assert.deepEqual(await woken(() => sql`UPDATE tasks SET status = 'PAUSED', resume_to = 'RUNNING' WHERE id = ${holder}`), sorted(here, there));
		}
	});

	test("a claim that a new decision replaces frees its place for the waiters of its project (not for its own task)", async () => {
		const holder = await holding(project, "PLANNING");
		const waiter = await insertTask(project, "ASSIGNED");
		assert.deepEqual(await woken(() => sql`UPDATE capacity_claims SET released_at = now(), release_reason = 'replaced' WHERE task_id = ${holder} AND released_at IS NULL`), [waiter]);
		assert.deepEqual(await woken(() => sql`UPDATE capacity_claims SET release_reason = 'again' WHERE task_id = ${holder}`), [], "a row that is already released is no cause");
	});

	test("a task that holds no claim leaves the holding states: nothing is counted for it, nobody is woken", async () => {
		const holder = await insertTask(project, "RUNNING");
		await insertTask(project, "ASSIGNED");
		assert.deepEqual(await woken(() => sql`UPDATE tasks SET status = 'PAUSED', resume_to = 'RUNNING' WHERE id = ${holder}`), []);
	});

	test("a run that no claim covers, on a machine with a concurrency limit, ends: the waiters of every project", async () => {
		const owner = await insertTask(project, "RUNNING");
		const run = await insertRun(owner, limitedWorker, "running");
		const here = await insertTask(project, "ASSIGNED");
		const there = await insertTask(otherProject, "PLANNING");
		assert.deepEqual(await woken(() => sql`UPDATE task_runs SET status = 'finished' WHERE id = ${run}`), sorted(here, there));
	});

	test("a run that its task's claim covers ends: the run is the cause (it was counted, the claim was not), and the claim it took over ends with it", async () => {
		const owner = await holding(project, "RUNNING", { worker: limitedWorker });
		const run = await insertRun(owner, limitedWorker, "running");
		const waiter = await insertTask(project, "ASSIGNED");
		assert.deepEqual(await woken(() => sql`UPDATE task_runs SET status = 'finished' WHERE id = ${run}`), [waiter]);
		assert.equal((await sql`SELECT 1 FROM capacity_claims WHERE task_id = ${owner} AND released_at IS NULL`).length, 0);
	});

	test("a task that leaves its holding states while its run is live frees nothing: the run still counts, and its end wakes the waiters", async () => {
		const owner = await holding(project, "RUNNING");
		const run = await insertRun(owner, freeWorker, "running");
		const waiter = await insertTask(project, "ASSIGNED");
		assert.deepEqual(await woken(() => sql`UPDATE tasks SET status = 'CANCELLING' WHERE id = ${owner}`), [], "the claim ended, the run counts");
		assert.deepEqual(await woken(() => sql`UPDATE task_runs SET status = 'cancelled' WHERE id = ${run}`), [waiter]);
	});

	test("a run on an agent and a machine without a limit, with an adapter that is not exclusive, ends: the waiters of its project (its limits count the run), not of another", async () => {
		const owner = await insertTask(project, "RUNNING");
		const run = await insertRun(owner, freeWorker, "running");
		const here = await insertTask(project, "ASSIGNED");
		await insertTask(otherProject, "ASSIGNED");
		assert.deepEqual(await woken(() => sql`UPDATE task_runs SET status = 'died' WHERE id = ${run}`), [here]);
	});

	test("a run that is recorded as ended when it is inserted frees its place as well, and ends the claim it took over", async () => {
		const owner = await holding(project, "RUNNING");
		const waiter = await insertTask(project, "ASSIGNED");
		assert.deepEqual(await woken(() => insertRun(owner, freeWorker, "finished")), [waiter]);
		assert.equal((await sql`SELECT 1 FROM capacity_claims WHERE task_id = ${owner} AND released_at IS NULL`).length, 0);
	});

	test("a run of a machine-exclusive adapter ends: the waiters of every project", async () => {
		const codexAgent = randomUUID();
		await sql`INSERT INTO agents(id, name, provider, adapter_type, enabled) VALUES (${codexAgent}, ${`codex-${codexAgent}`}, 'openai', 'codex', true)`;
		const owner = await insertTask(project, "RUNNING");
		const run = randomUUID();
		await sql`INSERT INTO task_runs(id, task_id, role, agent_id, worker_id, execution_id, status, attempt_number) VALUES (${run}, ${owner}, 'implementer', ${codexAgent}, ${freeWorker}, ${randomUUID()}, 'running', 1)`;
		const here = await insertTask(project, "ASSIGNED");
		const there = await insertTask(otherProject, "PLANNING");
		assert.deepEqual(await woken(() => sql`UPDATE task_runs SET status = 'finished' WHERE id = ${run}`), sorted(here, there));
	});

	test("a run that goes from created to running still holds its machine: nobody is woken", async () => {
		const owner = await insertTask(project, "RUNNING");
		const run = await insertRun(owner, limitedWorker, "created");
		await insertTask(project, "ASSIGNED");
		assert.deepEqual(await woken(() => sql`UPDATE task_runs SET status = 'running' WHERE id = ${run}`), []);
	});

	test("the exclusive adapters the run trigger names are the ones routing counts (adapters/machine-exclusive.ts)", async () => {
		const definition = (await sql<{ def: string }[]>`SELECT pg_get_functiondef('af_0027_wake_run_freed'::regproc) AS def`)[0]!.def;
		const named = [...definition.matchAll(/adapter_type IN \(([^)]*)\)/g)].flatMap((m) => [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!));
		assert.deepEqual(named.sort(), [...MACHINE_EXCLUSIVE_ADAPTER_TYPES].sort());
	});
});

describe("the machines, the agents, the policy and the project change what a selection can choose", () => {
	const waiters = async () => ({ assigned: await insertTask(project, "ASSIGNED"), planning: await insertTask(otherProject, "PLANNING") });

	test("a machine comes back online (offline to online), or a new online machine is registered", async () => {
		const machine = randomUUID();
		await sql`INSERT INTO workers(id, name, platform, status, capabilities) VALUES (${machine}, 'sleeper', 'linux', 'offline', '{}'::jsonb)`;
		const { assigned, planning } = await waiters();
		assert.deepEqual(await woken(() => sql`UPDATE workers SET status = 'online' WHERE id = ${machine}`), sorted(assigned, planning));
		assert.deepEqual(await woken(() => sql`INSERT INTO workers(id, name, platform, status, capabilities) VALUES (${randomUUID()}, 'newcomer', 'linux', 'online', '{}'::jsonb)`), sorted(assigned, planning));
		assert.deepEqual(await woken(() => sql`INSERT INTO workers(id, name, platform, status, capabilities) VALUES (${randomUUID()}, 'newcomer-off', 'linux', 'offline', '{}'::jsonb)`), [], "an offline machine adds nothing");
	});

	test("a machine that goes offline, or a heartbeat that changes nothing, wakes nobody", async () => {
		const machine = randomUUID();
		await sql`INSERT INTO workers(id, name, platform, status, capabilities) VALUES (${machine}, 'blinker', 'linux', 'online', ${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
		await waiters();
		assert.deepEqual(await woken(() => sql`UPDATE workers SET status = 'offline' WHERE id = ${machine}`), []);
		assert.deepEqual(await woken(() => sql`UPDATE workers SET status = 'offline', last_seen_at = now(), capabilities = ${jsonb({ adapters: ["claude"] })}::text::jsonb WHERE id = ${machine}`), []);
		assert.equal((await woken(() => sql`UPDATE workers SET status = 'online' WHERE id = ${machine}`)).length, 2, "back online wakes the two waiters");
		assert.deepEqual(await woken(() => sql`UPDATE workers SET last_seen_at = now(), capabilities = ${jsonb({ adapters: ["claude"] })}::text::jsonb WHERE id = ${machine}`), [], "a heartbeat with the same capabilities");
	});

	test("a machine's capabilities, platform or concurrency limit change", async () => {
		const machine = randomUUID();
		await sql`INSERT INTO workers(id, name, platform, status, capabilities) VALUES (${machine}, 'changer', 'linux', 'online', ${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
		const { assigned, planning } = await waiters();
		const expected = sorted(assigned, planning);
		assert.deepEqual(await woken(() => sql`UPDATE workers SET capabilities = ${jsonb({ adapters: ["claude", "codex"] })}::text::jsonb WHERE id = ${machine}`), expected);
		assert.deepEqual(await woken(() => sql`UPDATE workers SET platform = 'windows' WHERE id = ${machine}`), expected);
		assert.deepEqual(await woken(() => sql`UPDATE workers SET concurrency_limit = 4 WHERE id = ${machine}`), expected);
	});

	test("an agent is added enabled, enabled, or changes what it can do", async () => {
		const spare = randomUUID();
		const { assigned, planning } = await waiters();
		const expected = sorted(assigned, planning);
		assert.deepEqual(await woken(() => sql`INSERT INTO agents(id, name, provider, adapter_type, enabled) VALUES (${spare}, 'spare', 'codex', 'codex', false)`), [], "a disabled agent adds nothing");
		assert.deepEqual(await woken(() => sql`UPDATE agents SET enabled = true WHERE id = ${spare}`), expected);
		assert.deepEqual(await woken(() => sql`UPDATE agents SET concurrency_limit = 3 WHERE id = ${spare}`), expected);
		assert.deepEqual(await woken(() => sql`UPDATE agents SET capabilities = ${jsonb({ verified: ["code"] })}::text::jsonb WHERE id = ${spare}`), expected);
		assert.deepEqual(await woken(() => sql`UPDATE agents SET adapter_type = 'claude' WHERE id = ${spare}`), expected);
		assert.deepEqual(await woken(() => sql`UPDATE agents SET enabled = false WHERE id = ${spare}`), [], "switching an agent off frees nothing");
		assert.deepEqual(await woken(() => sql`INSERT INTO agents(id, name, provider, adapter_type, enabled) VALUES (${randomUUID()}, 'newcomer', 'codex', 'codex', true)`), expected, "a new enabled agent");
	});

	test("an agent's usage-limit gate is lifted, or its reset moves earlier; a gate that is set, moved later or left alone wakes nobody", async () => {
		const gated = randomUUID();
		await sql`INSERT INTO agents(id, name, provider, adapter_type, enabled) VALUES (${gated}, 'gated', 'claude', 'claude', true)`;
		const { assigned, planning } = await waiters();
		const expected = sorted(assigned, planning);
		const config = (value: unknown) => sql`UPDATE agents SET configuration = ${jsonb(value)}::text::jsonb WHERE id = ${gated}`;
		assert.deepEqual(await woken(() => config({ model: "m", gateBlocked: true, gateResetAt: "2999-01-02T00:00:00.000Z" })), [], "the gate is set: the agent is less available");
		assert.deepEqual(await woken(() => config({ model: "m", gateBlocked: true, gateResetAt: "2999-01-03T00:00:00.000Z" })), [], "the reset moves later");
		assert.deepEqual(await woken(() => config({ model: "other", gateBlocked: true, gateResetAt: "2999-01-03T00:00:00.000Z" })), [], "a key the router does not read");
		assert.deepEqual(await woken(() => config({ model: "m", gateBlocked: true, gateResetAt: "2999-01-01T00:00:00.000Z" })), expected, "the reset moves earlier");
		assert.deepEqual(await woken(() => config({ model: "m", gateBlocked: false })), expected, "the gate is lifted");
		assert.deepEqual(await woken(() => config({ model: "m", gateBlocked: true })), [], "a gate with no reset time is set");
		assert.deepEqual(await woken(() => config({ model: "m" })), expected, "a gate with no reset time is removed");
	});

	test("an agent that was deleted and is restored", async () => {
		const gone = randomUUID();
		await sql`INSERT INTO agents(id, name, provider, adapter_type, enabled, deleted_at) VALUES (${gone}, 'gone', 'claude', 'claude', true, now())`;
		const { assigned, planning } = await waiters();
		assert.deepEqual(await woken(() => sql`UPDATE agents SET deleted_at = NULL WHERE id = ${gone}`), sorted(assigned, planning));
	});

	test("a new execution policy: a project's own wakes that project, the global one wakes every project", async () => {
		const { assigned, planning } = await waiters();
		assert.deepEqual(await woken(() => sql`INSERT INTO execution_policies(id, project_id, version, max_concurrent_tasks) VALUES (${randomUUID()}, ${project}, 1, 5)`), [assigned]);
		const globalVersion = (await sql<{ v: number }[]>`SELECT coalesce(max(version), 0)::int + 1 AS v FROM execution_policies WHERE project_id IS NULL`)[0]!.v;
		assert.deepEqual(await woken(() => sql`INSERT INTO execution_policies(id, project_id, version, max_concurrent_tasks) VALUES (${randomUUID()}, NULL, ${globalVersion}, 5)`), sorted(assigned, planning));
	});

	test("a project gets its repository: the waiters of that project", async () => {
		const bare = await newProject(false);
		const waiter = await insertTask(bare, "PLANNING");
		await waiters();
		assert.deepEqual(await woken(() => sql`UPDATE projects SET repository_url = 'https://example.invalid/bare.git' WHERE id = ${bare}`), [waiter]);
		assert.deepEqual(await woken(() => sql`UPDATE projects SET description = 'x' WHERE id = ${bare}`), [], "a change that is not the repository");
	});
});

describe("one row per task and transaction; the row belongs to its cause", () => {
	test("several causes of one transaction give one wake row for a task; a later transaction gives another", async () => {
		const dependency = await insertTask(project, "AWAITING_APPROVAL");
		await seedAcceptance(sql, dependency);
		const holder = await holding(project, "RUNNING");
		const waiter = await insertTask(project, "ASSIGNED");
		await dependsOn(waiter, dependency);
		const since = await mark();
		await sql.begin(async (tx) => {
			await tx`UPDATE tasks SET status = 'ACCEPTED' WHERE id = ${dependency}`;
			await tx`UPDATE tasks SET status = 'PAUSED', resume_to = 'RUNNING' WHERE id = ${holder}`;
			await tx`UPDATE workers SET concurrency_limit = 7 WHERE id = ${freeWorker}`;
		});
		assert.equal((await wakesAfter(since)).filter((t) => t === waiter).length, 1, "the waiter is named by three causes and gets one row");
		const second = await mark();
		await sql`UPDATE workers SET concurrency_limit = NULL WHERE id = ${freeWorker}`;
		assert.equal((await wakesAfter(second)).filter((t) => t === waiter).length, 1, "a cause of a later transaction writes its own row");
	});

	test("a cause that is rolled back writes no row; the row is visible inside the transaction and gone after the rollback", async () => {
		const dependency = await insertTask(project, "AWAITING_APPROVAL");
		await seedAcceptance(sql, dependency);
		const waiter = await insertTask(project, "WAITING_DEPENDENCIES");
		await dependsOn(waiter, dependency);
		const since = await mark();
		let insideCount = -1;
		await assert.rejects(sql.begin(async (tx) => {
			await tx`UPDATE tasks SET status = 'ACCEPTED' WHERE id = ${dependency}`;
			insideCount = (await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM outbox_events WHERE kind = 'wake' AND task_id = ${waiter}`)[0]!.n;
			throw new Error("the cause is abandoned");
		}), /abandoned/);
		assert.equal(insideCount, 1, "the row is written by the statement of the cause, in its transaction");
		assert.deepEqual(await wakesAfter(since), [], "the rollback took the row with the cause");
		assert.equal((await sql<{ status: string }[]>`SELECT status FROM tasks WHERE id = ${dependency}`)[0]!.status, "AWAITING_APPROVAL");
		assert.deepEqual(await woken(() => sql`UPDATE tasks SET status = 'ACCEPTED' WHERE id = ${dependency}`), [waiter], "the same cause, committed, writes it");
	});

	test("the row is a pending `wake` of the task with ids only in its payload, written under the Control Worker's own role", async () => {
		const dependency = await insertTask(project, "AWAITING_APPROVAL");
		await seedAcceptance(sql, dependency);
		const waiter = await insertTask(project, "WAITING_DEPENDENCIES");
		await dependsOn(waiter, dependency);
		const since = await mark();
		// The workflow's projection is a write of af_control; the row is written whatever that role's grants on `outbox_events` are.
		await controlSql`UPDATE tasks SET status = 'ACCEPTED', updated_at = now(), row_version = row_version + 1 WHERE id = ${dependency}`;
		const rows = await sql<{ kind: string; state: string; attempts: number; task_id: string; payload: Record<string, unknown> }[]>`SELECT kind, state, attempts, task_id, payload FROM outbox_events WHERE seq > ${since.toString()}::bigint AND kind = 'wake'`;
		assert.equal(rows.length, 1);
		assert.deepEqual({ kind: rows[0]!.kind, state: rows[0]!.state, attempts: rows[0]!.attempts, task_id: rows[0]!.task_id }, { kind: "wake", state: "pending", attempts: 0, task_id: waiter });
		assert.deepEqual(rows[0]!.payload, { cause: "dependency", task_id: dependency });
	});
});

describe("a usage-limit gate runs out: the settle function lifts it, and the lifting is a cause", () => {
	const gate = async (agentId: string, configuration: unknown): Promise<void> => { await sql`UPDATE agents SET configuration = ${jsonb(configuration)}::text::jsonb WHERE id = ${agentId}`; };
	const configOf = async (agentId: string): Promise<Record<string, unknown>> => (await sql<{ configuration: Record<string, unknown> }[]>`SELECT configuration FROM agents WHERE id = ${agentId}`)[0]!.configuration;

	test("a gate whose reset time has passed is lifted (the other keys stay), and the waiters are woken once", async () => {
		const expired = randomUUID();
		const later = randomUUID();
		const handSet = randomUUID();
		const malformed = randomUUID();
		for (const [id, name] of [[expired, "gate-expired"], [later, "gate-later"], [handSet, "gate-hand"], [malformed, "gate-malformed"]] as const) {
			await sql`INSERT INTO agents(id, name, provider, adapter_type, enabled) VALUES (${id}, ${name}, 'claude', 'claude', true)`;
		}
		await gate(expired, { model: "m", gateBlocked: true, gateResetAt: "2000-01-01T00:00:00.000Z" });
		await gate(later, { model: "m", gateBlocked: true, gateResetAt: "2999-01-01T00:00:00.000Z" });
		await gate(handSet, { model: "m", gateBlocked: true });
		await gate(malformed, { model: "m", gateBlocked: true, gateResetAt: "next tuesday" });
		const waiter = await insertTask(project, "ASSIGNED");
		const since = await mark();
		assert.equal(await controlRepo.agents.settleExpiredGates(), 1);
		assert.deepEqual(await configOf(expired), { model: "m", gateBlocked: false }, "the gate is lifted, the other keys stay");
		assert.deepEqual(await configOf(later), { model: "m", gateBlocked: true, gateResetAt: "2999-01-01T00:00:00.000Z" });
		assert.deepEqual(await configOf(handSet), { model: "m", gateBlocked: true });
		assert.deepEqual(await configOf(malformed), { model: "m", gateBlocked: true, gateResetAt: "next tuesday" }, "an unreadable reset time stays blocked, as the router reads it");
		assert.deepEqual(await wakesAfter(since), [waiter], "lifting the gate wakes the waiter");
		assert.equal(await controlRepo.agents.settleExpiredGates(), 0, "a second pass finds nothing");
		assert.deepEqual(await wakesAfter(since), [waiter], "and writes nothing");
	});
});
