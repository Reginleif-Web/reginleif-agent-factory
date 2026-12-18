import { sql } from "drizzle-orm";
import { check, integer, jsonb, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.ts";

// One row per configuration an agent has had (migration 0033, database.md "Personnel tables", personnel.md "Who is an agent"). The configuration is what makes
// two runs of one agent comparable: the provider, the adapter, the model, the instructions and the tools. A trigger on `agents` makes the row in the transaction
// of the change, so no caller can change a configuration and forget its version; a configuration the agent already had again is its old version, not a new one.
// The row is immutable. The agents have no route to it.
export const agentVersions = pgTable("agent_versions", {
	id: uuid("id").primaryKey(),
	agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "restrict" }),
	/** 1, 2, 3 ... per agent, in the order the configurations first appeared. */
	version: integer("version").notNull(),
	/** sha256 (hex) of the canonical text of `{provider, adapterType, model, instructionsHash, tools}`: equal configurations have equal hashes. */
	configHash: text("config_hash").notNull(),
	provider: text("provider"),
	adapterType: text("adapter_type"),
	/** `agents.configuration.model`. */
	model: text("model"),
	/** sha256 (hex) of `agents.configuration.instructions`; the text itself is not copied. */
	instructionsHash: text("instructions_hash"),
	/** `agents.capabilities.tools`, sorted; no secrets. */
	tools: jsonb("tools").notNull().default(sql`'[]'::jsonb`),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
	unique("agent_versions_agent_version").on(t.agentId, t.version),
	unique("agent_versions_agent_config").on(t.agentId, t.configHash),
	check("agent_versions_version", sql`${t.version} >= 1`),
]);
