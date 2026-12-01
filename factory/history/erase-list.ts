import type { Sql } from "postgres";
import { isEraseReason, ERASE_TABLES, type EraseReason, type EraseTable } from "./kinds.ts";

// history.md "Emergency erase": a backup taken before an erasure still holds the text. The erased ids are in the table
// history_erase_list, which every backup carries, and a restore applies the list after loading, so the text is blanked
// again. The list to apply is the newest one (the one of the most recent backup, or of the live database being replaced):
// a backup older than the erasure does not hold it. Both functions run as the schema owner (af_migrator or the superuser of a
// restore): af_history_blank is granted to no application role.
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
