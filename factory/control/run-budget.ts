// The budget of a task as the check before a start reads it (temporal.md "Run budgets"): the limits of the effective policy and what the
// priced runs of the root's tree have spent. The rules (what crosses, what is unknown) are contracts/run-budget.ts; this is the read.
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { hasLimit, limitsOfPolicy, type BudgetSpend, type RunBudgetState } from "../contracts/run-budget.ts";

/**
 * The spend of the root task's tree (the task, its ancestors up to the root and all their descendants: a child's spend counts against the
 * root, D19) over the runs of priced agents (`agents.capabilities.cost` is a number); a subscription agent's runs have no cost and are
 * bound by wall time and the number of runs instead. `usage_metrics` keys are read as numbers or as absent: a run with no `tokens_in` or no
 * `tokens_out` makes the tokens unknown, a run with no `cost_estimate` makes the cost unknown, and what the run did report is still added,
 * so the sum is a lower bound. A run that is still alive has no figures yet and reads as unknown for the same reason.
 */
export const treeSpend = async (db: PostgresJsDatabase<any>, taskId: string): Promise<BudgetSpend> => {
	const rows = await db.execute(sql`
		with recursive up as (
			select id, parent_task_id from tasks where id = ${taskId}
			union all select t.id, t.parent_task_id from tasks t join up on t.id = up.parent_task_id
		), tree as (
			select id from up where parent_task_id is null
			union all select t.id from tasks t join tree on t.parent_task_id = tree.id
		), figures as (
			select
				case when jsonb_typeof(r.usage_metrics -> 'tokens_in') = 'number' then (r.usage_metrics ->> 'tokens_in')::numeric end as tokens_in,
				case when jsonb_typeof(r.usage_metrics -> 'tokens_out') = 'number' then (r.usage_metrics ->> 'tokens_out')::numeric end as tokens_out,
				case when jsonb_typeof(r.usage_metrics -> 'cost_estimate') = 'number' then (r.usage_metrics ->> 'cost_estimate')::numeric end as cost
			from task_runs r
			join tree on r.task_id = tree.id
			join agents a on a.id = r.agent_id
			where jsonb_typeof(a.capabilities -> 'cost') = 'number'
		)
		select
			coalesce(sum(coalesce(tokens_in, 0) + coalesce(tokens_out, 0)), 0)::float8 as tokens,
			(count(*) filter (where tokens_in is null or tokens_out is null)) > 0 as tokens_unknown,
			coalesce(sum(cost), 0)::float8 as cost,
			(count(*) filter (where cost is null)) > 0 as cost_unknown
		from figures`);
	const row = (rows as unknown as { tokens: number; tokens_unknown: boolean; cost: number; cost_unknown: boolean }[])[0]!;
	return { tokens: Number(row.tokens), tokensUnknown: row.tokens_unknown, cost: Number(row.cost), costUnknown: row.cost_unknown };
};

/**
 * The budget of a task under its effective policy, or null when the policy sets no limit (then nothing is read: a task with no budget is
 * unaffected and costs no query).
 */
export const readRunBudget = async (
	db: PostgresJsDatabase<any>, taskId: string, policy: { readonly id?: string | null; readonly maxTokens?: number | null; readonly maxCost?: string | number | null } | null | undefined,
): Promise<RunBudgetState | null> => {
	const limits = limitsOfPolicy(policy);
	if (!hasLimit(limits)) return null;
	return { policyId: policy?.id ?? null, limits, spent: await treeSpend(db, taskId) };
};
