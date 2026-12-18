// SelectAgent stages (agent-adapters.md "Routing"; modules.md F/control/routing.ts): 1 hard filters, 2 ranking,
// 3 the stored decision (built here, written by the activity). Pure: it takes plain data and never imports adapter
// code. Adapter capabilities are data only (jsonb of `agents.capabilities` / `workers.capabilities`); the one adapter rule routing
// knows, "one job at a time on a machine", is the data list of adapters/machine-exclusive.ts.
//
// The capacity limits (project, per agent, agent, machine, machine-exclusive adapter) compare against the load other tasks hold. The load
// is read, and the chosen pair claimed, in one transaction under the routing lock (control/activities/select-agent.ts): a limit is
// enforced by an atomic claim, never by a read followed by a write elsewhere.
//
// Data shapes this module reads (all optional; a missing field means "no claim", never a guess):
//  - task revision `constraints`: `{ role?: "implementer" | "reviewer", requiredCapability?: string, platform?: string }`
//  - `agents.capabilities`: `{ verified?: string[], tools?: string[], needsNetwork?: boolean, platforms?: string[], cost?: number }`
//    `verified` lists capabilities `validateEnvironment` confirmed; a declared but unchecked one is not listed and so
//    never satisfies the filter (agent-adapters.md getCapabilities).
//  - `agents.configuration`: `{ gateBlocked?: boolean, gateResetAt?: string }` the account and model gate: RecordRun sets both (one merging UPDATE) when a
//    run ends `limit` (agent-adapters.md "Limit state is recorded when `limit` is returned"); `gateResetAt` is always set
//    (the output's reset time, or now + `limit.maxWait`) and the gate is ignored once it is past; a gate without one blocks until removed by hand.
//  - `workers.capabilities`: `{ adapters?: string[] }` adapter types usable on that machine.
//  - `execution_policies.network`: `{ mode?: "none" | "restricted" | "full" }`; `allowedTools` null means unrestricted.
//  - `routing_rules.match`: `{ role?: string, requiredCapability?: string, priorityAtLeast?: number }`; `{}` matches all.

import { exclusiveKey, isMachineExclusive, MACHINE_EXCLUSIVE_LIMIT } from "../adapters/machine-exclusive.ts";
import { allowanceOf, crossedBy, hasLimit, isPriced, reservedOut, type BudgetLimits, type RunBudgetState } from "../contracts/run-budget.ts";

export interface RoutingAgent {
	id: string;
	provider: string | null;
	adapterType: string | null;
	capabilities: unknown;
	enabled: boolean | null;
	concurrencyLimit: number | null;
	configuration: unknown;
}
export interface RoutingWorker {
	id: string;
	platform: string | null;
	capabilities: unknown;
	status: string | null;
	concurrencyLimit: number | null;
}
export interface RoutingPolicy {
	allowedTools: string[] | null;
	network: unknown;
	maxConcurrentTasks: number | null;
	maxTasksPerAgent: number | null;
	maxCost: string | null;
}
export interface RoutingRule {
	id: string;
	position: number | null;
	match: unknown;
	preferredAgentIds: string[] | null;
}
export interface RoutingTask {
	id: string;
	priority: number | null;
	/** Task revision `constraints`. */
	constraints: unknown;
}
/**
 * What occupies a place now (database.md "Occupancy"): the live runs, and the live claims of the other tasks that no run has taken over yet (a claim
 * covers only the gap between a decision and its run). One task counts once in each scope. `route` only compares; it is called under the routing
 * lock, in the transaction that then writes the claim.
 */
export interface RoutingLoad {
	/** The project's other tasks that occupy a place. */
	projectActive: number;
	/** Tasks per agent inside the project: what `maxTasksPerAgent` counts. */
	projectAgentActive: Readonly<Record<string, number>>;
	/** Tasks per agent over all projects: what the agent's own `concurrencyLimit` counts. */
	agentActive: Readonly<Record<string, number>>;
	/** Tasks per machine. */
	workerActive: Readonly<Record<string, number>>;
	/** Tasks per machine-exclusive adapter on a machine, by `exclusiveKey(adapterType, workerId)`. */
	exclusiveActive: Readonly<Record<string, number>>;
}
export interface RoutingInput {
	task: RoutingTask;
	agents: readonly RoutingAgent[];
	workers: readonly RoutingWorker[];
	policy: RoutingPolicy | null;
	/** In precedence order: the project's rules by position, then the global rules. */
	rules: readonly RoutingRule[];
	load: RoutingLoad;
	/** `allow_agent` owner decision for a review: the only agents allowed. Null when the owner did not restrict. */
	allowedAgents: readonly string[] | null;
	/** Providers of the implementer runs of this task (D20: a reviewer must differ). */
	implementerProviders: readonly string[];
	/** Accepted runs per agent: breaks a tie in the ranking. */
	pastSuccesses: Readonly<Record<string, number>>;
	/** The clock: a usage-limit gate with a reset time in the past no longer blocks. */
	now: Date;
	/** The task's budget under its policy (control/run-budget.ts); absent or null when the policy sets no limit: nothing is filtered and no allowance is made. */
	budget?: RunBudgetState | null;
}

export type FilterName =
	| "no_agents" | "agent_enabled" | "capability" | "worker_online" | "adapter_on_worker" | "platform" | "profile_tools" | "profile_network"
	| "project_limit" | "agent_task_limit" | "agent_concurrency" | "worker_concurrency" | "adapter_exclusive" | "budget" | "run_budget" | "run_budget_reserved" | "gate" | "allowed_agents" | "provider_differs";

export interface Failure { agentId: string | null; workerId: string | null; filter: FilterName }
export interface Candidate { agentId: string; workerId: string; ruleRank: number | null; cost: number | null; load: number; pastSuccesses: number }

/** The stored decision (agent-adapters.md): inputs, filters, ranking, chosen agent, reason. */
export interface RoutingDecision {
	inputs: { taskId: string; priority: number | null; role: string; requiredCapability: string | null; agents: number; workers: number };
	failures: Failure[];
	failedFilters: FilterName[];
	ranking: Candidate[];
	chosen: { agentId: string; workerId: string } | null;
	reason: string;
	/** The budget the decision was made under (what was spent, which figures are unknown); absent when the policy sets no limit. */
	budget?: RunBudgetState;
	/** What the chosen run may still spend (a priced agent under a budget); the machine cuts the run on it. Absent: the run is not cut on spend. */
	allowance?: BudgetLimits;
}

const obj = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const strings = (value: unknown): string[] | null => (Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : null);

const ruleMatches = (match: unknown, role: string, capability: string | null, priority: number | null): boolean => {
	const m = obj(match);
	if (typeof m.role === "string" && m.role !== role) return false;
	if (typeof m.requiredCapability === "string" && m.requiredCapability !== capability) return false;
	if (typeof m.priorityAtLeast === "number" && (priority ?? 0) < m.priorityAtLeast) return false;
	return true;
};

// The agent-level hard filters that say "this agent can act now", whatever the task. `route` applies them in its own order and
// `agentUnavailableFilter` (the chief engineer's availability, temporal.md) applies the same functions: one rule, two callers.

/**
 * The account and model gate: set (by RecordRun, on a `limit` outcome) while the agent's usage limit is spent, with the reset time
 * `gateResetAt` (the output's reset time, or now + `limit.maxWait`). A gate with a reset time clears itself at that time (the clock
 * is an input); one without (set by hand) stays until cleared by hand.
 */
export const gateBlocked = (agent: Pick<RoutingAgent, "configuration">, now: Date): boolean => {
	const config = obj(agent.configuration);
	if (config.gateBlocked !== true) return false;
	if (typeof config.gateResetAt !== "string") return true;
	const resetAt = Date.parse(config.gateResetAt);
	return Number.isNaN(resetAt) || resetAt > now.getTime();
};

/** The agent's declared cost is above the effective policy's cost ceiling. */
export const overBudget = (agent: Pick<RoutingAgent, "capabilities">, policy: Pick<RoutingPolicy, "maxCost"> | null): boolean => {
	const cost = obj(agent.capabilities).cost;
	return policy?.maxCost != null && typeof cost === "number" && cost > Number(policy.maxCost);
};

/** The machine is online and lists the agent's adapter type. */
export const workerRunsAdapter = (agent: Pick<RoutingAgent, "adapterType">, worker: Pick<RoutingWorker, "status" | "capabilities">): boolean =>
	worker.status === "online" && agent.adapterType !== null && (strings(obj(worker.capabilities).adapters) ?? []).includes(agent.adapterType);

/** The first agent-level filter that stops the agent from acting now, or null when none does. */
export const agentUnavailableFilter = (agent: RoutingAgent, workers: readonly RoutingWorker[], policy: Pick<RoutingPolicy, "maxCost"> | null, now: Date): FilterName | null => {
	if (agent.enabled !== true) return "agent_enabled";
	if (gateBlocked(agent, now)) return "gate";
	if (overBudget(agent, policy)) return "budget";
	if (!workers.some((w) => w.status === "online")) return "worker_online";
	if (!workers.some((w) => workerRunsAdapter(agent, w))) return "adapter_on_worker";
	return null;
};

// The capacity limits, one function each. `route` applies them in its own order, and the re-claim of a stored decision (SelectAgent)
// applies the same functions to the stored pair: one rule, two callers.

/** The project already holds as many tasks as its policy allows. */
export const projectFull = (policy: Pick<RoutingPolicy, "maxConcurrentTasks"> | null, load: RoutingLoad): boolean =>
	policy?.maxConcurrentTasks != null && load.projectActive >= policy.maxConcurrentTasks;

/** The agent-level capacity filter (per-project tasks of the agent, the agent's own concurrency), or null when the agent has room. */
export const agentCapacityFilter = (agent: Pick<RoutingAgent, "id" | "concurrencyLimit">, policy: Pick<RoutingPolicy, "maxTasksPerAgent"> | null, load: RoutingLoad): FilterName | null => {
	if (policy?.maxTasksPerAgent != null && (load.projectAgentActive[agent.id] ?? 0) >= policy.maxTasksPerAgent) return "agent_task_limit";
	if (agent.concurrencyLimit != null && (load.agentActive[agent.id] ?? 0) >= agent.concurrencyLimit) return "agent_concurrency";
	return null;
};

/** The machine-level capacity filter (the machine's concurrency, one job of a machine-exclusive adapter), or null when the machine has room. */
export const workerCapacityFilter = (agent: Pick<RoutingAgent, "adapterType">, worker: Pick<RoutingWorker, "id" | "concurrencyLimit">, load: RoutingLoad): FilterName | null => {
	if (worker.concurrencyLimit != null && (load.workerActive[worker.id] ?? 0) >= worker.concurrencyLimit) return "worker_concurrency";
	if (isMachineExclusive(agent.adapterType) && (load.exclusiveActive[exclusiveKey(agent.adapterType!, worker.id)] ?? 0) >= MACHINE_EXCLUSIVE_LIMIT) return "adapter_exclusive";
	return null;
};

/** The first capacity filter that stops this agent on this machine, or null: the whole capacity check of one pair. */
export const capacityFilter = (agent: RoutingAgent, worker: RoutingWorker, policy: RoutingPolicy | null, load: RoutingLoad): FilterName | null =>
	(projectFull(policy, load) ? "project_limit" : null) ?? agentCapacityFilter(agent, policy, load) ?? workerCapacityFilter(agent, worker, load);

export const route = (input: RoutingInput): RoutingDecision => {
	const constraints = obj(input.task.constraints);
	const role = constraints.role === "reviewer" ? "reviewer" : "implementer";
	const capability = typeof constraints.requiredCapability === "string" ? constraints.requiredCapability : null;
	const platform = typeof constraints.platform === "string" ? constraints.platform : null;
	const failures: Failure[] = [];
	const fail = (agentId: string | null, workerId: string | null, filter: FilterName): void => void failures.push({ agentId, workerId, filter });
	const policy = input.policy;
	const inputs = { taskId: input.task.id, priority: input.task.priority, role, requiredCapability: capability, agents: input.agents.length, workers: input.workers.length };
	// The budget of the task (temporal.md "Run budgets"): null when the policy sets no limit, so a task with no budget is routed as before.
	const budget = input.budget != null && hasLimit(input.budget.limits) ? input.budget : null;
	const budgetSpent = budget !== null && crossedBy(budget.limits, budget.spent).length > 0;
	const budgetReserved = budget !== null && !budgetSpent && reservedOut(budget).length > 0;
	const finish = (ranking: Candidate[]): RoutingDecision => {
		const failedFilters = [...new Set(failures.map((f) => f.filter))];
		const best = ranking[0];
		const stored = budget === null ? {} : { budget };
		// A priced agent's run is cut on what is left of the budget; a subscription agent has no price, so nothing is counted for it.
		return best
			? { inputs, failures, failedFilters, ranking, chosen: { agentId: best.agentId, workerId: best.workerId }, reason: `chosen ${best.agentId} on ${best.workerId} of ${ranking.length} eligible`, ...stored, ...(budget !== null && best.cost !== null ? { allowance: allowanceOf(budget) } : {}) }
			: { inputs, failures, failedFilters, ranking, chosen: null, reason: `no eligible agent; failed filters: ${failedFilters.join(", ") || "none"}`, ...stored };
	};
	if (input.agents.length === 0) {
		fail(null, null, "no_agents");
		return finish([]);
	}
	// Project limit is the same for every agent: one failure row, not one per agent.
	const full = projectFull(policy, input.load);
	if (full) fail(null, null, "project_limit");
	const ranking: Candidate[] = [];
	for (const agent of input.agents) {
		const caps = obj(agent.capabilities);
				if (agent.enabled !== true) { fail(agent.id, null, "agent_enabled"); continue; }
		if (capability !== null && !(strings(caps.verified) ?? []).includes(capability)) { fail(agent.id, null, "capability"); continue; }
		const tools = strings(caps.tools) ?? [];
		if (policy?.allowedTools != null && !tools.every((t) => policy.allowedTools!.includes(t))) { fail(agent.id, null, "profile_tools"); continue; }
		if (caps.needsNetwork === true && obj(policy?.network).mode === "none") { fail(agent.id, null, "profile_network"); continue; }
		if (gateBlocked(agent, input.now)) { fail(agent.id, null, "gate"); continue; }
		const cost = typeof caps.cost === "number" ? caps.cost : null;
		if (overBudget(agent, policy)) { fail(agent.id, null, "budget"); continue; }
		// The actual spend has reached the budget: a priced agent does not start. A subscription agent has no price, so no budget applies to it.
		if (budgetSpent && isPriced(agent.capabilities)) { fail(agent.id, null, "run_budget"); continue; }
		// What is left of the budget is all reserved by live priced runs of the tree (their allowances): none is spent yet, so this is a wait (a run that
		// ends frees its reservation or replaces it by its spend), not the pause of an exhausted budget.
		if (budgetReserved && isPriced(agent.capabilities)) { fail(agent.id, null, "run_budget_reserved"); continue; }
		if (role === "reviewer" && input.allowedAgents !== null && !input.allowedAgents.includes(agent.id)) { fail(agent.id, null, "allowed_agents"); continue; }
		if (role === "reviewer" && agent.provider !== null && input.implementerProviders.includes(agent.provider)) { fail(agent.id, null, "provider_differs"); continue; }
		const agentActive = input.load.agentActive[agent.id] ?? 0;
		const agentFull = agentCapacityFilter(agent, policy, input.load);
		if (agentFull !== null) { fail(agent.id, null, agentFull); continue; }
		const online = input.workers.filter((w) => w.status === "online");
		if (online.length === 0) { fail(agent.id, null, "worker_online"); continue; }
		const agentPlatforms = strings(caps.platforms);
		for (const worker of online) {
						if (!workerRunsAdapter(agent, worker)) { fail(agent.id, worker.id, "adapter_on_worker"); continue; }
			if ((platform !== null && worker.platform !== platform) || (agentPlatforms !== null && (worker.platform === null || !agentPlatforms.includes(worker.platform)))) { fail(agent.id, worker.id, "platform"); continue; }
			const workerActive = input.load.workerActive[worker.id] ?? 0;
			const workerFull = workerCapacityFilter(agent, worker, input.load);
			if (workerFull !== null) { fail(agent.id, worker.id, workerFull); continue; }
			if (full) continue;
			// `rules` arrive in precedence order (the project's by position, then the global ones); the first hit wins.
			const hit = input.rules.findIndex((r) => ruleMatches(r.match, role, capability, input.task.priority) && (r.preferredAgentIds ?? []).includes(agent.id));
			const rule = hit < 0 ? null : hit;
			ranking.push({ agentId: agent.id, workerId: worker.id, ruleRank: rule, cost, load: agentActive + workerActive, pastSuccesses: input.pastSuccesses[agent.id] ?? 0 });
		}
	}
	// Order: owner preference (a ranked rule first, lower position first), cheaper (unknown cost last), less loaded,
	// more past successes, then ids so the order is total and a retry on equal inputs picks the same pair.
	const cmp = (x: number | null, y: number | null): number => (x === y ? 0 : x === null ? 1 : y === null ? -1 : x - y);
	ranking.sort((a, b) =>
		cmp(a.ruleRank, b.ruleRank) || cmp(a.cost, b.cost) || a.load - b.load || b.pastSuccesses - a.pastSuccesses ||
		a.agentId.localeCompare(b.agentId) || a.workerId.localeCompare(b.workerId));
	return finish(ranking);
};
