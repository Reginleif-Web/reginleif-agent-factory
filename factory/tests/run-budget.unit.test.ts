// Run-level token and cost budgets (spec 17, temporal.md "Run budgets"): the pure rules, the routing filter and the machine's check on
// every status read. The numbers are arbitrary fixtures chosen for their order; none is a product default (a budget is unset until the
// owner sets `max_tokens` / `max_cost` in an execution policy).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentAdapter, RunStatus, UsageReport } from "../adapters/api.ts";
import { CONTRACT_VERSION, MACHINE_CONTRACTS, SAMPLE_USAGE, type RunUsageValue } from "../contracts/machine-activities.ts";
import { allowanceOf, crossedBy, isPriced, limitsOfPolicy, reservedOut, runCrossed, usageMetricsOf, type RunBudgetState } from "../contracts/run-budget.ts";
import { route, type RoutingAgent, type RoutingInput, type RoutingLoad, type RoutingWorker } from "../control/routing.ts";
import { executionActivities } from "../worker/activities/execution.ts";
import type { MachineDeps } from "../worker/activities/deps.ts";

const state = (over: { tokens?: number | null; cost?: number | null; spentTokens?: number; spentCost?: number; tokensUnknown?: boolean; costUnknown?: boolean } = {}): RunBudgetState => ({
	policyId: "policy-1",
	limits: { tokens: over.tokens === undefined ? 1000 : over.tokens, cost: over.cost === undefined ? null : over.cost },
	spent: { tokens: over.spentTokens ?? 0, tokensUnknown: over.tokensUnknown ?? false, cost: over.spentCost ?? 0, costUnknown: over.costUnknown ?? false },
});

test("a limit that is reached is crossed; no limit is never crossed", () => {
	assert.deepEqual(crossedBy({ tokens: 1000, cost: null }, { tokens: 999, cost: 5 }), []);
	assert.deepEqual(crossedBy({ tokens: 1000, cost: null }, { tokens: 1000, cost: 5 }), ["tokens"]);
	assert.deepEqual(crossedBy({ tokens: 1000, cost: 2.5 }, { tokens: 10, cost: 2.5 }), ["cost"]);
	assert.deepEqual(crossedBy({ tokens: null, cost: null }, { tokens: 1e12, cost: 1e12 }), []);
});

test("the allowance of a run is the limit less the spend, never below zero, and null where there is no limit", () => {
	assert.deepEqual(allowanceOf(state({ tokens: 1000, cost: 4, spentTokens: 300, spentCost: 1.5 })), { tokens: 700, cost: 2.5 });
	assert.deepEqual(allowanceOf(state({ tokens: 1000, cost: null, spentTokens: 5000 })), { tokens: 0, cost: null });
});

test("a figure the run did not report proves nothing: an unknown figure is never counted as zero", () => {
	const allowance = { tokens: 1000, cost: 2 };
	assert.deepEqual(runCrossed(allowance, {}), [], "no figure at all");
	assert.deepEqual(runCrossed(allowance, { wallSeconds: 99999 }), [], "wall time is no token and no cost");
	assert.deepEqual(runCrossed(allowance, { tokensIn: 999 }), [], "the missing part only adds, the known part is below");
	assert.deepEqual(runCrossed(allowance, { tokensIn: 1000 }), ["tokens"], "the known part alone proves the crossing");
	assert.deepEqual(runCrossed(allowance, { tokensIn: 600, tokensOut: 400 }), ["tokens"]);
	assert.deepEqual(runCrossed(allowance, { costEstimate: 2 }), ["cost"]);
	assert.deepEqual(runCrossed({ tokens: null, cost: null }, { tokensIn: 1e9, costEstimate: 1e9 }), []);
});

test("the policy columns are the limits; an unset column is no limit", () => {
	assert.deepEqual(limitsOfPolicy({ maxTokens: 500, maxCost: "1.25" }), { tokens: 500, cost: 1.25 });
	assert.deepEqual(limitsOfPolicy({ maxTokens: null, maxCost: null }), { tokens: null, cost: null });
	assert.deepEqual(limitsOfPolicy(undefined), { tokens: null, cost: null });
});

test("a run record keeps tokens and wall time as reported, the cost only of a priced agent, and leaves a missing figure out", () => {
	const usage = { tokensIn: 10, tokensOut: 5, costEstimate: 0.5, wallSeconds: 12 };
	assert.deepEqual(usageMetricsOf(usage, true), { tokens_in: 10, tokens_out: 5, cost_estimate: 0.5, wall_seconds: 12 });
	assert.deepEqual(usageMetricsOf(usage, false), { tokens_in: 10, tokens_out: 5, wall_seconds: 12 }, "a subscription agent shows no cost, whatever the adapter estimated");
	assert.deepEqual(usageMetricsOf({ wallSeconds: null }, true), {}, "nothing reported, nothing stored: never zero");
});

test("an agent is priced when it declares a cost", () => {
	assert.equal(isPriced({ cost: 3 }), true);
	assert.equal(isPriced({}), false);
	assert.equal(isPriced(null), false);
	assert.equal(isPriced({ cost: "3" }), false);
});

// ---- routing: the check before a start ----

const agent = (id: string, capabilities: Record<string, unknown>): RoutingAgent => ({
	id, provider: `provider-${id}`, adapterType: "cli", enabled: true, concurrencyLimit: null, configuration: {}, capabilities: { verified: ["code"], tools: ["edit"], ...capabilities },
});
const worker: RoutingWorker = { id: "w1", platform: "linux", status: "online", concurrencyLimit: null, capabilities: { adapters: ["cli"] } };
const NO_LOAD: RoutingLoad = { projectActive: 0, projectAgentActive: {}, agentActive: {}, workerActive: {}, exclusiveActive: {} };
const base = (over: Partial<RoutingInput> = {}): RoutingInput => ({
	task: { id: "t1", priority: 5, constraints: { requiredCapability: "code" } }, agents: [], workers: [worker], policy: null, rules: [], load: NO_LOAD,
	allowedAgents: null, implementerProviders: [], pastSuccesses: {}, now: new Date("2030-01-01T00:00:00.000Z"), ...over,
});

test("an exhausted budget stops a priced agent before the start and names the filter", () => {
	const decision = route(base({ agents: [agent("priced", { cost: 1 })], budget: state({ tokens: 1000, spentTokens: 1000 }) }));
	assert.equal(decision.chosen, null);
	assert.deepEqual(decision.failedFilters, ["run_budget"]);
	assert.deepEqual(decision.budget, state({ tokens: 1000, spentTokens: 1000 }), "the decision stores the budget it was made under");
});

test("a subscription agent (no price) is not stopped by a token or cost budget: wall time and the number of runs bound it", () => {
	const decision = route(base({ agents: [agent("priced", { cost: 1 }), agent("subscription", {})], budget: state({ tokens: 1000, cost: 1, spentTokens: 5000, spentCost: 9 }) }));
	assert.equal(decision.chosen?.agentId, "subscription");
	assert.equal(decision.allowance, undefined, "no allowance: nothing for the machine to cut a subscription run on");
	assert.deepEqual(decision.failures.map((f) => [f.agentId, f.filter]), [["priced", "run_budget"]]);
});

test("the chosen priced agent gets the allowance its run is cut on; the spend that is only a lower bound still gives one", () => {
	const decision = route(base({ agents: [agent("priced", { cost: 1 })], budget: state({ tokens: 1000, cost: 2, spentTokens: 400, spentCost: 0.5, costUnknown: true }) }));
	assert.equal(decision.chosen?.agentId, "priced");
	assert.deepEqual(decision.allowance, { tokens: 600, cost: 1.5 });
});

test("an unknown spend does not stop a start, and is reported as unknown", () => {
	const unknown = state({ tokens: 1000, spentTokens: 0, tokensUnknown: true });
	const decision = route(base({ agents: [agent("priced", { cost: 1 })], budget: unknown }));
	assert.equal(decision.chosen?.agentId, "priced", "a spend nobody measured is not a spend that is proven");
	assert.equal(decision.budget?.spent.tokensUnknown, true);
});

const reserving = (over: { tokens?: number | null; cost?: number | null; spentTokens?: number; spentCost?: number; reservedTokens?: number; reservedCost?: number }): RunBudgetState =>
	({ ...state(over), reserved: { tokens: over.reservedTokens ?? 0, cost: over.reservedCost ?? 0 } });

test("the allowance is the limit less the spend and less what the live priced runs of the tree have reserved; a state with no reservation reads as before", () => {
	assert.deepEqual(allowanceOf(reserving({ tokens: 1000, cost: 4, spentTokens: 300, spentCost: 1.5, reservedTokens: 200, reservedCost: 1 })), { tokens: 500, cost: 1.5 });
	assert.deepEqual(allowanceOf(reserving({ tokens: 1000, cost: null, spentTokens: 300, reservedTokens: 5000, reservedCost: 9 })), { tokens: 0, cost: null }, "never below zero; no limit, no allowance");
	assert.deepEqual(allowanceOf(state({ tokens: 1000, spentTokens: 300 })), { tokens: 700, cost: null }, "a decision stored before reservations existed has none");
});

test("a budget that is reserved but not spent is told from one that is spent", () => {
	assert.deepEqual(reservedOut(reserving({ tokens: 1000, spentTokens: 300, reservedTokens: 700 })), ["tokens"]);
	assert.deepEqual(reservedOut(reserving({ tokens: 1000, spentTokens: 300, reservedTokens: 699 })), []);
	assert.deepEqual(reservedOut(reserving({ tokens: 1000, cost: 2, spentTokens: 1000, reservedTokens: 5 })), [], "a spent budget is a crossing (crossedBy), not a reservation");
	assert.deepEqual(reservedOut(reserving({ tokens: null, cost: 2, spentCost: 0.5, reservedCost: 1.5 })), ["cost"]);
	assert.deepEqual(reservedOut(state({ tokens: 1000 })), [], "no reservation");
});

test("a priced agent waits while the whole remaining budget is reserved by live runs of the tree, and a subscription agent still starts", () => {
	const budget = reserving({ tokens: 1000, spentTokens: 300, reservedTokens: 700 });
	const only = route(base({ agents: [agent("priced", { cost: 1 })], budget }));
	assert.equal(only.chosen, null);
	assert.deepEqual(only.failedFilters, ["run_budget_reserved"], "not run_budget: nothing is exhausted, a run that ends frees it");
	const mixed = route(base({ agents: [agent("priced", { cost: 1 }), agent("subscription", {})], budget }));
	assert.equal(mixed.chosen?.agentId, "subscription");
	assert.equal(mixed.allowance, undefined);
	assert.deepEqual(budget, mixed.budget, "the decision stores the reservation it was made under");
});

test("the allowance of the chosen priced agent leaves out what is reserved", () => {
	const decision = route(base({ agents: [agent("priced", { cost: 1 })], budget: reserving({ tokens: 1000, cost: 2, spentTokens: 400, spentCost: 0.5, reservedTokens: 100, reservedCost: 0.25 }) }));
	assert.deepEqual(decision.allowance, { tokens: 500, cost: 1.25 });
});

test("a spent budget is run_budget whatever is reserved", () => {
	const decision = route(base({ agents: [agent("priced", { cost: 1 })], budget: reserving({ tokens: 1000, spentTokens: 1000, reservedTokens: 3 }) }));
	assert.deepEqual(decision.failedFilters, ["run_budget"]);
});

test("a task with no budget is routed as before: no filter, no allowance, no budget in the decision", () => {
	for (const budget of [undefined, null, state({ tokens: null, cost: null, spentTokens: 1e9 })]) {
		const decision = route(base({ agents: [agent("priced", { cost: 1 })], ...(budget === undefined ? {} : { budget }) }));
		assert.equal(decision.chosen?.agentId, "priced");
		assert.equal(decision.allowance, undefined);
		assert.deepEqual(decision.failedFilters, []);
	}
});

// ---- the machine: the check on every status read ----

const usageReport = (over: Partial<UsageReport> = {}): UsageReport => ({ provider: "test", model: null, source: "estimated", startedAt: null, endedAt: null, wallSeconds: 5, ...over });

/** MonitorExecution over a scripted adapter: each look returns the next status; nothing else of the machine is needed. */
const monitorWith = (statuses: RunStatus[]) => {
	let looks = 0;
	const adapter = { getStatus: async (): Promise<RunStatus> => statuses[Math.min(looks++, statuses.length - 1)]! } as unknown as AgentAdapter;
	const deps = {
		settings: { monitorPollMs: 1 }, adapters: { claude: adapter }, clock: { sleep: async () => undefined, now: () => 0 },
		ledger: { get: async () => ({ provider: "claude", role: "implement", worktreePath: "/w" }) },
		results: { get: async () => undefined, put: async () => undefined },
		runtime: () => ({ heartbeat: () => undefined, signal: undefined, previousDetails: () => undefined }),
		open: () => ({ folder: {} }), table: {},
	} as unknown as MachineDeps;
	return {
		run: (budget?: { tokens: number | null; cost: number | null }) => executionActivities(deps).MonitorExecution({ contractVersion: CONTRACT_VERSION, executionId: "exec-1", logOffset: 0, ...(budget === undefined ? {} : { budget }) }) as Promise<{ state: string; logOffset: number; usage?: RunUsageValue }>,
		looks: () => looks,
	};
};
const running = (usage: Partial<UsageReport>): RunStatus => ({ state: "running", outputBytes: 1, usage: usageReport(usage), lastOutputAt: null });
const exited = (usage: Partial<UsageReport>): RunStatus => ({ state: "exited", outputBytes: 2, usage: usageReport(usage), lastOutputAt: null });

test("a run that reaches its token allowance is reported over budget at once, with the usage it had, before it ends", async () => {
	const monitor = monitorWith([running({ tokensIn: 100 }), running({ tokensIn: 2500, tokensOut: 600 }), exited({ tokensIn: 9000, tokensOut: 9000 })]);
	const out = await monitor.run({ tokens: 3000, cost: null });
	assert.equal(out.state, "over_budget");
	assert.equal(monitor.looks(), 2, "it stopped at the look that crossed, not at the end of the run");
	assert.deepEqual(out.usage, { source: "estimated", provider: "test", model: null, startedAt: null, endedAt: null, wallSeconds: 5, tokensIn: 2500, tokensOut: 600 });
});

test("a run that reaches its cost allowance is reported over budget", async () => {
	const out = await monitorWith([running({ costEstimate: 0.4 }), running({ costEstimate: 1.2 })]).run({ tokens: null, cost: 1 });
	assert.equal(out.state, "over_budget");
	assert.equal(out.usage?.costEstimate, 1.2);
});

test("a run that reports no figure is never cut: unknown is not zero and not over", async () => {
	const out = await monitorWith([running({}), running({}), exited({})]).run({ tokens: 1, cost: 0.01 });
	assert.equal(out.state, "exited");
});

test("with no allowance the run is watched as before, whatever it reports", async () => {
	for (const budget of [undefined, { tokens: null, cost: null }]) {
		const out = await monitorWith([running({ tokensIn: 1e9, costEstimate: 1e9 }), exited({ tokensIn: 1e9 })]).run(budget);
		assert.equal(out.state, "exited");
		assert.equal(out.usage, undefined);
	}
});

test("the contract: MonitorExecution takes an optional allowance and may answer over_budget with usage", () => {
	const c = MACHINE_CONTRACTS.MonitorExecution;
	assert.ok(c.input.safeParse({ contractVersion: CONTRACT_VERSION, executionId: "e", logOffset: 0 }).success, "an input without a budget is as before");
	assert.ok(c.input.safeParse({ contractVersion: CONTRACT_VERSION, executionId: "e", logOffset: 0, budget: { tokens: 5, cost: null } }).success);
	assert.ok(c.output.safeParse({ state: "over_budget", logOffset: 0, usage: SAMPLE_USAGE }).success);
	assert.equal(c.output.safeParse({ state: "over_budget", logOffset: 0 }).success, false, "an over-budget answer carries the usage it was decided on");
});
