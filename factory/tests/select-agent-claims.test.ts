// SelectAgent claims capacity atomically (database.md "Capacity claims", temporal.md SelectAgent, agent-adapters.md "Routing").
// Real database, truly concurrent transactions (a pool of connections, every routing started at once). Each test makes its own project,
// agents and machines and switches the earlier ones off, so one file's database serves all of them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createControlActivities } from "../control/activities/index.ts";
import { NO_ELIGIBLE_AGENT, selectAgentKey } from "../control/activities/select-agent.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo } from "../db/repo/index.ts";
import { connectBench, createDatabaseBench, jsonb } from "./database-bench.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let admin: ReturnType<typeof connectBench>;
let pool: ReturnType<typeof postgres>;
let activities: ReturnType<typeof createControlActivities>;

// Eight connections: more routings than the pool holds still all start together, the surplus waits for a free connection.
const POOL_SIZE = 8;

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	admin = connectBench(bench.migratorUrl);
	pool = postgres(bench.migratorUrl, { max: POOL_SIZE });
	const db = drizzle(pool);
	activities = createControlActivities(createRepo(db), db);
});

after(async () => {
	await pool?.end();
	await admin?.end();
	await bench?.dispose();
});

interface Scene { projectId: string; agents: string[]; workers: string[] }

const switchOffEarlier = async (): Promise<void> => {
	await admin`UPDATE agents SET enabled = false`;
	await admin`UPDATE workers SET status = 'disabled'`;
};

const makeProject = async (limits: { maxConcurrentTasks?: number; maxTasksPerAgent?: number } = {}): Promise<string> => {
	const projectId = randomUUID();
	await createRepo(drizzle(admin)).projects.create({ id: projectId, name: `p-${projectId}`, workspacePolicy: "worktree" });
	if (limits.maxConcurrentTasks !== undefined || limits.maxTasksPerAgent !== undefined) {
		await admin`INSERT INTO execution_policies (id, project_id, version, max_concurrent_tasks, max_tasks_per_agent) VALUES (${randomUUID()}, ${projectId}, 1, ${limits.maxConcurrentTasks ?? null}, ${limits.maxTasksPerAgent ?? null})`;
	}
	return projectId;
};
const makeWorker = async (over: { limit?: number | null; adapters?: string[] } = {}): Promise<string> => {
	const id = randomUUID();
	await admin`INSERT INTO workers (id, name, platform, status, concurrency_limit, capabilities) VALUES (${id}, ${`w-${id}`}, 'linux', 'online', ${over.limit ?? null}, ${jsonb({ adapters: over.adapters ?? ["cli"] })}::text::jsonb)`;
	return id;
};
const makeAgent = async (over: { limit?: number | null; adapter?: string } = {}): Promise<string> => {
	const id = randomUUID();
	const adapter = over.adapter ?? "cli";
	await admin`INSERT INTO agents (id, name, provider, adapter_type, enabled, concurrency_limit, capabilities) VALUES (${id}, ${`a-${id}`}, ${`prov-${id}`}, ${adapter}, true, ${over.limit ?? null}, ${jsonb({ verified: ["code"], tools: [], cost: 1 })}::text::jsonb)`;
	return id;
};
/** A task the workflow has brought to ASSIGNED (CREATED, PLANNING, READY, ASSIGNED: the legal way), with no agent chosen yet. */
const makeAssignedTask = async (projectId: string): Promise<string> => {
	const id = randomUUID();
	await createRepo(drizzle(admin)).tasks.create({ id, projectId, title: "t", priority: 1 }, { id: randomUUID(), requirements: "r", acceptanceCriteria: [], constraints: { requiredCapability: "code" } });
	for (const status of ["PLANNING", "READY", "ASSIGNED"]) await admin`UPDATE tasks SET status = ${status} WHERE id = ${id}`;
	return id;
};
const setStatus = async (taskId: string, status: string): Promise<void> => { await admin`UPDATE tasks SET status = ${status} WHERE id = ${taskId}`; };

type Outcome = { taskId: string; agentId: string | null; workerId: string | null; failedFilters: string[] };
const route = async (taskId: string, attempt = 1): Promise<Outcome> => {
	try {
		const decision = await activities.SelectAgent({ taskId, attempt }) as { chosen: { agentId: string; workerId: string } };
		return { taskId, agentId: decision.chosen.agentId, workerId: decision.chosen.workerId, failedFilters: [] };
	} catch (error) {
		const failure = error as { type?: string; details?: unknown[] };
		assert.equal(failure.type, NO_ELIGIBLE_AGENT, `unexpected failure: ${String(error)}`);
		return { taskId, agentId: null, workerId: null, failedFilters: (failure.details?.[0] as string[] | undefined) ?? [] };
	}
};
const routeAll = (taskIds: string[]): Promise<Outcome[]> => Promise.all(taskIds.map((id) => route(id)));
const chosen = (outcomes: Outcome[]): Outcome[] => outcomes.filter((o) => o.agentId !== null);
const count = (outcomes: Outcome[], key: "agentId" | "workerId"): Record<string, number> => {
	const tally: Record<string, number> = {};
	for (const o of chosen(outcomes)) tally[o[key]!] = (tally[o[key]!] ?? 0) + 1;
	return tally;
};
const liveClaims = async (taskId: string): Promise<number> => Number((await admin`SELECT count(*) AS n FROM capacity_claims WHERE task_id = ${taskId} AND released_at IS NULL`)[0]!.n);

const scene = async (opts: { projectLimits?: { maxConcurrentTasks?: number; maxTasksPerAgent?: number }; agents?: { limit?: number | null; adapter?: string }[]; workers?: { limit?: number | null; adapters?: string[] }[] }): Promise<Scene> => {
	await switchOffEarlier();
	const projectId = await makeProject(opts.projectLimits);
	const agents = [];
	for (const a of opts.agents ?? [{}]) agents.push(await makeAgent(a));
	const workers = [];
	for (const w of opts.workers ?? [{}]) workers.push(await makeWorker(w));
	return { projectId, agents, workers };
};
const tasksOf = async (projectId: string, n: number): Promise<string[]> => {
	const ids = [];
	for (let i = 0; i < n; i++) ids.push(await makeAssignedTask(projectId));
	return ids;
};

test("project limit: tasks routed at once never exceed maxConcurrentTasks, and the winners are exactly the limit (no livelock on ASSIGNED peers)", async () => {
	const { projectId } = await scene({ projectLimits: { maxConcurrentTasks: 2 } });
	const outcomes = await routeAll(await tasksOf(projectId, 6));
	assert.equal(chosen(outcomes).length, 2);
	for (const o of outcomes.filter((x) => x.agentId === null)) assert.deepEqual(o.failedFilters, ["project_limit"]);
});

test("per-agent task limit: at most maxTasksPerAgent of one project hold one agent; free agents are used", async () => {
	const { projectId, agents } = await scene({ projectLimits: { maxTasksPerAgent: 1 }, agents: [{}, {}] });
	const outcomes = await routeAll(await tasksOf(projectId, 5));
	assert.equal(chosen(outcomes).length, 2);
	assert.deepEqual(Object.keys(count(outcomes, "agentId")).sort(), [...agents].sort());
	assert.ok(Object.values(count(outcomes, "agentId")).every((n) => n === 1));
});

test("agent concurrency limit holds over all projects, not inside one", async () => {
	const { projectId } = await scene({ agents: [{ limit: 2 }] });
	const other = await makeProject();
	const outcomes = await routeAll([...await tasksOf(projectId, 2), ...await tasksOf(other, 2)]);
	assert.equal(chosen(outcomes).length, 2);
	for (const o of outcomes.filter((x) => x.agentId === null)) assert.deepEqual(o.failedFilters, ["agent_concurrency"]);
});

test("worker concurrency limit: at most `limit` tasks hold one machine", async () => {
	const { projectId, workers } = await scene({ workers: [{ limit: 2 }] });
	const outcomes = await routeAll(await tasksOf(projectId, 5));
	assert.equal(chosen(outcomes).length, 2);
	assert.deepEqual(count(outcomes, "workerId"), { [workers[0]!]: 2 });
	assert.ok(outcomes.filter((x) => x.agentId === null).every((o) => o.failedFilters.includes("worker_concurrency")));
});

test("one Codex job per machine: a second Codex task is not routed to a machine that holds one, and goes to another machine", async () => {
	const { projectId, workers } = await scene({ agents: [{ adapter: "codex" }], workers: [{ adapters: ["codex"] }] });
	const [first, second, third] = await tasksOf(projectId, 3) as [string, string, string];
	const outcomes = await routeAll([first, second, third]);
	assert.equal(chosen(outcomes).length, 1);
	assert.ok(outcomes.filter((x) => x.agentId === null).every((o) => o.failedFilters.includes("adapter_exclusive")));
	const second2 = await makeWorker({ adapters: ["codex"] });
	// A refused task routes again under its next attempt (the workflow's wake); the stored refusal of attempt 1 stays as it was.
	const later = await route(chosen(outcomes)[0]!.taskId === first ? second : first, 2);
	assert.equal(later.workerId, second2, "a machine that is free is used; the busy one is not");
	assert.notEqual(later.workerId, workers[0]);
});

test("a task that frees its capacity (it leaves the holding states) lets the next one in; the claim is released with the status write", async () => {
	const { projectId } = await scene({ projectLimits: { maxConcurrentTasks: 1 } });
	const [a, b] = await tasksOf(projectId, 2) as [string, string];
	assert.equal((await route(a)).agentId !== null, true);
	assert.deepEqual((await route(b)).failedFilters, ["project_limit"]);
	assert.equal(await liveClaims(a), 1);
	await setStatus(a, "CANCELLED");
	assert.equal(await liveClaims(a), 0);
	assert.equal((await route(b, 2)).agentId !== null, true);
});

test("a retried SelectAgent for the same task and attempt returns the stored decision and claims once", async () => {
	const { projectId } = await scene({ projectLimits: { maxConcurrentTasks: 1 } });
	const [a, b] = await tasksOf(projectId, 2) as [string, string];
	const first = await route(a);
	const twins = await Promise.all([route(a), route(a), route(a)]);
	for (const t of twins) assert.deepEqual([t.agentId, t.workerId], [first.agentId, first.workerId]);
	assert.equal(await liveClaims(a), 1);
	assert.equal(Number((await admin`SELECT count(*) AS n FROM capacity_claims WHERE task_id = ${a}`)[0]!.n), 1);
	// The retry did not take a second place: the project is full for the other task, as before.
	assert.deepEqual((await route(b)).failedFilters, ["project_limit"]);
});

test("a new attempt of a task replaces its claim; a task never holds two places", async () => {
	const { projectId } = await scene({ projectLimits: { maxConcurrentTasks: 1 } });
	const [a] = await tasksOf(projectId, 1) as [string];
	assert.ok((await route(a, 1)).agentId);
	assert.ok((await route(a, 2)).agentId, "its own earlier claim does not count against it");
	assert.equal(await liveClaims(a), 1);
});

test("a stored decision whose claim was released is claimed again when it still fits, and refused when it no longer does", async () => {
	const { projectId } = await scene({ projectLimits: { maxConcurrentTasks: 1 } });
	const [a, b] = await tasksOf(projectId, 2) as [string, string];
	const first = await route(a, 7);
	await admin`UPDATE tasks SET status = 'PAUSED', resume_to = 'ASSIGNED' WHERE id = ${a}`;
	assert.equal(await liveClaims(a), 0);
	await admin`UPDATE tasks SET status = 'ASSIGNED', resume_to = NULL WHERE id = ${a}`;
	const again = await route(a, 7);
	assert.deepEqual([again.agentId, again.workerId], [first.agentId, first.workerId]);
	assert.equal(await liveClaims(a), 1, "the stored decision holds a place again");
	// Capacity taken by another task in between: the stored decision is not honoured over the limit.
	await admin`UPDATE tasks SET status = 'PAUSED', resume_to = 'ASSIGNED' WHERE id = ${a}`;
	assert.ok((await route(b)).agentId);
	await admin`UPDATE tasks SET status = 'ASSIGNED', resume_to = NULL WHERE id = ${a}`;
	assert.deepEqual((await route(a, 7)).failedFilters, ["project_limit"]);
	assert.equal(await liveClaims(a), 0);
	assert.ok(selectAgentKey(a, 7).startsWith("select-agent:"));
});
