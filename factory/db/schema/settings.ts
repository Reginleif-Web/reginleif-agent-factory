import { sql } from "drizzle-orm";
import { bigint, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const settings = pgTable("settings", {
	key: text("key").primaryKey(), value: jsonb("value"), updatedBy: uuid("updated_by"),
	// Where the value comes from, in words: `measure:<report id>` for a measured or derived one, `owner:<date>` for an owner's choice
	// (database.md, settings table). `updated_by` is a person's id (uuid) and cannot hold it.
	source: text("source"),
	updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(), rowVersion: bigint("row_version", { mode: "bigint" }).notNull().default(sql`1`),
});
