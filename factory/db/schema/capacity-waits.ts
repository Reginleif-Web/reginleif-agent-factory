import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

// A task that waits for a place of a reviewer or of the settler of a dispute (database.md "Capacity claims", temporal.md "Wake-ups"): the
// task is in VERIFYING or RUNNING, which no wake trigger reads as a wait, so the wait is a row. Written by RequestReview (control/activities/
// request-review.ts) when no eligible reviewer fits the limits, in a transaction of its own that commits before the check is made again, so a
// release that commits after it finds the row and wakes the task; deleted by the claim that ends the wait, and by the trigger of migration 0026
// when the task leaves its status. `task_id` carries no foreign key, for the reason `capacity_claims.task_id` has none.
export const capacityWaits = pgTable("capacity_waits", {
	taskId: uuid("task_id").primaryKey(),
	/** `review` (the reviewer of VERIFYING) or `settle` (the settling run of a dispute, in RUNNING). */
	role: text("role").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
