import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.ts";
import { agentVersions } from "./agent-versions.ts";
import { tasks } from "./tasks.ts";
import { taskRuns } from "./runs.ts";

// One fact per source row (migration 0033, database.md "Personnel tables", personnel.md "Facts and score"): what a check, a review, the answer to a finding
// or the end of a run says about the agent configuration that did the work. Written only by the triggers of the source tables (the server, in the
// transaction of the source row), never by a route and never by an agent: no database role the API or the control component use may insert here.
// Immutable. It holds no score and no difficulty class: the score is computed from the facts in a later phase (personnel.md).
export const personnelFacts = pgTable("personnel_facts", {
	id: uuid("id").primaryKey(),
	agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "restrict" }),
	agentVersionId: uuid("agent_version_id").notNull().references(() => agentVersions.id, { onDelete: "restrict" }),
	taskId: uuid("task_id").notNull().references(() => tasks.id, { onDelete: "restrict" }),
	runId: uuid("run_id").references(() => taskRuns.id, { onDelete: "restrict" }),
	sourceType: text("source_type").notNull(),
	sourceId: uuid("source_id").notNull(),
	/** What happened: `check_passed`, `check_failed`, `review_pass`, `review_fail`, `review_inconclusive`, `settle_<verdict>`, `finding_<outcome>`, `run_<end status>`. */
	kind: text("kind").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
	unique("personnel_facts_source").on(t.sourceType, t.sourceId),
	check("personnel_facts_source_type", sql`${t.sourceType} IN ('run_check','task_review','review_finding_outcome','task_run')`),
	index("personnel_facts_version").on(t.agentVersionId, t.createdAt),
	index("personnel_facts_agent").on(t.agentId, t.createdAt),
]);
