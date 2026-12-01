import { sql } from "drizzle-orm";
import { bigint, check, customType, index, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

// docs/agent-factory/history.md. The kind lists are mirrored by factory/history/kinds.ts and checked against it by tests/m0012-history.test.ts.
const xid8 = customType<{ data: string }>({ dataType: () => "xid8" });
const time = (name: string) => timestamp(name, { withTimezone: true });

export const historyEvents = pgTable("history_events", {
	id: uuid("id").primaryKey(),
	seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity().notNull().unique(),
	commitXid: xid8("commit_xid").notNull().default(sql`pg_current_xact_id()`),
	occurredAt: time("occurred_at").notNull().defaultNow(),
	initiatorKind: text("initiator_kind").notNull(),
	initiatorId: text("initiator_id").notNull(),
	kind: text("kind").notNull(),
	rationale: text("rationale"),
	relatedEventIds: uuid("related_event_ids").array().notNull().default(sql`'{}'::uuid[]`),
	sourceType: text("source_type"),
	sourceId: uuid("source_id"),
	erasedAt: time("erased_at"),
	erasedBy: text("erased_by"),
	eraseReason: text("erase_reason"),
}, (t) => [
	index("history_events_cursor").on(t.commitXid, t.seq),
	index("history_events_source").on(t.sourceType, t.sourceId),
	check("history_events_initiator_kind", sql`${t.initiatorKind} IN ('agent','role','human','system')`),
	check("history_events_kind", sql`${t.kind} IN ('registry_decision','registry_supersession','regulation_change','audit_event_of_note','task_event_of_note','right_grant','right_revocation','right_suspension','own_initiative','disagreement','human_intervention','model_replacement','significant_error','activity_without_task','role_change','org_structure_change','consequence','correction','erase','selection_rule')`),
	check("history_events_source_type", sql`${t.sourceType} IN ('registry_records','regulation_versions','audit_log','task_events','right_grants','rights_suspensions')`),
	check("history_events_source_shape", sql`(${t.kind} IN ('registry_decision','registry_supersession','regulation_change','audit_event_of_note','task_event_of_note','right_grant','right_revocation','right_suspension')) = (${t.sourceType} IS NOT NULL) AND (${t.sourceType} IS NULL) = (${t.sourceId} IS NULL)`),
	check("history_events_source_not_copied", sql`${t.sourceType} IS NULL OR ${t.rationale} IS NULL`),
	check("history_events_own_rationale", sql`${t.sourceType} IS NOT NULL OR ${t.erasedAt} IS NOT NULL OR ${t.rationale} IS NOT NULL`),
	check("history_events_linked", sql`${t.kind} NOT IN ('consequence','correction') OR cardinality(${t.relatedEventIds}) >= 1`),
	check("history_events_tombstone", sql`((${t.erasedAt} IS NULL) = (${t.erasedBy} IS NULL)) AND ((${t.erasedAt} IS NULL) = (${t.eraseReason} IS NULL)) AND (${t.eraseReason} IS NULL OR ${t.eraseReason} IN ('secret','personal_data')) AND (${t.erasedAt} IS NULL OR ${t.rationale} IS NULL)`),
]);

export const chronicleEntries = pgTable("chronicle_entries", {
	id: uuid("id").primaryKey(),
	seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity().notNull().unique(),
	commitXid: xid8("commit_xid").notNull().default(sql`pg_current_xact_id()`),
	authorKind: text("author_kind").notNull(),
	authorId: text("author_id").notNull(),
	createdAt: time("created_at").notNull().defaultNow(),
	text: text("text"),
	linkedEventIds: uuid("linked_event_ids").array().notNull().default(sql`'{}'::uuid[]`),
	erasedAt: time("erased_at"),
	erasedBy: text("erased_by"),
	eraseReason: text("erase_reason"),
}, (t) => [
	index("chronicle_entries_cursor").on(t.commitXid, t.seq),
	check("chronicle_entries_author_kind", sql`${t.authorKind} IN ('agent','role','human','system')`),
	check("chronicle_entries_text", sql`${t.erasedAt} IS NOT NULL OR ${t.text} IS NOT NULL`),
	check("chronicle_entries_tombstone", sql`((${t.erasedAt} IS NULL) = (${t.erasedBy} IS NULL)) AND ((${t.erasedAt} IS NULL) = (${t.eraseReason} IS NULL)) AND (${t.eraseReason} IS NULL OR ${t.eraseReason} IN ('secret','personal_data')) AND (${t.erasedAt} IS NULL OR ${t.text} IS NULL)`),
]);

export const historyEraseList = pgTable("history_erase_list", {
	id: uuid("id").primaryKey(),
	targetTable: text("target_table").notNull(),
	targetId: uuid("target_id").notNull(),
	reason: text("reason").notNull(),
	erasedBy: text("erased_by").notNull(),
	erasedAt: time("erased_at").notNull().defaultNow(),
}, (t) => [
	unique("history_erase_list_target").on(t.targetTable, t.targetId),
	check("history_erase_list_table", sql`${t.targetTable} IN ('history_events','chronicle_entries')`),
	check("history_erase_list_reason", sql`${t.reason} IN ('secret','personal_data')`),
]);
