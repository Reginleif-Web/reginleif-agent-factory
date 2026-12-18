// The budget of a task tree bounds the tree's total spend (temporal.md "Run budgets", "Reservations"): the allowance a priced run is granted
// already accounts for what the priced runs of the same tree that are live may still spend. Real database, truly concurrent routings (a pool of
// connections, every routing started at once), no Temporal. The numbers are arbitrary fixtures chosen for their order; none is a product default.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createControlActivities } from "../control/activities/index.ts";
import { NO_ELIGIBLE_AGENT, RUN_BUDGET_EXHAUSTED } from "../control/activities/select-agent.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo } from "../db/repo/index.ts";
import { connectBench, createDatabaseBench, jsonb } from "./database-bench.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let admin: ReturnType<typeof connectBench>;
let pool: ReturnType<typeof postgres>;
let activities: ReturnType<typeof createControlActivities>;

// Source: as many connections as a test routes tasks at once (at most 4 siblings), so the routings truly overlap.
const POOL_SIZE = 4;

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	admin = connectBench(bench.migratorUrl);
	// The activities run as the control role, as in production: a missing grant on a column of `capacity_claims` fails here.
	pool = postgres(bench.controlUrl, { max: POOL_SIZE });
	const db = drizzle(pool);
	activities = createControlActivities(createRepo(db), db);
});

after(async () => {
	await pool?.end();
	await admin?.end();
	await bench?.dispose();
});

interface Scene { projectId: string; worker: string; priced: string; subscription: string }
type Limits = { maxTokens?: number; maxCost?: string };

/** A project under a budget, one machine, a priced agent and a subscription agent (only the named ones enabled; the earlier tests' agents are switched off). */
const scene = async (limits: Limits, enabled: "priced" | "subscription"): Promise<Scene> => {
	await admin`UPDATE agents SET enabled = false`;
	await admin`UPDATE workers SET status = 'disabled'`;
	const projectId = randomUUID();
	await createRepo(drizzle(admin)).projects.create({ id: projectId, name: `p-${projectId}`, workspacePolicy: "worktree" });
	await admin`INSERT INTO execution_policies (id, project_id, version, max_tokens, max_cost) VALUES (${randomUUID()}, ${projectId}, 1, ${limits.maxTokens ?? null}, ${limits.maxCost ?? null})`;
	const worker = randomUUID();
	await admin`INSERT INTO workers (id, name, platform, status, capabilities) VALUES (${worker}, ${`w-${worker}`}, 'linux', 'online', ${jsonb({ adapters: ["cli"] })}::text::jsonb)`;
	const agent = async (name: string, caps: Record<string, unknown>, on: boolean): Promise<string> => {
		const id = randomUUID();
		await admin`INSERT INTO agents (id, name, provider, adapter_type, enabled, capabilities) VALUES (${id}, ${`${name}-${id}`}, ${`prov-${id}`}, 'cli', ${on}, ${jsonb({ verified: ["code"], tools: [], ...caps })}::text::jsonb)`;
		return id;
	};
	return { projectId, worker, priced: await agent("priced", { cost: 1 }, enabled === "priced"), subscription: await agent("subscription", {}, enabled === "subscription") };
};

let taskNo = 0;
/** A task in ASSIGNED; a child when `parent` is given (the budget is the root's, over the whole tree). */
const task = async (s: Scene, parent: string | null = null): Promise<string> => {
	const id = randomUUID();
	taskNo += 1;
	await admin`INSERT INTO tasks(id, project_id, parent_task_id, title, status, origin_type, depth, workflow_id, current_revision) VALUES (${id}, ${s.projectId}, ${parent}, ${`reserve-${taskNo}`}, 'ASSIGNED', 'owner', ${parent === null ? 0 : 1}, ${`task-${id}`}, 1)`;
	return id;
};
const siblings = async (s: Scene, n: number): Promise<string[]> => {
	const root = await task(s);
	const out = [];
	for (let i = 0; i < n; i += 1) out.push(await task(s, root));
	return out;
};

type Tokens = { tokens: number | null; cost: number | null };
interface Routed { taskId: string; chosen: boolean; allowance: Tokens | null; refusedBy: string[]; failure: string | null; budget?: { spent: { tokens: number; tokensUnknown: boolean }; reserved?: { tokens: number; cost: number } } }
const route = async (taskId: string, attempt = 1): Promise<Routed> => {
	try {
		const decision = await activities.SelectAgent({ taskId, attempt }) as { allowance?: Tokens; budget?: Routed["budget"] };
		return { taskId, chosen: true, allowance: decision.allowance ?? null, refusedBy: [], failure: null, ...(decision.budget === undefined ? {} : { budget: decision.budget }) };
	} catch (error) {
		const failure = error as { type?: string; details?: unknown[] };
		assert.ok(failure.type === NO_ELIGIBLE_AGENT || failure.type === RUN_BUDGET_EXHAUSTED, `unexpected failure: ${String(error)}`);
		return { taskId, chosen: false, allowance: null, refusedBy: failure.type === NO_ELIGIBLE_AGENT ? ((failure.details?.[0] as string[] | undefined) ?? []) : [], failure: failure.type ?? null };
	}
};
const routeAll = (taskIds: string[]): Promise<Routed[]> => Promise.all(taskIds.map((id) => route(id)));
const granted = (outcomes: Routed[]): Routed[] => outcomes.filter((o) => o.chosen && o.allowance !== null);

let attempt = 0;
/** The task's run starts on the agent (the run takes the claim over) and later ends with the usage it reported (the end of the run ends the claim: migration 0027). */
const startRun = async (taskId: string, s: Scene, agent: string, role = "implementer"): Promise<string> => {
	const id = randomUUID();
	attempt += 1;
	await admin`INSERT INTO task_runs(id, task_id, role, agent_id, worker_id, execution_id, status, attempt_number) VALUES (${id}, ${taskId}, ${role}, ${agent}, ${s.worker}, ${randomUUID()}, 'running', ${attempt})`;
	return id;
};
const endRun = async (runId: string, usage: Record<string, number> | null, status = "finished"): Promise<void> => {
	await admin`UPDATE task_runs SET status = ${status}, usage_metrics = ${usage === null ? null : jsonb(usage)}::text::jsonb WHERE id = ${runId}`;
};
const liveClaims = async (taskId: string): Promise<number> => Number((await admin`SELECT count(*) AS n FROM capacity_claims WHERE task_id = ${taskId} AND released_at IS NULL`)[0]!.n);

describe("the allowances granted to concurrent runs of one task tree never exceed what is left of the budget", () => {
	for (const [label, limits, total] of [
		["tokens", { maxTokens: 1000 }, { tokens: 1000, cost: null }],
		["cost", { maxCost: "10" }, { tokens: null, cost: 10 }],
	] as const) {
		test(`${label}: four sibling tasks of one root routed at once together get at most the remaining budget; the others wait`, async () => {
			const s = await scene(limits, "priced");
			const outcomes = await routeAll(await siblings(s, 4));
			const grants = granted(outcomes);
			assert.equal(grants.length, 1, "the whole remaining budget is one run's allowance: it is spent by that run or released when it ends");
			assert.deepEqual(grants[0]!.allowance, total);
			const sum = (key: "tokens" | "cost"): number => grants.reduce((acc, o) => acc + (o.allowance?.[key] ?? 0), 0);
			assert.ok(sum("tokens") <= (total.tokens ?? 0) && sum("cost") <= (total.cost ?? 0), "the granted allowances together stay within the budget");
			for (const o of outcomes.filter((x) => !x.chosen)) {
				assert.equal(o.failure, NO_ELIGIBLE_AGENT, "a budget that is reserved, not spent, is a wait, not the pause of an exhausted budget");
				assert.deepEqual(o.refusedBy, ["run_budget_reserved"]);
			}
		});
	}

	test("a sibling of another root is another budget: its allowance is not reduced", async () => {
		const s = await scene({ maxTokens: 1000 }, "priced");
		const [a] = await siblings(s, 1);
		const [b] = await siblings(s, 1);
		const outcomes = await Promise.all([route(a!), route(b!)]);
		assert.deepEqual(outcomes.map((o) => o.allowance), [{ tokens: 1000, cost: null }, { tokens: 1000, cost: null }]);
	});

	test("the reservation is replaced by the actual spend when the run ends: the next sibling gets the budget less what the run spent", async () => {
		const s = await scene({ maxTokens: 1000 }, "priced");
		const [first, second] = await siblings(s, 2);
		const a = await route(first!);
		assert.deepEqual(a.allowance, { tokens: 1000, cost: null });
		const run = await startRun(first!, s, s.priced);
		assert.deepEqual((await route(second!)).refusedBy, ["run_budget_reserved"], "while the first run is live its allowance is reserved");
		await endRun(run, { tokens_in: 200, tokens_out: 100 });
		assert.equal(await liveClaims(first!), 0, "the end of the run ends the claim, and its reservation with it");
		const b = await route(second!, 2);
		assert.deepEqual(b.allowance, { tokens: 700, cost: null }, "1000 less the 300 the run spent: not the 1000 reserved, not 0");
		assert.equal(b.budget?.spent.tokens, 300);
		assert.deepEqual(b.budget?.reserved, { tokens: 0, cost: 0 });
	});

	test("a run that ends having reported nothing frees its reservation and is unknown, never a spend of zero reported as known", async () => {
		const s = await scene({ maxTokens: 1000 }, "priced");
		const [first, second] = await siblings(s, 2);
		await route(first!);
		await endRun(await startRun(first!, s, s.priced), null, "failed");
		const b = await route(second!, 2);
		assert.deepEqual(b.allowance, { tokens: 1000, cost: null });
		assert.equal(b.budget?.spent.tokensUnknown, true, "the run's spend is unknown, the decision says so");
	});

	test("a task that leaves the places it holds before its run started (a pause) frees its reservation too", async () => {
		const s = await scene({ maxTokens: 1000 }, "priced");
		const [first, second] = await siblings(s, 2);
		await route(first!);
		assert.equal((await route(second!)).chosen, false);
		await admin`UPDATE tasks SET status = 'PAUSED', resume_to = 'ASSIGNED' WHERE id = ${first!}`;
		assert.equal(await liveClaims(first!), 0);
		assert.deepEqual((await route(second!, 2)).allowance, { tokens: 1000, cost: null });
	});

	test("a retried routing whose claim was released meanwhile takes the allowance afresh, under what the others reserve now", async () => {
		const s = await scene({ maxTokens: 1000 }, "priced");
		const [first, second] = await siblings(s, 2);
		assert.deepEqual((await route(first!)).allowance, { tokens: 1000, cost: null });
		// The first task's claim is released (its decision is stored): the second takes the whole budget.
		await admin`UPDATE capacity_claims SET released_at = now(), release_reason = 'test' WHERE task_id = ${first!} AND released_at IS NULL`;
		assert.deepEqual((await route(second!)).allowance, { tokens: 1000, cost: null });
		// The retry of the first routing finds its stored decision and claims it again: that must not grant the 1000 a second time.
		const retried = await route(first!);
		assert.equal(retried.chosen, false, "the stored allowance is not granted again");
		assert.deepEqual(retried.refusedBy, ["run_budget_reserved"]);
		assert.equal(await liveClaims(first!), 0);
	});

	test("a retry whose claim is still live returns its decision as it was granted and reserves once", async () => {
		const s = await scene({ maxTokens: 1000 }, "priced");
		const [first] = await siblings(s, 1);
		const one = await route(first!);
		const again = await route(first!);
		assert.deepEqual([one.allowance, again.allowance], [{ tokens: 1000, cost: null }, { tokens: 1000, cost: null }]);
		assert.equal(await liveClaims(first!), 1);
	});
});

describe("a subscription agent is outside the cost math", () => {
	test("sibling tasks routed to a subscription agent all start, with no allowance and no reservation", async () => {
		const s = await scene({ maxTokens: 10, maxCost: "0.01" }, "subscription");
		const outcomes = await routeAll(await siblings(s, 4));
		assert.equal(outcomes.filter((o) => o.chosen).length, 4);
		assert.ok(outcomes.every((o) => o.allowance === null));
	});

	test("a priced run that holds the whole budget does not hold up a sibling that is routed to a subscription agent", async () => {
		const s = await scene({ maxTokens: 1000 }, "priced");
		const [first, second] = await siblings(s, 2);
		assert.deepEqual((await route(first!)).allowance, { tokens: 1000, cost: null });
		await admin`UPDATE agents SET enabled = (id = ${s.subscription})`;
		const other = await route(second!);
		assert.equal(other.chosen, true);
		assert.equal(other.allowance, null);
	});
});
