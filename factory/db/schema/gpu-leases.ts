import { sql } from "drizzle-orm";
import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { workers } from "./workers.ts";

// The queue for the graphics card of a machine (migration 0032, database.md "The graphics card"): one live row per task that asked for it. The factory does
// not look at what the owner runs on the card; it only never starts two of its own tasks on it at once, and serves them in the order priority (higher first),
// then the time of the request, without pushing a running one off. A row is a request until `granted_at` is set (the routing decision that gives the task the
// card), and holds the card until `released_at`. `task_id` carries no foreign key on purpose, like `capacity_claims`: the release trigger of the task row would
// meet a key check from here in the opposite lock order.
export const gpuLeases = pgTable("gpu_leases", {
	id: uuid("id").primaryKey(),
	taskId: uuid("task_id").notNull(),
	workerId: uuid("worker_id").notNull().references(() => workers.id, { onDelete: "restrict" }),
	/** The task's priority when it asked (null counts as 0): a change of the task's priority later does not reorder a request already made. */
	priority: integer("priority").notNull().default(0),
	requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
	grantedAt: timestamp("granted_at", { withTimezone: true }),
	releasedAt: timestamp("released_at", { withTimezone: true }),
	releaseReason: text("release_reason"),
}, (t) => [
	uniqueIndex("gpu_leases_open_task").on(t.taskId).where(sql`${t.releasedAt} IS NULL`),
	uniqueIndex("gpu_leases_held_machine").on(t.workerId).where(sql`${t.grantedAt} IS NOT NULL AND ${t.releasedAt} IS NULL`),
	index("gpu_leases_queue").on(t.workerId, sql`${t.priority} DESC`, t.requestedAt, t.id).where(sql`${t.grantedAt} IS NULL AND ${t.releasedAt} IS NULL`),
]);
