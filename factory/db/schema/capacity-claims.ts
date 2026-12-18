import { sql } from "drizzle-orm";
import { doublePrecision, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.ts";
import { workers } from "./workers.ts";

// The capacity a routed task holds (database.md "Capacity claims", temporal.md SelectAgent): one live row per task, written in the
// same transaction as the routing decision under the routing lock, released by the task leaving the states that hold an agent.
// `task_id` and `project_id` carry no foreign key on purpose: a task update locks the project row (af_task_guard) and the task row,
// and a key check from this table would take the same locks in the opposite order to the release trigger of migration 0022.
export const capacityClaims = pgTable("capacity_claims", {
	id: uuid("id").primaryKey(),
	/** The `select-agent:<task>:<attempt>` key of the decision that made the claim; a retry of that decision finds the claim by it. */
	decisionKey: text("decision_key").notNull(),
	taskId: uuid("task_id").notNull(),
	projectId: uuid("project_id"),
	agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "restrict" }),
	workerId: uuid("worker_id").notNull().references(() => workers.id, { onDelete: "restrict" }),
	/** `<adapter type>@<worker id>` when the agent's adapter allows one job per machine; null otherwise. */
	exclusiveKey: text("exclusive_key"),
	/**
	 * What the run this claim stands for may still spend under the task tree's token and cost budget (the allowance of its routing decision; null: no
	 * limit of that figure applies, or the agent has no price). Counted against the tree while the claim is live, so the allowances granted together
	 * never exceed the budget; the end of the run releases the claim and its actual spend (`task_runs.usage_metrics`) replaces it (temporal.md "Run budgets").
	 */
	reservedTokens: doublePrecision("reserved_tokens"),
	reservedCost: doublePrecision("reserved_cost"),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
	releasedAt: timestamp("released_at", { withTimezone: true }),
	releaseReason: text("release_reason"),
}, (t) => [
	uniqueIndex("capacity_claims_live_task").on(t.taskId).where(sql`${t.releasedAt} IS NULL`),
	uniqueIndex("capacity_claims_live_exclusive").on(t.exclusiveKey).where(sql`${t.releasedAt} IS NULL AND ${t.exclusiveKey} IS NOT NULL`),
	index("capacity_claims_live").on(t.projectId, t.agentId, t.workerId).where(sql`${t.releasedAt} IS NULL`),
]);
