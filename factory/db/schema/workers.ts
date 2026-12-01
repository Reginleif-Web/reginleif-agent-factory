import { sql } from "drizzle-orm";
import { bigint, check, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { owners } from "./owners.ts";

export const workers = pgTable("workers", {
	id: uuid("id").primaryKey(), machineId: text("machine_id").unique(), name: text("name"), platform: text("platform"),
	capabilities: jsonb("capabilities"), version: text("version"), contractVersion: integer("contract_version"),
	lastSeenAt: timestamp("last_seen_at", { withTimezone: true }), status: text("status"), concurrencyLimit: integer("concurrency_limit"),
	// The id of the machine's mTLS certificate (the `<id>` of `spiffe://agent-factory/worker/<id>`, deployment.md "Certificates"), recorded at
	// registration; unique, so one certificate is one machine. The join code (owner's decision of 1 Dec, api.md "Joining a machine"): only
	// its sha-256 (the code is shown once), when it stops working, when it was used, and the owner who made it (the token it issues is
	// created by that owner). A code works once and only before its expiry.
	certificateId: text("certificate_id").unique(), joinCodeHash: text("join_code_hash").unique(),
	joinCodeExpiresAt: timestamp("join_code_expires_at", { withTimezone: true }), joinCodeUsedAt: timestamp("join_code_used_at", { withTimezone: true }),
	joinCreatedBy: uuid("join_created_by").references(() => owners.id, { onDelete: "restrict" }),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
	rowVersion: bigint("row_version", { mode: "bigint" }).notNull().default(sql`1`),
}, (t) => [check("workers_status", sql`${t.status} IN ('online','offline','outdated','disabled')`)]);
