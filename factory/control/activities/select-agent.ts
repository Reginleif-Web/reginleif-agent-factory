// SelectAgent (temporal.md "Activities"): local, key task id + attempt. The decision is stored as a task event under
// that key before anything else uses it, so a retry (also after a crash between the two steps) returns the stored one
// and never routes again on changed load. No eligible agent: the decision is stored too, then the activity fails
// non-retryably ("no agent allowed by profile"); the workflow leaves the task ASSIGNED and notifies (`no_eligible_agent`).
// When the only thing that refused the agents is the task's spent token or cost budget (filter `run_budget`), the failure is
// `RunBudgetExhausted` instead, and the workflow pauses the task for the owner (temporal.md "Run budgets").
//
// The capacity limits are enforced by an atomic claim (database.md "Capacity claims"): one transaction takes the routing lock, reads the load
// other tasks hold, decides, stores the decision and writes the task's claim (project, agent, machine, and the machine-exclusive adapter's
// key). Two routings at once are serialized by the lock, so each sees the other's claim: at most `limit` tasks hold a place, and when a place
// is free one of the competitors always gets it. The claim covers the gap between this decision and the task's run (the run is counted from
// then on, database.md "Occupancy"); it is released by a trigger when the task leaves the states that hold an agent (migration 0022) or its run
// ends (migration 0027), or replaced by this task's next decision. A retry whose claim was released meanwhile claims the stored pair again when
// it still fits; when it no longer fits, the task is refused (`NoEligibleAgent`) and routes afresh at its next attempt.
import { randomUUID } from "node:crypto";
import { ApplicationFailure } from "@temporalio/activity";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { exclusiveKey, isMachineExclusive } from "../../adapters/machine-exclusive.ts";
import { capacityClaimRepo } from "../../db/repo/capacity-claims.ts";
import { createRepo } from "../../db/repo/index.ts";
import { routingReadRepo } from "../../db/repo/routing-reads.ts";
import { stableId } from "../../workflows/stable-id.ts";
import { capacityFilter, route, type FilterName, type RoutingDecision } from "../routing.ts";
import { readRunBudget } from "../run-budget.ts";

export const NO_ELIGIBLE_AGENT = "NoEligibleAgent";
export const NO_AGENT_MESSAGE = "no agent allowed by profile";
export const ROUTED_EVENT = "agent_routed";

export interface SelectAgentInput { taskId: string; attempt: number }

export const selectAgentKey = (taskId: string, attempt: number): string => `select-agent:${taskId}:${attempt}`;

/** The failure of a selection that only the spent budget refused (temporal.md "Run budgets"): the task is paused for the owner, not made to wait. Its detail is the budget. */
export const RUN_BUDGET_EXHAUSTED = "RunBudgetExhausted";
export const RUN_BUDGET_MESSAGE = "the task's token or cost budget is spent";

/** Every agent that was refused was refused by the budget: nothing but the owner's decision (more budget, or none) changes that. */
const refusedByBudgetOnly = (decision: RoutingDecision): boolean =>
	decision.budget !== undefined && decision.failures.length > 0 && decision.failures.every((failure) => failure.filter === "run_budget");

const settle = (decision: RoutingDecision): RoutingDecision & { chosen: NonNullable<RoutingDecision["chosen"]> } => {
	if (decision.chosen === null && refusedByBudgetOnly(decision)) throw ApplicationFailure.nonRetryable(RUN_BUDGET_MESSAGE, RUN_BUDGET_EXHAUSTED, decision.budget, decision.reason);
	if (decision.chosen === null) throw ApplicationFailure.nonRetryable(NO_AGENT_MESSAGE, NO_ELIGIBLE_AGENT, decision.failedFilters, decision.reason);
	return decision as RoutingDecision & { chosen: NonNullable<RoutingDecision["chosen"]> };
};

/** A stored decision that cannot be claimed any more: the same decision with no agent chosen and the limit that refused it. Not stored. */
const refused = (stored: RoutingDecision, filter: FilterName): RoutingDecision => ({
	...stored, chosen: null, ranking: [], failures: [{ agentId: stored.chosen?.agentId ?? null, workerId: stored.chosen?.workerId ?? null, filter }], failedFilters: [filter],
	reason: `the stored decision no longer fits: ${filter}`,
});

export const SelectAgent = async (db: PostgresJsDatabase<any>, { taskId, attempt }: SelectAgentInput) => {
	const dedupeKey = selectAgentKey(taskId, attempt);
	const decision = await db.transaction(async (tx): Promise<RoutingDecision> => {
		const repo = createRepo(tx);
		const reads = routingReadRepo(tx);
		const claims = capacityClaimRepo(tx);
		// Everything below sees what the routings before this one committed: the lock is taken before the first read.
		await claims.lock();
		const task = await repo.tasks.get(taskId);
		if (!task) throw ApplicationFailure.nonRetryable(`unknown task ${taskId}`, "UnknownTask");
		const projectId = task.projectId;
		const load = await claims.load(projectId, taskId);
		const stored = await reads.eventByDedupe(taskId, dedupeKey);
		if (stored) {
			const payload = stored.payload as RoutingDecision;
			if (payload.chosen === null) return payload;
			if ((await claims.liveOf(taskId))?.decisionKey === dedupeKey) return payload;
			const [agent, worker, policy] = await Promise.all([repo.agents.get(payload.chosen.agentId), repo.workers.get(payload.chosen.workerId), repo.policies.effective(projectId)]);
			if (!agent || !worker) return refused(payload, "no_agents");
			const full = capacityFilter(agent, worker, policy ?? null, load);
			if (full !== null) return refused(payload, full);
			await claims.release(taskId, "replaced");
			await claims.insert({ id: randomUUID(), decisionKey: dedupeKey, taskId, projectId, agentId: agent.id, workerId: worker.id, exclusiveKey: isMachineExclusive(agent.adapterType) ? exclusiveKey(agent.adapterType!, worker.id) : null });
			return payload;
		}
		const revision = task.currentRevision === null ? undefined : await repo.tasks.getRevision(taskId, task.currentRevision);
		const [agents, workers, policy, projectRules, globalRules, implementerProviders, pastSuccesses, allowedAgents] = await Promise.all([
			repo.agents.list({ enabled: true }), repo.workers.list(), repo.policies.effective(projectId),
			projectId ? repo.routingRules.list(projectId) : Promise.resolve([]), repo.routingRules.list(null),
			reads.implementerProviders(taskId), reads.pastSuccesses(), reads.allowedAgents(taskId),
		]);
		// The budget is read under the lock like the load, so the spend a decision is made on is the spend the runs before it recorded; null (no query) when no limit is set.
		const budget = await readRunBudget(tx, taskId, policy);
		const routed = route({
			task: { id: taskId, priority: task.priority, constraints: revision?.constraints ?? null },
			agents, workers, policy: policy ?? null, rules: [...projectRules, ...globalRules],
			load, allowedAgents, implementerProviders, pastSuccesses, now: new Date(), budget,
		});
		// persist is idempotent on (task, dedupe key); the lock leaves no concurrent twin, and a row that is there anyway is the decision.
		const row = await repo.taskEvents.persist({
			id: stableId("event", taskId, dedupeKey), taskId, runId: null, eventType: ROUTED_EVENT, actorType: "workflow", actorId: null,
			payload: routed, correlationId: null, dedupeKey,
		}, undefined, { adoptStored: true });
		const decided = row.payload as RoutingDecision;
		// The task's earlier place is over whatever this decision is: it holds the new one, or none. Written after the event, so the row locks of the
		// task are taken in the order every other writer of the task takes them (task row, then claim).
		await claims.release(taskId, "replaced");
		if (decided.chosen !== null) {
			const agent = agents.find((a) => a.id === decided.chosen!.agentId)!;
			await claims.insert({
				id: randomUUID(), decisionKey: dedupeKey, taskId, projectId, agentId: agent.id, workerId: decided.chosen.workerId,
				exclusiveKey: isMachineExclusive(agent.adapterType) ? exclusiveKey(agent.adapterType!, decided.chosen.workerId) : null,
			});
		}
		return decided;
	});
	return settle(decision);
};
