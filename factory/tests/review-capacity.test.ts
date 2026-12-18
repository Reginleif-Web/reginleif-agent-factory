// The reviewer and the settler take their place like a routed run (database.md "Capacity claims", temporal.md "Reviewer (D20)" and "Wake-ups").
// They are not routed by SelectAgent, but they occupy what a routed run occupies: the agent's concurrency, the machine's, and the one Codex job a
// machine allows. RequestReview therefore claims the place in one transaction under the routing lock, the first eligible reviewer that fits wins,
// and when none fits the answer is `wait` (the task parks, a release of capacity wakes it) instead of a start that the adapter refuses.
// Real database and truly concurrent transactions, no Temporal; the end to end path (workflow, relay, a Codex job held for longer than the review
// start's timeout) is tests/task-review-capacity.test.ts.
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

// Source: the pool holds as many connections as a test starts reviews at once (at most 4), so they truly overlap.
const POOL_SIZE = 4;
const PASSED = [{ name: "tests", mandatory: true, status: "passed" as const }];

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	admin = connectBench(bench.migratorUrl);
	// The activities run as the control role, as in production: a missing grant on `capacity_waits` fails here.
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

interface AgentSpec { name: string; provider: string; adapter?: string; limit?: number | null; roles?: string[]; verified?: string[] }
interface Scene { projectId: string; worker: string; agents: Record<string, string> }

/** Every test makes its own project, machine and agents and switches the earlier agents off: the reviewer pick reads all agents. */
const scene = async (specs: AgentSpec[], over: { workerLimit?: number | null; projectLimit?: number } = {}): Promise<Scene> => {
	await admin`UPDATE agents SET enabled = false`;
	await admin`UPDATE workers SET status = 'disabled'`;
	const projectId = randomUUID();
	await createRepo(drizzle(admin)).projects.create({ id: projectId, name: `p-${projectId}`, workspacePolicy: "worktree" });
	if (over.projectLimit !== undefined) await admin`INSERT INTO execution_policies (id, project_id, version, max_concurrent_tasks) VALUES (${randomUUID()}, ${projectId}, 1, ${over.projectLimit})`;
	const worker = randomUUID();
	await admin`INSERT INTO workers (id, name, platform, status, concurrency_limit, capabilities) VALUES (${worker}, ${`w-${worker}`}, 'linux', 'online', ${over.workerLimit ?? null}, ${jsonb({ adapters: ["claude", "codex", "cli"] })}::text::jsonb)`;
	const agents: Record<string, string> = {};
	for (const spec of specs) {
		const id = randomUUID();
		agents[spec.name] = id;
		await admin`INSERT INTO agents (id, name, provider, adapter_type, enabled, concurrency_limit, capabilities) VALUES (${id}, ${`${spec.name}-${id}`}, ${spec.provider}, ${spec.adapter ?? "cli"}, true, ${spec.limit ?? null}, ${jsonb({ roles: spec.roles ?? ["implementer", "reviewer"], verified: spec.verified ?? [], tools: [], cost: 1 })}::text::jsonb)`;
	}
	return { projectId, worker, agents };
};

let attempts = 0;
const insertTask = async (projectId: string, status: string): Promise<string> => {
	const id = randomUUID();
	await admin`INSERT INTO tasks(id, project_id, title, status, origin_type, depth, workflow_id, current_revision) VALUES (${id}, ${projectId}, 'review-capacity', ${status}, 'owner', 0, ${`task-${id}`}, 1)`;
	return id;
};
const insertRun = async (taskId: string, agentId: string, workerId: string, role: string, status: string): Promise<void> => {
	attempts += 1;
	await admin`INSERT INTO task_runs(id, task_id, role, agent_id, worker_id, execution_id, status, attempt_number) VALUES (${randomUUID()}, ${taskId}, ${role}, ${agentId}, ${workerId}, ${randomUUID()}, ${status}, ${attempts})`;
};
const insertClaim = async (taskId: string, s: Scene, agentId: string, exclusive: string | null = null): Promise<void> => {
	await admin`INSERT INTO capacity_claims(id, decision_key, task_id, project_id, agent_id, worker_id, exclusive_key) VALUES (${randomUUID()}, ${`test:${randomUUID()}`}, ${taskId}, ${s.projectId}, ${agentId}, ${s.worker}, ${exclusive})`;
};
/**
 * The implementer's run of a task: routed (its place claimed first, when `claimed`), run, and ended. The end of the run ends the claim (migration 0027), so
 * the task goes on to its review holding no place of the implementer's: a place is held while a run uses it.
 */
const implemented = async (taskId: string, s: Scene, implementer: string, claimed = true): Promise<void> => {
	if (claimed) await insertClaim(taskId, s, s.agents[implementer]!);
	await insertRun(taskId, s.agents[implementer]!, s.worker, "implementer", "running");
	await admin`UPDATE task_runs SET status = 'finished' WHERE task_id = ${taskId}`;
};
/** A task in VERIFYING whose implementer (a run that ended) was on the machine; `claimed`: it was routed (its place was claimed while the run lived). */
const verifying = async (s: Scene, implementer: string, claimed = true): Promise<string> => {
	const taskId = await insertTask(s.projectId, "VERIFYING");
	await implemented(taskId, s, implementer, claimed);
	return taskId;
};
/** Another task's Codex job: the task runs, holds the machine's one Codex place, and its run is live. */
const codexJob = async (s: Scene, codex: string): Promise<string> => {
	const taskId = await insertTask(s.projectId, "RUNNING");
	await insertClaim(taskId, s, s.agents[codex]!, `codex@${s.worker}`);
	await insertRun(taskId, s.agents[codex]!, s.worker, "implementer", "running");
	return taskId;
};
/** The task leaves its place the way a paused task does: the status trigger releases the claim, and the releases wake the waiters. */
const leave = async (taskId: string): Promise<void> => { await admin`UPDATE tasks SET status = 'PAUSED', resume_to = 'RUNNING' WHERE id = ${taskId}`; await admin`UPDATE task_runs SET status = 'finished' WHERE task_id = ${taskId}`; };

const live = async (taskId: string): Promise<{ agent_id: string; worker_id: string; exclusive_key: string | null; decision_key: string }[]> =>
	[...(await admin<{ agent_id: string; worker_id: string; exclusive_key: string | null; decision_key: string }[]>`SELECT agent_id, worker_id, exclusive_key, decision_key FROM capacity_claims WHERE task_id = ${taskId} AND released_at IS NULL`)];
const waitRows = async (taskId: string): Promise<string[]> => (await admin<{ role: string }[]>`SELECT role FROM capacity_waits WHERE task_id = ${taskId}`).map((r) => r.role);
const wakeRows = async (taskId: string): Promise<string[]> => (await admin<{ state: string }[]>`SELECT state FROM outbox_events WHERE kind = 'wake' AND task_id = ${taskId} ORDER BY seq`).map((r) => r.state);
const reviewerOf = (answer: RequestReviewResult): string | null => (answer.kind === "reviewer" ? answer.agentId : null);

const IMPLEMENTER = { name: "implementer", provider: "anthropic", adapter: "claude", roles: ["implementer"], verified: ["code"] };

describe("the reviewer takes its place when it is picked", () => {
	test("the claim is the reviewer's agent on the machine, with the machine-exclusive key for Codex, and it replaces the implementer's own place", async () => {
		const s = await scene([IMPLEMENTER, { name: "codex", provider: "openai", adapter: "codex" }]);
		const task = await verifying(s, "implementer");
		const answer = await review({ taskId: task, machineId: s.worker });
		assert.equal(reviewerOf(answer), s.agents.codex);
		const claims = await live(task);
		assert.equal(claims.length, 1, "a task holds one place: the reviewer's replaced the implementer's");
		assert.deepEqual([claims[0]!.agent_id, claims[0]!.worker_id, claims[0]!.exclusive_key], [s.agents.codex, s.worker, `codex@${s.worker}`]);
		assert.deepEqual(await waitRows(task), []);
	});

	test("a retry of the same round returns the same reviewer and claims once", async () => {
		const s = await scene([IMPLEMENTER, { name: "codex", provider: "openai", adapter: "codex" }]);
		const task = await verifying(s, "implementer");
		const first = await review({ taskId: task, machineId: s.worker });
		const again = await review({ taskId: task, machineId: s.worker });
		assert.equal(reviewerOf(again), reviewerOf(first));
		assert.equal((await live(task)).length, 1);
		assert.equal((await admin`SELECT 1 FROM capacity_claims WHERE task_id = ${task} AND decision_key LIKE 'review:%'`).length, 1, "one claim row of the round, not two");
	});

	test("a task with no machine claims nothing (nothing can start, the workflow blocks it)", async () => {
		const s = await scene([IMPLEMENTER, { name: "codex", provider: "openai", adapter: "codex" }]);
		const task = await verifying(s, "implementer", false);
		assert.equal(reviewerOf(await review({ taskId: task, machineId: null })), s.agents.codex);
		assert.deepEqual(await live(task), []);
	});
});

describe("a reviewer that does not fit now is waited for, never started into a refusal", () => {
	test("the machine's one Codex job is held by another task: the answer is wait (adapter_exclusive), the task has a wait row and no claim", async () => {
		const s = await scene([IMPLEMENTER, { name: "codex", provider: "openai", adapter: "codex" }]);
		await codexJob(s, "codex");
		const task = await verifying(s, "implementer");
		const answer = await review({ taskId: task, machineId: s.worker });
		assert.deepEqual(answer, { kind: "wait", filters: ["adapter_exclusive"] });
		assert.deepEqual(await waitRows(task), ["review"]);
		assert.equal((await live(task)).filter((c) => c.decision_key.startsWith("review:")).length, 0);
	});

	test("the job ends: the release wakes the waiter in VERIFYING (and a VERIFYING task that does not wait is not woken), and the next ask places the reviewer", async () => {
		const s = await scene([IMPLEMENTER, { name: "codex", provider: "openai", adapter: "codex" }]);
		const holder = await codexJob(s, "codex");
		const waiter = await verifying(s, "implementer");
		const bystander = await verifying(s, "implementer");
		assert.equal((await review({ taskId: waiter, machineId: s.worker })).kind, "wait");
		await leave(holder);
		assert.ok((await wakeRows(waiter)).length >= 1 && (await wakeRows(waiter)).every((state) => state === "pending"), "the capacity trigger reaches a task in VERIFYING that waits for a place");
		assert.deepEqual(await wakeRows(bystander), [], "a task in VERIFYING with no wait row is not a waiter");
		assert.equal(reviewerOf(await review({ taskId: waiter, machineId: s.worker })), s.agents.codex);
		assert.deepEqual(await waitRows(waiter), [], "the claim that ends the wait removes its row");
	});

	test("a task that leaves its status ends its wait: no row is left to wake a task that does not wait", async () => {
		const s = await scene([IMPLEMENTER, { name: "codex", provider: "openai", adapter: "codex" }]);
		await codexJob(s, "codex");
		const task = await verifying(s, "implementer");
		assert.equal((await review({ taskId: task, machineId: s.worker })).kind, "wait");
		await admin`UPDATE tasks SET status = 'PAUSED', resume_to = 'VERIFYING' WHERE id = ${task}`;
		assert.deepEqual(await waitRows(task), []);
	});

	test("of the eligible reviewers the first that fits now is picked, even when a lower id is full", async () => {
		const s = await scene([IMPLEMENTER, { name: "codex", provider: "openai", adapter: "codex" }, { name: "other", provider: "google" }]);
		await codexJob(s, "codex");
		const task = await verifying(s, "implementer");
		const [codexId, otherId] = [s.agents.codex!, s.agents.other!];
		assert.equal(reviewerOf(await review({ taskId: task, machineId: s.worker })), otherId, `the Codex agent ${codexId} is held, the other fits`);
		assert.deepEqual(await waitRows(task), [], "a task that found a place never had a wait row");
	});

	test("an agent at its own concurrency limit is full for a reviewer (agent_concurrency)", async () => {
		const s = await scene([IMPLEMENTER, { name: "reviewer", provider: "openai", limit: 1 }]);
		const busyTask = await insertTask(s.projectId, "VERIFYING");
		await insertClaim(busyTask, s, s.agents.reviewer!);
		const task = await verifying(s, "implementer");
		assert.deepEqual(await review({ taskId: task, machineId: s.worker }), { kind: "wait", filters: ["agent_concurrency"] });
	});

	test("the reviewer counts against the machine's concurrency limit: full machine waits, and once placed the reviewer holds a place a routing sees", async () => {
		const s = await scene([IMPLEMENTER, { name: "reviewer", provider: "openai" }], { workerLimit: 1 });
		const holder = await insertTask(s.projectId, "RUNNING");
		await insertClaim(holder, s, s.agents.implementer!);
		// A task resumed into VERIFYING holds no place (a pause released it): its reviewer needs an admission of its own.
		const task = await verifying(s, "implementer", false);
		assert.deepEqual(await review({ taskId: task, machineId: s.worker }), { kind: "wait", filters: ["worker_concurrency"] });
		await leave(holder);
		assert.equal(reviewerOf(await review({ taskId: task, machineId: s.worker })), s.agents.reviewer);
		const newcomer = randomUUID();
		await createRepo(drizzle(admin)).tasks.create({ id: newcomer, projectId: s.projectId, title: "newcomer", priority: 1 }, { id: randomUUID(), requirements: "r", acceptanceCriteria: [], constraints: { requiredCapability: "code" } });
		for (const status of ["PLANNING", "READY", "ASSIGNED"]) await admin`UPDATE tasks SET status = ${status} WHERE id = ${newcomer}`;
		await assert.rejects(activities.SelectAgent({ taskId: newcomer, attempt: 1 }), (error: { type?: string; details?: unknown[] }) => error.type === NO_ELIGIBLE_AGENT && JSON.stringify(error.details).includes("worker_concurrency"));
	});

	test("a full project limit holds a task that holds no place of its own (project_limit)", async () => {
		const s = await scene([IMPLEMENTER, { name: "reviewer", provider: "openai" }], { projectLimit: 1 });
		const holder = await insertTask(s.projectId, "RUNNING");
		await insertClaim(holder, s, s.agents.implementer!);
		const task = await verifying(s, "implementer", false);
		assert.deepEqual(await review({ taskId: task, machineId: s.worker }), { kind: "wait", filters: ["project_limit"] });
	});

	test("two tasks ask for the one Codex place at once: exactly one gets it, the other waits", async () => {
		const s = await scene([IMPLEMENTER, { name: "codex", provider: "openai", adapter: "codex" }]);
		const tasks = [await verifying(s, "implementer"), await verifying(s, "implementer"), await verifying(s, "implementer")];
		const answers = await Promise.all(tasks.map((taskId) => review({ taskId, machineId: s.worker })));
		assert.equal(answers.filter((a) => a.kind === "reviewer").length, 1);
		assert.equal(answers.filter((a) => a.kind === "wait").length, 2);
		const holders = (await admin`SELECT task_id FROM capacity_claims WHERE released_at IS NULL AND exclusive_key = ${`codex@${s.worker}`}`).length;
		assert.equal(holders, 1);
	});
});

describe("independence holds under the capacity rule", () => {
	test("the implementer's provider is never a candidate, however free it is and whatever its id; nothing is claimed and no wait row is made", async () => {
		const s = await scene([IMPLEMENTER, { name: "sibling", provider: "anthropic", adapter: "claude" }]);
		const task = await verifying(s, "implementer");
		assert.deepEqual(await review({ taskId: task, machineId: s.worker }), { kind: "none", reason: "no_other_provider" });
		assert.deepEqual(await waitRows(task), []);
		assert.deepEqual((await live(task)).filter((c) => c.decision_key.startsWith("review:")), []);
	});

	test("the only independent reviewer being full is a wait, not a fallback to a same-provider agent that has room", async () => {
		const s = await scene([IMPLEMENTER, { name: "sibling", provider: "anthropic", adapter: "claude" }, { name: "codex", provider: "openai", adapter: "codex" }]);
		await codexJob(s, "codex");
		const task = await verifying(s, "implementer");
		assert.equal((await review({ taskId: task, machineId: s.worker })).kind, "wait");
		assert.deepEqual(await live(task), [], "the task holds nothing while it waits: not the implementer's place, whose run is over, and not the same-provider sibling's, free as it is");
	});
});

describe("the settling run of a dispute takes the place of the reviewer that raised it", () => {
	test("the only candidate is that reviewer, under a key of its own; another free reviewer is not a substitute", async () => {
		const s = await scene([IMPLEMENTER, { name: "codex", provider: "openai", adapter: "codex" }, { name: "other", provider: "google" }]);
		const task = await insertTask(s.projectId, "RUNNING");
		await implemented(task, s, "implementer");
		const settle = { reviewerId: s.agents.codex! };
		const answer = await review({ taskId: task, machineId: s.worker, checks: [], settle });
		assert.equal(reviewerOf(answer), s.agents.codex);
		assert.deepEqual((await live(task)).map((c) => [c.agent_id, c.decision_key.startsWith("settle:")]), [[s.agents.codex, true]]);
	});

	test("its place taken by another task's Codex job: wait with a settle row, in RUNNING, woken by the release", async () => {
		const s = await scene([IMPLEMENTER, { name: "codex", provider: "openai", adapter: "codex" }, { name: "other", provider: "google" }]);
		const holder = await codexJob(s, "codex");
		const task = await insertTask(s.projectId, "RUNNING");
		await implemented(task, s, "implementer", false);
		const answer = await review({ taskId: task, machineId: s.worker, checks: [], settle: { reviewerId: s.agents.codex! } });
		assert.deepEqual(answer, { kind: "wait", filters: ["adapter_exclusive"] });
		assert.deepEqual(await waitRows(task), ["settle"]);
		await leave(holder);
		assert.ok((await wakeRows(task)).length >= 1, "a task in RUNNING that waits for its settler's place is woken");
	});
});
