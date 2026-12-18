// Run-level budgets of tokens and money (spec 17; temporal.md "Run budgets"; agent-adapters.md "Usage metrics per adapter").
// Pure rules shared by the control component (the check before a start), the machine worker (the check on every status read of a
// run) and the run record. The budget is the policy's `max_tokens` and `max_cost`; unset means no limit (no default exists).
//
// Three rules hold everywhere:
//  - A figure the provider did not give is unknown, never zero. A spend that is a lower bound (a run lacked a figure) still proves a
//    crossing when the known part alone reaches the limit; it never proves that the budget is not crossed.
//  - A cost is never invented: only an agent that declares a price (`capabilities.cost`) has a cost counted. A subscription agent has no
//    price, so no token or cost budget applies to it; its wall time (`run.maxSeconds` of the run) and the number of its runs
//    (`attempt.max`) are what bound it.
//  - A crossing is one fact: a limit that is reached (spent >= limit) is crossed, the same comparison as the child-task budget.

export interface BudgetLimits {
	/** null: no limit. */
	readonly tokens: number | null;
	readonly cost: number | null;
}

/** What the priced runs of a task tree have spent. `*Unknown`: some run reported no such figure, so the sum is a lower bound. */
export interface BudgetSpend {
	readonly tokens: number;
	readonly tokensUnknown: boolean;
	readonly cost: number;
	readonly costUnknown: boolean;
}

/**
 * What the live priced runs of a task tree may still spend: the sum of the allowances they were granted (control/run-budget.ts `readRunBudget`).
 * A granted allowance is a reservation from its routing decision until its run ends; then the run's actual spend replaces it.
 */
export interface BudgetReserved {
	readonly tokens: number;
	readonly cost: number;
}

/** The budget of one task as the check before a start reads it. */
export interface RunBudgetState {
	/** The policy version the limits come from (the notice of a crossing is one per task and policy). */
	readonly policyId: string | null;
	readonly limits: BudgetLimits;
	readonly spent: BudgetSpend;
	/** Absent in a decision stored before reservations existed: read as nothing reserved. */
	readonly reserved?: BudgetReserved;
}

export type BudgetKind = "tokens" | "cost";

/** The usage figures of a run as the machine contract carries them; a figure the provider left out is absent. */
export interface UsageFigures {
	readonly tokensIn?: number | undefined;
	readonly tokensOut?: number | undefined;
	readonly costEstimate?: number | undefined;
	readonly wallSeconds?: number | null | undefined;
}

export const noLimits: BudgetLimits = { tokens: null, cost: null };

export const hasLimit = (limits: BudgetLimits): boolean => limits.tokens !== null || limits.cost !== null;

/** The limits of a policy row (`max_cost` is a numeric string). */
export const limitsOfPolicy = (policy: { readonly maxTokens?: number | null; readonly maxCost?: string | number | null } | null | undefined): BudgetLimits => ({
	tokens: policy?.maxTokens ?? null,
	cost: policy?.maxCost == null ? null : Number(policy.maxCost),
});

/** An agent is priced when it declares a cost per run (`capabilities.cost`, the number routing reads); a subscription agent declares none. */
export const isPriced = (capabilities: unknown): boolean =>
	capabilities !== null && typeof capabilities === "object" && typeof (capabilities as { cost?: unknown }).cost === "number";

/** The limits the known spend has reached (a lower bound is enough to prove a crossing). */
export const crossedBy = (limits: BudgetLimits, spent: Pick<BudgetSpend, "tokens" | "cost">): BudgetKind[] => {
	const out: BudgetKind[] = [];
	if (limits.tokens !== null && spent.tokens >= limits.tokens) out.push("tokens");
	if (limits.cost !== null && spent.cost >= limits.cost) out.push("cost");
	return out;
};

/**
 * What a run may still spend: the limit less the spend and less what the live priced runs of the tree may still spend (their reservations),
 * never below zero; null where there is no limit. The budget bounds the whole tree, so the allowances granted together never exceed it.
 */
export const allowanceOf = (state: RunBudgetState): BudgetLimits => ({
	tokens: state.limits.tokens === null ? null : Math.max(0, state.limits.tokens - state.spent.tokens - (state.reserved?.tokens ?? 0)),
	cost: state.limits.cost === null ? null : Math.max(0, state.limits.cost - state.spent.cost - (state.reserved?.cost ?? 0)),
});

/**
 * The limits that are not spent yet but whose whole remainder live priced runs of the tree have reserved: a start waits for one of them to end
 * (its spend replaces its reservation), it is not the pause of an exhausted budget. A limit the spend has reached is `crossedBy`, not this.
 */
export const reservedOut = (state: RunBudgetState): BudgetKind[] => {
	const crossed = crossedBy(state.limits, state.spent);
	const allowance = allowanceOf(state);
	const out: BudgetKind[] = [];
	if (allowance.tokens !== null && allowance.tokens <= 0 && !crossed.includes("tokens")) out.push("tokens");
	if (allowance.cost !== null && allowance.cost <= 0 && !crossed.includes("cost")) out.push("cost");
	return out;
};

/**
 * The limits a run has reached with the usage it reported so far, against its allowance. A figure the run has not reported proves nothing:
 * tokens are known as far as `tokensIn` or `tokensOut` is present (the missing part only adds), the cost only when `costEstimate` is.
 */
export const runCrossed = (allowance: BudgetLimits, usage: UsageFigures): BudgetKind[] => {
	const out: BudgetKind[] = [];
	const tokensKnown = usage.tokensIn !== undefined || usage.tokensOut !== undefined;
	if (allowance.tokens !== null && tokensKnown && (usage.tokensIn ?? 0) + (usage.tokensOut ?? 0) >= allowance.tokens) out.push("tokens");
	if (allowance.cost !== null && usage.costEstimate !== undefined && usage.costEstimate >= allowance.cost) out.push("cost");
	return out;
};

/**
 * What a run record keeps of its usage (`task_runs.usage_metrics`): the tokens and the wall seconds the provider reported, and the cost
 * only for a priced agent. A figure that is absent stays absent, so the run reads as unmeasured for that figure, never as zero.
 */
export const usageMetricsOf = (usage: UsageFigures, priced: boolean): { tokens_in?: number; tokens_out?: number; cost_estimate?: number; wall_seconds?: number } => {
	const out: { tokens_in?: number; tokens_out?: number; cost_estimate?: number; wall_seconds?: number } = {};
	if (usage.tokensIn !== undefined) out.tokens_in = usage.tokensIn;
	if (usage.tokensOut !== undefined) out.tokens_out = usage.tokensOut;
	if (priced && usage.costEstimate !== undefined) out.cost_estimate = usage.costEstimate;
	if (usage.wallSeconds !== undefined && usage.wallSeconds !== null) out.wall_seconds = usage.wallSeconds;
	return out;
};
