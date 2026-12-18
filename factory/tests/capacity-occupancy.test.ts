// A limit counts exactly what occupies the resource now, and a task never holds a place it is not using while it waits for another one
// (database.md "Capacity claims", "Occupancy"). The truth is the live runs (they count for every scope: agent, project, project and agent, machine,
// machine-exclusive adapter); a claim only covers the gap between a routing decision and its run. Three classes of defect broke it:
//  - hold and wait: a task in VERIFYING (or RUNNING, for a settler) kept the place of its finished implementer while it waited for a reviewer, so two
//    tasks that each needed the other's agent waited for ever;
//  - a place released while its run is live: a task that left its holding status (a cancel, a block) while its run was still stopping stopped
//    counting against the agent's, the project's and the project-per-agent limits;
//  - the order in which the claim and wait rows are locked was not one: the reviewer's placement and a status write took them in opposite orders.
// Real database and truly concurrent transactions, no Temporal; the end to end path is tests/task-review-capacity.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createControlActivities } from "../control/activities/index.ts";
import { RequestReview, type RequestReviewInput, type RequestReviewResult } from "../control/activities/request-review.ts";
import { NO_ELIGIBLE_AGENT } from "../control/activities/select-agent.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo } from "../db/repo/index.ts";
import { connectBench, createDatabaseBench, jsonb } from "./database-bench.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let admin: ReturnType<typeof connectBench>;
let pool: ReturnType<typeof postgres>;
let review: (input: Partial<RequestReviewInput> & Pick<RequestReviewInput, "taskId" | "machineId">) => Promise<RequestReviewResult>;
let activities: ReturnType<typeof createControlActivities>;

const POOL_SIZE = 4;
const PASSED = [{ name: "tests", mandatory: true, status: "passed" as const }];

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	admin = connectBench(bench.migratorUrl);
	// The activities run as the control role, as in production.
	pool = postgres(bench.controlUrl, { max: POOL_SIZE });
	const db = drizzle(pool);
	activities = createControlActivities(createRepo(db), db);
	review = (input) => RequestReview(db, { round: 1, checks: PASSED, repairAttempted: false, ...input });
});

after(async () => {
	await pool?.end();
	await admin?.end();
	await bench?.dispose();
});

interface AgentSpec { name: string; provider: string; adapter?: string; limit?: number | null; roles?: string[] }
interface Scene { projectId: string; worker: string; agents: Record<string, string> }

/** Every test makes its own project, machine and agents and switches the earlier ones off: the reviewer pick and the routing read all agents. */
const scene = async (specs: AgentSpec[], over: { workerLimit?: number | null; projectLimit?: number; perAgentLimit?: number } = {}): Promise<Scene> => {
	await admin`UPDATE agents SET enabled = false`;
	await admin`UPDATE workers SET status = 'disabled'`;
	const projectId = randomUUID();
	await createRepo(drizzle(admin)).projects.create({ id: projectId, name: `p-${projectId}`, workspacePolicy: "worktree" });
	if (over.projectLimit !== undefined || over.perAgentLimit !== undefined) {
		await admin`INSERT INTO execution_policies (id, project_id, version, max_concurrent_tasks, max_tasks_per_agent) VALUES (${randomUUID()}, ${projectId}, 1, ${over.projectLimit ?? null}, ${over.perAgentLimit ?? null})`;
	}
	const worker = randomUUID();
	await admin`INSERT INTO workers (id, name, platform, status, concurrency_limit, capabilities) VALUES (${worker}, ${`w-${worker}`}, 'linux', 'online', ${over.workerLimit ?? null}, ${jsonb({ adapters: ["claude", "codex", "cli"] })}::text::jsonb)`;
	const agents: Record<string, string> = {};
	for (const spec of specs) {
		const id = randomUUID();
		agents[spec.name] = id;
		await admin`INSERT INTO agents (id, name, provider, adapter_type, enabled, concurrency_limit, capabilities) VALUES (${id}, ${`${spec.name}-${id}`}, ${spec.provider}, ${spec.adapter ?? "cli"}, true, ${spec.limit ?? null}, ${jsonb({ roles: spec.roles ?? ["implementer", "reviewer"], verified: [], tools: [], cost: 1 })}::text::jsonb)`;
	}
	return { projectId, worker, agents };
};

let attempts = 0;
const insertTask = async (projectId: string, status: string): Promise<string> => {
	const id = randomUUID();
	await admin`INSERT INTO tasks(id, project_id, title, status, origin_type, depth, workflow_id, current_revision) VALUES (${id}, ${projectId}, 'capacity-occupancy', ${status}, 'owner', 0, ${`task-${id}`}, 1)`;
	return id;
};
const insertRun = async (taskId: string, agentId: string, workerId: string, role: string, status: string): Promise<string> => {
	attempts += 1;
	const id = randomUUID();
	await admin`INSERT INTO task_runs(id, task_id, role, agent_id, worker_id, execution_id, status, attempt_number) VALUES (${id}, ${taskId}, ${role}, ${agentId}, ${workerId}, ${randomUUID()}, ${status}, ${attempts})`;
	return id;
};
const insertClaim = async (taskId: string, s: Scene, agentId: string, exclusive: string | null = null): Promise<void> => {
	await admin`INSERT INTO capacity_claims(id, decision_key, task_id, project_id, agent_id, worker_id, exclusive_key) VALUES (${randomUUID()}, ${`test:${randomUUID()}`}, ${taskId}, ${s.projectId}, ${agentId}, ${s.worker}, ${exclusive})`;
};
/** What a routed task is: its place is claimed first, then its run starts (the claim covers the gap before the run exists). Returns the run. */
const running = async (s: Scene, status: string, agent: string, exclusive: string | null = null): Promise<{ taskId: string; runId: string }> => {
	const taskId = await insertTask(s.projectId, status);
	await insertClaim(taskId, s, s.agents[agent]!, exclusive);
	return { taskId, runId: await insertRun(taskId, s.agents[agent]!, s.worker, "implementer", "running") };
};
/** The implementer's run ends: the task goes on to its checks and its review holding nothing but its own verdict to come. */
const endRun = async (runId: string, status = "finished"): Promise<void> => { await admin`UPDATE task_runs SET status = ${status} WHERE id = ${runId}`; };
const live = async (taskId: string): Promise<{ agent_id: string; decision_key: string }[]> =>
	[...(await admin<{ agent_id: string; decision_key: string }[]>`SELECT agent_id, decision_key FROM capacity_claims WHERE task_id = ${taskId} AND released_at IS NULL`)];
const wakeRows = async (taskId: string): Promise<string[]> => (await admin<{ state: string }[]>`SELECT state FROM outbox_events WHERE kind = 'wake' AND task_id = ${taskId} ORDER BY seq`).map((r) => r.state);
const reviewerOf = (answer: RequestReviewResult): string | null => (answer.kind === "reviewer" ? answer.agentId : null);

/** A newcomer the workflow has brought to ASSIGNED, as SelectAgent finds it. */
const newcomer = async (projectId: string): Promise<string> => {
	const id = randomUUID();
	await createRepo(drizzle(admin)).tasks.create({ id, projectId, title: "newcomer", priority: 1 }, { id: randomUUID(), requirements: "r", acceptanceCriteria: [], constraints: {} });
	for (const status of ["PLANNING", "READY", "ASSIGNED"]) await admin`UPDATE tasks SET status = ${status} WHERE id = ${id}`;
	return id;
};
const routeFilters = async (taskId: string, attempt: number): Promise<string[] | "routed"> => {
	try {
		await activities.SelectAgent({ taskId, attempt });
		return "routed";
	} catch (error) {
		const failure = error as { type?: string; details?: unknown[] };
		assert.equal(failure.type, NO_ELIGIBLE_AGENT, `unexpected failure: ${String(error)}`);
		return (failure.details?.[0] as string[] | undefined) ?? [];
	}
};

describe("a task waiting for a reviewer holds no place it is not using (no hold and wait)", () => {
	test("two tasks that each need the other's agent both get a reviewer (the agents are limited to one task each)", async () => {
		const s = await scene([{ name: "x", provider: "pX", limit: 1 }, { name: "y", provider: "pY", limit: 1 }]);
		const a = await running(s, "RUNNING", "x");
		const b = await running(s, "RUNNING", "y");
		for (const t of [a, b]) await admin`UPDATE tasks SET status = 'VERIFYING' WHERE id = ${t.taskId}`;
		await endRun(a.runId);
		await endRun(b.runId);
		// Each one's only independent reviewer is the other's implementer: full under the old count, because the claim of a finished run still counted.
		const [forA, forB] = await Promise.all([review({ taskId: a.taskId, machineId: s.worker }), review({ taskId: b.taskId, machineId: s.worker })]);
		assert.equal(reviewerOf(forA), s.agents.y, JSON.stringify(forA));
		assert.equal(reviewerOf(forB), s.agents.x, JSON.stringify(forB));
		assert.deepEqual((await live(a.taskId)).map((c) => c.agent_id), [s.agents.y]);
		assert.deepEqual((await live(b.taskId)).map((c) => c.agent_id), [s.agents.x]);
	});

	test("the same for the settler of a dispute in RUNNING", async () => {
		const s = await scene([{ name: "x", provider: "pX", limit: 1 }, { name: "y", provider: "pY", limit: 1 }]);
		const a = await running(s, "RUNNING", "x");
		const b = await running(s, "RUNNING", "y");
		await endRun(a.runId);
		await endRun(b.runId);
		const [forA, forB] = await Promise.all([
			review({ taskId: a.taskId, machineId: s.worker, checks: [], settle: { reviewerId: s.agents.y! } }),
			review({ taskId: b.taskId, machineId: s.worker, checks: [], settle: { reviewerId: s.agents.x! } }),
		]);
		assert.equal(reviewerOf(forA), s.agents.y, JSON.stringify(forA));
		assert.equal(reviewerOf(forB), s.agents.x, JSON.stringify(forB));
	});

	test("a Claude agent limited to one task and the one Codex job a machine allows: the two implementers' reviewers are each other's agent", async () => {
		const s = await scene([{ name: "claude", provider: "anthropic", adapter: "claude", limit: 1 }, { name: "codex", provider: "openai", adapter: "codex" }]);
		const a = await running(s, "VERIFYING", "codex", `codex@${s.worker}`);
		const b = await running(s, "VERIFYING", "claude");
		await endRun(a.runId);
		await endRun(b.runId);
		const [forA, forB] = await Promise.all([review({ taskId: a.taskId, machineId: s.worker }), review({ taskId: b.taskId, machineId: s.worker })]);
		assert.equal(reviewerOf(forA), s.agents.claude, JSON.stringify(forA));
		assert.equal(reviewerOf(forB), s.agents.codex, JSON.stringify(forB));
	});

	test("a task that waits holds nothing: another routing sees its agent free, and the place of a run that is still live stays taken", async () => {
		const s = await scene([{ name: "x", provider: "pX", limit: 1 }, { name: "y", provider: "pY", limit: 1 }]);
		const a = await running(s, "VERIFYING", "x");
		await endRun(a.runId);
		const holder = await running(s, "RUNNING", "y");
		assert.deepEqual(await review({ taskId: a.taskId, machineId: s.worker }), { kind: "wait", filters: ["agent_concurrency"] }, "y is held by a live run");
		assert.equal(await routeFilters(await newcomer(s.projectId), 1), "routed", "x is free: the waiting task's finished run holds nothing");
		await endRun(holder.runId);
		assert.equal(reviewerOf(await review({ taskId: a.taskId, machineId: s.worker })), s.agents.y);
	});
});

describe("a task that left its holding status while its run is live still occupies the run's places", () => {
	for (const [from, to] of [["RUNNING", "CANCELLING"], ["VERIFYING", "CANCELLING"], ["RUNNING", "PAUSED"]] as const) {
		test(`${from} to ${to} with the run live: the agent's concurrency, the project's limit and the per-agent limit still count it, and its end frees them`, async () => {
			const agentLimited = await scene([{ name: "x", provider: "pX", limit: 1 }]);
			const held = await running(agentLimited, from, "x");
			await admin`UPDATE tasks SET status = ${to}, resume_to = ${to === "PAUSED" ? from : null} WHERE id = ${held.taskId}`;
			assert.deepEqual(await live(held.taskId), [], "the status write released the claim");
			const waiting = await newcomer(agentLimited.projectId);
			assert.deepEqual(await routeFilters(waiting, 1), ["agent_concurrency"]);
			await endRun(held.runId, "cancelled");
			assert.ok((await wakeRows(waiting)).length >= 1, "the end of the run wakes the waiter of the agent");
			assert.equal(await routeFilters(waiting, 2), "routed");

			const projectLimited = await scene([{ name: "x", provider: "pX" }], { projectLimit: 1 });
			const inProject = await running(projectLimited, from, "x");
			await admin`UPDATE tasks SET status = ${to}, resume_to = ${to === "PAUSED" ? from : null} WHERE id = ${inProject.taskId}`;
			const waitingInProject = await newcomer(projectLimited.projectId);
			assert.deepEqual(await routeFilters(waitingInProject, 1), ["project_limit"]);
			await endRun(inProject.runId, "cancelled");
			assert.ok((await wakeRows(waitingInProject)).length >= 1, "the end of the run wakes the waiter of the project");
			assert.equal(await routeFilters(waitingInProject, 2), "routed");

			const perAgent = await scene([{ name: "x", provider: "pX" }], { perAgentLimit: 1 });
			const ofAgent = await running(perAgent, from, "x");
			await admin`UPDATE tasks SET status = ${to}, resume_to = ${to === "PAUSED" ? from : null} WHERE id = ${ofAgent.taskId}`;
			assert.deepEqual(await routeFilters(await newcomer(perAgent.projectId), 1), ["agent_task_limit"]);
		});
	}

	test("the claim and the run are one occupation: a routed task whose run has started counts once, not twice", async () => {
		const s = await scene([{ name: "x", provider: "pX", limit: 2 }]);
		await running(s, "RUNNING", "x");
		assert.equal(await routeFilters(await newcomer(s.projectId), 1), "routed", "limit 2: one occupied place leaves one");
	});
});

describe("a run counts until it is known ended: `unclear` is not an end (record-run.ts ENDED)", () => {
	test("running to unclear keeps the claim, its reservation and the place; the later end releases them and wakes the waiter", async () => {
		const s = await scene([{ name: "x", provider: "pX", limit: 1 }]);
		const held = await running(s, "RUNNING", "x");
		await admin`UPDATE capacity_claims SET reserved_tokens = 500 WHERE task_id = ${held.taskId} AND released_at IS NULL`;
		await endRun(held.runId, "unclear");
		assert.equal((await live(held.taskId)).length, 1, "an unclear run has not ended: its claim stays");
		assert.equal(Number((await admin`SELECT coalesce(sum(reserved_tokens), 0) AS n FROM capacity_claims WHERE task_id = ${held.taskId} AND released_at IS NULL`)[0]!.n), 500, "and its reservation");
		const waiting = await newcomer(s.projectId);
		assert.deepEqual(await routeFilters(waiting, 1), ["agent_concurrency"], "the unclear run still occupies the agent");
		const before = (await wakeRows(waiting)).length;
		await endRun(held.runId, "died");
		assert.deepEqual(await live(held.taskId), [], "recorded as ended, the claim is released");
		assert.ok((await wakeRows(waiting)).length > before, "the end of the unclear run wakes the waiter");
		assert.equal(await routeFilters(waiting, 2), "routed");
	});
});

describe("the claim and the wait row of a task are locked in one order", () => {
	test("a placement that has to wait for the wait row has not touched the claim row yet (so a status write, which ends the wait first, cannot deadlock with it)", async () => {
		const s = await scene([{ name: "x", provider: "pX" }, { name: "y", provider: "pY" }]);
		const a = await running(s, "VERIFYING", "x");
		await endRun(a.runId);
		await admin`INSERT INTO capacity_waits(task_id, role) VALUES (${a.taskId}, 'review')`;
		// A transaction that holds the task's wait row, as the status write does between ending the wait and releasing the claim.
		let release!: () => void;
		const held = new Promise<void>((resolve) => { release = resolve; });
		let locked!: () => void;
		const lockedRow = new Promise<void>((resolve) => { locked = resolve; });
		// Connections of their own: the held transaction and the probes must not queue behind each other on the single connection of `admin`.
		const holding = postgres(bench.migratorUrl, { max: 1 });
		const probing = postgres(bench.migratorUrl, { max: 1 });
		const holder = holding.begin(async (tx) => {
			await tx`SELECT 1 FROM capacity_waits WHERE task_id = ${a.taskId} FOR UPDATE`;
			locked();
			await held;
		});
		await lockedRow;
		const placing = review({ taskId: a.taskId, machineId: s.worker });
		// Not a sleep: the loop ends when the database says a backend waits for a lock, and fails the test when the placement ends first.
		let blocked = false;
		for (let round = 0; round < 100000 && !blocked; round += 1) {
			// pg_locks, not pg_stat_activity: the wait events of another role's backend are hidden from this role.
			blocked = Number((await probing`SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())`)[0]!.n) > 0;
		}
		assert.ok(blocked, "the placement waits for the wait row");
		const claimRow = await probing.begin((tx) => tx`SELECT 1 FROM capacity_claims WHERE task_id = ${a.taskId} AND released_at IS NULL FOR UPDATE NOWAIT`).then(() => "free", (error: { code?: string }) => error.code ?? "error");
		release();
		await holder;
		await holding.end();
		await probing.end();
		assert.equal(claimRow, "free", "the claim row is not locked while the placement waits for the wait row (55P03 means the claim was taken first)");
		assert.equal(reviewerOf(await placing), s.agents.y);
		assert.equal((await admin`SELECT 1 FROM capacity_waits WHERE task_id = ${a.taskId}`).length, 0);
	});

	test("a status write of a waiting task ends its wait and releases its claim in one trigger, in that order", async () => {
		const s = await scene([{ name: "x", provider: "pX" }]);
		const a = await running(s, "VERIFYING", "x");
		await admin`INSERT INTO capacity_waits(task_id, role) VALUES (${a.taskId}, 'review')`;
		await admin`UPDATE tasks SET status = 'PAUSED', resume_to = 'VERIFYING' WHERE id = ${a.taskId}`;
		assert.equal((await admin`SELECT 1 FROM capacity_waits WHERE task_id = ${a.taskId}`).length, 0);
		assert.deepEqual(await live(a.taskId), []);
		const triggers = await admin<{ tgname: string }[]>`SELECT tgname FROM pg_trigger WHERE tgrelid = 'tasks'::regclass AND tgname IN ('tasks_release_capacity', 'tasks_end_capacity_wait') ORDER BY tgname`;
		assert.deepEqual(triggers.map((t) => t.tgname), ["tasks_release_capacity"], "one trigger takes both rows, so no order of trigger names can invert");
	});
});
