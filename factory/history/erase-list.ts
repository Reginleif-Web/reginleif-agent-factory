import type { Sql } from "postgres";
import { isEraseReason, ERASE_TABLES, type EraseReason, type EraseTable } from "./kinds.ts";

// history.md "Emergency erase": a backup taken before an erasure still holds the text. The erased ids are in the table
// history_erase_list, which every backup carries, and a restore applies the list after loading, so the text is blanked
// again. The list to apply is the newest one, not the one inside an old backup (history.md "Restore"): the restore command
// (deploy/backup/restore-check.ts, completeRestore) unites the list inside the dump, the list every finished backup of the
// same directory carries in its manifest, and the list of the live database being replaced; the list only ever grows (the
// erasure function appends, nothing deletes), so the union is the newest list. Both functions run as the schema owner
// (af_migrator or the superuser of a restore): af_history_blank is granted to no application role.
export type EraseEntry = { targetTable: EraseTable; targetId: string; reason: EraseReason; erasedBy: string; erasedAt: Date };

export const readEraseList = async (sql: Sql): Promise<EraseEntry[]> => {
	const rows = await sql<{ target_table: string; target_id: string; reason: string; erased_by: string; erased_at: Date }[]>`SELECT target_table, target_id, reason, erased_by, erased_at FROM history_erase_list ORDER BY erased_at, id`;
	return rows.map((row) => {
		if (!(ERASE_TABLES as readonly string[]).includes(row.target_table) || !isEraseReason(row.reason)) throw new Error("history_erase_list holds a row the code does not know");
		return { targetTable: row.target_table as EraseTable, targetId: row.target_id, reason: row.reason, erasedBy: row.erased_by, erasedAt: row.erased_at };
	});
};

// Idempotent: a row already blanked is left alone, an id the loaded backup never held is kept in the list and nothing else happens.
export const applyEraseList = async (sql: Sql, entries: readonly EraseEntry[]): Promise<void> => {
	for (const entry of entries) await sql`SELECT af_history_blank(${entry.targetTable}, ${entry.targetId}::uuid, ${entry.reason}, ${entry.erasedBy}, ${entry.erasedAt}::timestamptz)`;
};

// The list as it travels outside a database (a backup manifest, the answer of another server's psql). The time stays the text
// PostgreSQL printed, so no precision is lost on the way.
export type ListedErasure = { targetTable: EraseTable; targetId: string; reason: EraseReason; erasedBy: string; erasedAt: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Throws on anything that is not a well-formed list: a list that cannot be read must stop a restore, never read as "empty".
export const parseListedErasures = (value: unknown): ListedErasure[] => {
	if (!Array.isArray(value)) throw new Error("the erasure list is not an array");
	return value.map((item, index) => {
		const entry = item as Record<string, unknown> | null;
		const bad = (what: string): never => {
			throw new Error(`erasure list entry ${index} has ${what}`);
		};
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return bad("no object shape");
		if (typeof entry.targetTable !== "string" || !(ERASE_TABLES as readonly string[]).includes(entry.targetTable)) return bad("an unknown table");
		if (typeof entry.targetId !== "string" || !UUID.test(entry.targetId)) return bad("an id that is not a uuid");
		if (!isEraseReason(entry.reason)) return bad("an unknown reason");
		if (typeof entry.erasedBy !== "string" || entry.erasedBy === "") return bad("no erasing person");
		if (typeof entry.erasedAt !== "string" || Number.isNaN(Date.parse(entry.erasedAt))) return bad("a time that is not a date");
		return { targetTable: entry.targetTable as EraseTable, targetId: entry.targetId.toLowerCase(), reason: entry.reason, erasedBy: entry.erasedBy, erasedAt: entry.erasedAt };
	});
};

// The union of lists, one entry per erased row (the earliest one wins); the order is the order of the time of the erasure.
export const mergeErasures = (...lists: readonly (readonly ListedErasure[])[]): ListedErasure[] => {
	const byRow = new Map<string, ListedErasure>();
	for (const entry of lists.flat()) {
		const key = `${entry.targetTable}|${entry.targetId}`;
		const known = byRow.get(key);
		if (!known || Date.parse(entry.erasedAt) < Date.parse(known.erasedAt)) byRow.set(key, entry);
	}
	return [...byRow.values()].sort((a, b) => Date.parse(a.erasedAt) - Date.parse(b.erasedAt) || a.targetId.localeCompare(b.targetId));
};

// SQL for psql -At (one answer line each). A server older than migration 0012 has no list: ask first, then read.
export const ERASE_LIST_PRESENT_SQL = "SELECT to_regclass('public.history_erase_list') IS NOT NULL;";
export const ERASE_LIST_JSON_SQL =
	"SELECT coalesce(jsonb_agg(jsonb_build_object('targetTable', target_table, 'targetId', target_id, 'reason', reason, 'erasedBy', erased_by, 'erasedAt', erased_at) ORDER BY erased_at, id), '[]'::jsonb)::text FROM history_erase_list;";
export const HISTORY_PRESENT_SQL = "SELECT to_regclass('public.history_events') IS NOT NULL;";

// A list as a SQL string literal. The values were validated by parseListedErasures; the quotes are doubled for the erasing person's name.
const literal = (entries: readonly ListedErasure[]): string => `'${JSON.stringify(entries).replaceAll("'", "''")}'::jsonb`;
const RECORDS = "x(\"targetTable\" text, \"targetId\" text, reason text, \"erasedBy\" text, \"erasedAt\" text)";

export const blankErasuresSql = (entries: readonly ListedErasure[]): string =>
	`SELECT af_history_blank(x."targetTable", x."targetId"::uuid, x.reason, x."erasedBy", x."erasedAt"::timestamptz) FROM jsonb_to_recordset(${literal(entries)}) AS ${RECORDS};`;

// How many listed rows are still readable or without their tombstone: must be 0 after the list is applied.
export const unblankedErasuresSql = (entries: readonly ListedErasure[]): string =>
	`SELECT count(*) FROM jsonb_to_recordset(${literal(entries)}) AS ${RECORDS} WHERE ` +
	"(x.\"targetTable\" = 'history_events' AND EXISTS (SELECT 1 FROM history_events h WHERE h.id = x.\"targetId\"::uuid AND (h.rationale IS NOT NULL OR h.erased_at IS NULL))) OR " +
	"(x.\"targetTable\" = 'chronicle_entries' AND EXISTS (SELECT 1 FROM chronicle_entries c WHERE c.id = x.\"targetId\"::uuid AND (c.text IS NOT NULL OR c.erased_at IS NULL)));";
