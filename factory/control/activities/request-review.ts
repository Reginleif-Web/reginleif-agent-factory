import { randomUUID } from "node:crypto";
import { ApplicationFailure } from "@temporalio/activity";
import { and, eq, isNull } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { exclusiveKey, isMachineExclusive } from "../../adapters/machine-exclusive.ts";
import { capacityClaimRepo, capacityWaitRepo } from "../../db/repo/capacity-claims.ts";
import { createRepo } from "../../db/repo/index.ts";
import { capacityFilter, type FilterName } from "../routing.ts";
import { agents } from "../../db/schema/agents.ts";
import { taskRuns } from "../../db/schema/runs.ts";
import { taskReviews } from "../../db/schema/reviews.ts";

// RequestReview (temporal.md step 7, D20). Picks the reviewer and takes its place; it never decides a verdict. Independence is the rule of
// the database trigger af_0005_review_independence (a review by the implementer, or by an agent of an implementer's
// provider, is refused at insert); this activity applies the same rule before a reviewer run is spent, so the trigger
// stays the guard and not the selector. The capacity comes after the independence: of the independent reviewers the first that fits the
// limits on the implementer's machine gets a claim (database.md "Capacity claims"), and when none fits the answer is `wait`.
// Idempotency key: task + round (`settle` for the settling run of a dispute); a retry returns the same pick and claims once, and a
// round that already has a review row returns that reviewer.

export interface ReviewerCandidate {
	readonly id: string;
	readonly provider: string | null;
	readonly enabled: boolean;
	/** `capabilities.roles` of the agent (agent-adapters.md getCapabilities); a reviewer must list "reviewer". */
	readonly roles?: readonly string[];
}

export type ReviewerChoice =
	| { readonly kind: "reviewer"; readonly agentId: string; readonly provider: string }
	| { readonly kind: "none"; readonly reason: "no_other_provider" };

/**
 * temporal.md Reviewer (D20): enabled, another provider than every implementer, not an implementer itself, and its
 * declared roles list "reviewer" (a planner reviews only then). An agent whose provider is unknown can never be shown
 * independent, so it never counts as a reviewer. Ordered by id: the order a reviewer is preferred in.
 */
export const eligibleReviewers = (candidates: readonly ReviewerCandidate[], implementers: readonly ReviewerCandidate[]): ReviewerCandidate[] => {
	const barred = new Set(implementers.map((agent) => agent.provider));
	const barredIds = new Set(implementers.map((agent) => agent.id));
	return candidates
		.filter((agent) => agent.enabled && agent.provider !== null && !barred.has(agent.provider) && !barredIds.has(agent.id) && (agent.roles ?? []).includes("reviewer"))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
};

/** The first eligible reviewer, whatever the load: the choice before the capacity is looked at (RequestReview then takes the first that fits). */
export const pickReviewer = (candidates: readonly ReviewerCandidate[], implementers: readonly ReviewerCandidate[]): ReviewerChoice => {
	const chosen = eligibleReviewers(candidates, implementers)[0];
	return chosen ? { kind: "reviewer", agentId: chosen.id, provider: chosen.provider! } : { kind: "none", reason: "no_other_provider" };
};

export type MandatoryCheck = { readonly name: string; readonly mandatory: boolean; readonly status: "passed" | "failed" | "not_run" };

export type CheckGate =
	| { readonly kind: "proceed" }
	| { readonly kind: "failed"; readonly names: readonly string[] }
	| { readonly kind: "repair"; readonly names: readonly string[] }
	| { readonly kind: "blocked"; readonly blockKind: "check_environment"; readonly handler: "chief_engineer"; readonly names: readonly string[] };

/**
 * D26 check-not-run. A mandatory check that did not run is not a pass: the first time it gets one repair attempt, the
 * second time the task is BLOCKED `check_environment` for the chief engineer. It never leads on to review or to
 * AWAITING_APPROVAL. A failed mandatory check is a failure, not an environment problem.
 */
export const gateMandatoryChecks = (checks: readonly MandatoryCheck[], repairAttempted: boolean): CheckGate => {
	const mandatory = checks.filter((check) => check.mandatory);
	const failed = mandatory.filter((check) => check.status === "failed").map((check) => check.name);
	if (failed.length > 0) return { kind: "failed", names: failed };
	const notRun = mandatory.filter((check) => check.status === "not_run").map((check) => check.name);
	if (notRun.length === 0) return { kind: "proceed" };
	return repairAttempted ? { kind: "blocked", blockKind: "check_environment", handler: "chief_engineer", names: notRun } : { kind: "repair", names: notRun };
};

export interface RequestReviewInput {
	readonly taskId: string;
	readonly round: number;
	readonly checks: readonly MandatoryCheck[];
	readonly repairAttempted: boolean;
	/**
	 * The machine the reviewer runs on: the implementer's, where the worktree is. The reviewer's place on it (project, agent, machine, machine-exclusive
	 * adapter) is claimed here. Null when the task has no machine: nothing can start then, and the workflow blocks the task, so nothing is claimed.
	 */
	readonly machineId: string | null;
	/** The settling run of a dispute (D25) instead of a review: the same reviewer settles, so it is the only candidate; no checks are read. */
	readonly settle?: { readonly reviewerId: string };
}

export type RequestReviewResult =
	| { readonly kind: "reviewer"; readonly agentId: string; readonly provider: string; readonly existingReviewId: string | null }
	| { readonly kind: "none"; readonly reason: "no_other_provider" }
	/** Reviewers exist but none has a free place now (the filters that refused them): the task waits for a wake and asks again. */
	| { readonly kind: "wait"; readonly filters: readonly FilterName[] }
	| Exclude<CheckGate, { kind: "proceed" }>;

/** The claim key of a review round or of the settling run of a round: a retry of the same step finds its claim by it. */
export const reviewClaimKey = (taskId: string, round: number, settle: boolean): string => `${settle ? "settle" : "review"}:${taskId}:${round}`;

interface Candidates { readonly ids: readonly string[]; readonly existingReviewId: string | null }

/** The reviewers that may review this round, in the order they are preferred in; null when there is none (D20 independence is applied here, before the capacity). */
const candidatesOf = async (db: PostgresJsDatabase<any>, input: RequestReviewInput): Promise<Candidates | null> => {
	if (input.settle) return { ids: [input.settle.reviewerId], existingReviewId: null };
	const prior = (await db.select({ id: taskReviews.id, reviewerId: taskReviews.reviewerId }).from(taskReviews)
		.where(and(eq(taskReviews.taskId, input.taskId), eq(taskReviews.round, input.round))).limit(1))[0];
	if (prior) return { ids: [prior.reviewerId!], existingReviewId: prior.id };
	const implementers = await db.selectDistinct({ id: agents.id, provider: agents.provider, enabled: agents.enabled }).from(taskRuns)
		.innerJoin(agents, eq(agents.id, taskRuns.agentId))
		.where(and(eq(taskRuns.taskId, input.taskId), eq(taskRuns.role, "implementer")));
	const candidates = await db.select({ id: agents.id, provider: agents.provider, enabled: agents.enabled, capabilities: agents.capabilities }).from(agents).where(isNull(agents.deletedAt));
	const rolesOf = (capabilities: unknown): string[] => {
		const roles = (capabilities as { roles?: unknown } | null)?.roles;
		return Array.isArray(roles) ? roles.filter((role): role is string => typeof role === "string") : [];
	};
	const eligible = eligibleReviewers(candidates.map((a) => ({ id: a.id, provider: a.provider, enabled: a.enabled === true, roles: rolesOf(a.capabilities) })), implementers.map((a) => ({ ...a, enabled: a.enabled === true })));
	return eligible.length === 0 ? null : { ids: eligible.map((agent) => agent.id), existingReviewId: null };
};

type Placement = { readonly kind: "placed"; readonly agentId: string } | { readonly kind: "full"; readonly filters: readonly FilterName[] };

/**
 * One try to take the place of a reviewer, in one transaction under the routing lock (database.md "Capacity claims"): the first candidate that the
 * limits admit on the machine gets the task's claim, which replaces the place the task held (a review needs the reviewer's place, not the
 * implementer's; the implementer's run is over, so the load already counts nothing for it, and a task that has to wait holds nothing: database.md
 * "Occupancy"). A retry of the same step finds its claim by the key and returns it, so the claim is made once.
 */
const tryPlace = async (db: PostgresJsDatabase<any>, taskId: string, machineId: string, key: string, ids: readonly string[]): Promise<Placement> =>
	db.transaction(async (tx) => {
		const repo = createRepo(tx);
		const claims = capacityClaimRepo(tx);
		await claims.lock();
		const live = await claims.liveOf(taskId);
		if (live?.decisionKey === key) return { kind: "placed", agentId: live.agentId };
		const task = await repo.tasks.get(taskId);
		if (!task) throw ApplicationFailure.nonRetryable(`unknown task ${taskId}`, "UnknownTask");
		const worker = await repo.workers.get(machineId);
		if (!worker) throw ApplicationFailure.nonRetryable(`unknown machine ${machineId}`, "UnknownMachine");
		const policy = (await repo.policies.effective(task.projectId)) ?? null;
		const load = await claims.load(task.projectId, taskId);
		const refused = new Set<FilterName>();
		for (const id of ids) {
			const agent = await repo.agents.get(id);
			if (!agent) continue;
			const full = capacityFilter(agent, worker, policy, load);
			if (full !== null) { refused.add(full); continue; }
			// The wait row first, the claim after: the order the status trigger of the task takes them in (migration 0027), so the two cannot deadlock.
			await capacityWaitRepo(tx).clear(taskId);
			await claims.release(taskId, "replaced");
			await claims.insert({
				id: randomUUID(), decisionKey: key, taskId, projectId: task.projectId, agentId: agent.id, workerId: worker.id,
				exclusiveKey: isMachineExclusive(agent.adapterType) ? exclusiveKey(agent.adapterType!, worker.id) : null,
			});
			return { kind: "placed", agentId: agent.id };
		}
		return { kind: "full", filters: [...refused] };
	});

/**
 * Picks the reviewer and takes its place (temporal.md "Reviewer"). The reviewer is no routed start, but it occupies what a routed run does: the
 * agent's concurrency, the machine's, a machine-exclusive adapter's (one Codex job per machine). So it is admitted like a routing: of the eligible
 * reviewers, in the order of preference, the first that fits now gets the claim, in the same transaction that reads the load. When none fits the
 * answer is `wait` and the task parks in VERIFYING (RUNNING for a settler): the wait is a row (`capacity_waits`), written before the check is made
 * a second time, so the release that frees a place wakes the task even when it commits between the first check and the park. An adapter's own
 * refusal (`Busy`) remains for what no claim covers (a job the factory does not know of) and is retried by the machine activity's own policy.
 */
export const RequestReview = async (db: PostgresJsDatabase<any>, input: RequestReviewInput): Promise<RequestReviewResult> => {
	const gate = gateMandatoryChecks(input.checks, input.repairAttempted);
	if (gate.kind !== "proceed") return gate;
	const found = await candidatesOf(db, input);
	if (found === null) return { kind: "none", reason: "no_other_provider" };
	const providerOf = async (agentId: string): Promise<string> => (await db.select({ provider: agents.provider }).from(agents).where(eq(agents.id, agentId)).limit(1))[0]!.provider!;
	const answer = async (agentId: string): Promise<RequestReviewResult> => ({ kind: "reviewer", agentId, provider: await providerOf(agentId), existingReviewId: found.existingReviewId });
	if (input.machineId === null) return answer(found.ids[0]!);
	const key = reviewClaimKey(input.taskId, input.round, input.settle !== undefined);
	let placed = await tryPlace(db, input.taskId, input.machineId, key, found.ids);
	if (placed.kind === "full") {
		await capacityWaitRepo(db).mark(input.taskId, input.settle ? "settle" : "review");
		placed = await tryPlace(db, input.taskId, input.machineId, key, found.ids);
	}
	return placed.kind === "placed" ? answer(placed.agentId) : { kind: "wait", filters: placed.filters };
};
