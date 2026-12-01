import { sql } from "drizzle-orm";
import { check, integer, jsonb, pgTable, text, timestamp, unique, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { tasks } from "./tasks.ts";
import { taskRuns } from "./runs.ts";

// The ledger of the answers to a block and to an agent's question (database.md "Block answers"; governance.md "Blocks and
// questions"). Immutable, one row per step: the chief engineer's answer (or the code's replacement of it) with its basis, then
// the owner's override that supersedes it. A row is never edited; an override is a new row that names the one it supersedes.
export const blockAnswers = pgTable("block_answers", {
	id: uuid("id").primaryKey(),
	taskId: uuid("task_id").notNull().references(() => tasks.id, { onDelete: "restrict" }),
	// 1, 2, 3 ... per task, contiguous (a trigger sets the next number's rule).
	step: integer("step").notNull(),
	blockKind: text("block_kind").notNull(),
	stepKind: text("step_kind").notNull(),
	// A choice of the kind (`retry`, `call_owner`, ...) and/or the answer text of a `scope` or `agent_question` block.
	choice: text("choice"),
	answer: text("answer"),
	reason: text("reason").notNull(),
	// What the answer stands on: the regulation clauses it cites that exist, the code rule that decided, the block's reason and revision.
	basis: jsonb("basis").notNull(),
	answeredBy: jsonb("answered_by").notNull(),
	runId: uuid("run_id").references(() => taskRuns.id, { onDelete: "restrict" }),
	supersedesId: uuid("supersedes_id").unique().references((): AnyPgColumn => blockAnswers.id, { onDelete: "restrict" }),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
	unique("block_answers_task_step").on(t.taskId, t.step),
	check("block_answers_step_kind", sql`${t.stepKind} IN ('chief_engineer','code','owner')`),
	check("block_answers_block_kind", sql`${t.blockKind} IN ('scope','dependency','execution','usage_limit','agent_question','check_environment','rework_limit','safe_stop','physical_unknown','maintenance','quarantine')`),
	check("block_answers_content", sql`${t.choice} IS NOT NULL OR ${t.answer} IS NOT NULL`),
	check("block_answers_override", sql`(${t.stepKind} = 'owner') = (${t.supersedesId} IS NOT NULL)`),
	check("block_answers_run", sql`${t.stepKind} = 'owner' OR ${t.runId} IS NOT NULL`),
]);
