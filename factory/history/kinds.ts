// The kinds of the factory's historical memory. docs/agent-factory/history.md "What is recorded" (the table, and "a list in
// code" in the line that follows it): a row of an own kind keeps its own text, a row of a source kind only points at a row that
// lives elsewhere. The same lists are mirrored by the check constraints of migration 0012; tests/m0012-history.test.ts fails
// when the two drift apart.

// Kinds that point at a source row and never carry text of their own (H2). The database writes them in the same transaction as
// the source row (H5).
export const SOURCE_KINDS = [
	"registry_decision",
	"registry_supersession",
	"regulation_change",
	"audit_event_of_note",
	"task_event_of_note",
	"right_grant",
	"right_revocation",
	"right_suspension",
] as const;

// Kinds whose rationale is written by the one who records them: the history is their only home.
export const OWN_KINDS = [
	"own_initiative",
	"disagreement",
	"human_intervention",
	"model_replacement",
	"significant_error",
	"activity_without_task",
	"role_change",
	"org_structure_change",
] as const;

// Kinds the history writes about itself: a consequence and a correction are new rows linked to an earlier one (history.md
// "Consequences" and "Corrections"), an erasure is itself an event, a selection_rule records which events are selected (H5).
export const LINKED_KINDS = ["consequence", "correction"] as const;
export const SELF_KINDS = ["erase", "selection_rule"] as const;

export const HISTORY_KINDS = [...SOURCE_KINDS, ...OWN_KINDS, ...LINKED_KINDS, ...SELF_KINDS] as const;
export type HistoryKind = (typeof HISTORY_KINDS)[number];
export type OwnKind = (typeof OWN_KINDS)[number];
export type LinkedKind = (typeof LINKED_KINDS)[number];

// Kinds that a caller may write through the repository: every kind that is not written by a database trigger and not the
// erase, which only the erasure function writes.
export const WRITABLE_KINDS = [...OWN_KINDS, ...LINKED_KINDS, "selection_rule"] as const;
export type WritableKind = (typeof WRITABLE_KINDS)[number];

// The tables a source reference may point at, one per source kind family.
export const SOURCE_TYPES = ["registry_records", "regulation_versions", "audit_log", "task_events", "right_grants", "rights_suspensions"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const INITIATOR_KINDS = ["agent", "role", "human", "system"] as const;
export type InitiatorKind = (typeof INITIATOR_KINDS)[number];

// history.md "Emergency erase": the only two reasons.
export const ERASE_REASONS = ["secret", "personal_data"] as const;
export type EraseReason = (typeof ERASE_REASONS)[number];

export const ERASE_TABLES = ["history_events", "chronicle_entries"] as const;
export type EraseTable = (typeof ERASE_TABLES)[number];

export const isWritableKind = (value: unknown): value is WritableKind => typeof value === "string" && (WRITABLE_KINDS as readonly string[]).includes(value);
export const isEraseReason = (value: unknown): value is EraseReason => typeof value === "string" && (ERASE_REASONS as readonly string[]).includes(value);
