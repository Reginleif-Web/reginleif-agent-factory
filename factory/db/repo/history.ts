import { and, asc, eq, gt, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { chronicleEntries, historyEvents } from "../schema/history.ts";

// The only code that touches history_events and chronicle_entries (tests/history-guard.test.ts fails when another file does).
// It is a plain repository: the secret scan, the size cap and the choice of who may write what are in factory/history/service.ts,
// which is the one caller of the two inserts.
type EventInsert = typeof historyEvents.$inferInsert;
type EntryInsert = typeof chronicleEntries.$inferInsert;
export type HistoryEventRow = typeof historyEvents.$inferSelect;
export type ChronicleEntryRow = typeof chronicleEntries.$inferSelect;
export type NewHistoryEvent = Pick<EventInsert, "id" | "initiatorKind" | "initiatorId" | "kind" | "rationale" | "relatedEventIds">;
export type NewChronicleEntry = Pick<EntryInsert, "id" | "authorKind" | "authorId" | "text" | "linkedEventIds">;

type After = { commitXid: string; seq: bigint };
const afterCondition = (table: { commitXid: SQL | any; seq: SQL | any }, after: After | undefined): SQL | undefined =>
	after ? or(gt(table.commitXid, sql`${after.commitXid}::xid8`), and(eq(table.commitXid, sql`${after.commitXid}::xid8`), gt(table.seq, after.seq))) : undefined;

export interface HistoryEventFilter { kind?: string; initiatorKind?: string; initiatorId?: string; relatedTo?: string; limit?: number; after?: After; below: string }
export interface ChronicleFilter { authorKind?: string; authorId?: string; linkedTo?: string; limit?: number; after?: After; below: string }
export type SpaceCounter = { rows: number; bytes: number; erased: number };

export const historyRepo = (db: PostgresJsDatabase<any>) => ({
	insertEvent: async (input: NewHistoryEvent): Promise<HistoryEventRow> => (await db.insert(historyEvents).values(input).returning())[0]!,
	insertEntry: async (input: NewChronicleEntry): Promise<ChronicleEntryRow> => (await db.insert(chronicleEntries).values(input).returning())[0]!,
	getEvent: async (id: string): Promise<HistoryEventRow | undefined> => (await db.select().from(historyEvents).where(eq(historyEvents.id, id)).limit(1))[0],
	getEntry: async (id: string): Promise<ChronicleEntryRow | undefined> => (await db.select().from(chronicleEntries).where(eq(chronicleEntries.id, id)).limit(1))[0],
	// xids are cluster-wide, so the horizon is read per call (the same rule as the audit stream).
	snapshotXmin: async (): Promise<string> => (await db.execute<{ xmin: string }>(sql`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin`))[0]!.xmin,
	listEvents: async ({ kind, initiatorKind, initiatorId, relatedTo, limit, after, below }: HistoryEventFilter): Promise<HistoryEventRow[]> => {
		const conditions: (SQL | undefined)[] = [sql`${historyEvents.commitXid} < ${below}::xid8`, afterCondition(historyEvents, after)];
		if (kind !== undefined) conditions.push(eq(historyEvents.kind, kind));
		if (initiatorKind !== undefined) conditions.push(eq(historyEvents.initiatorKind, initiatorKind));
		if (initiatorId !== undefined) conditions.push(eq(historyEvents.initiatorId, initiatorId));
		if (relatedTo !== undefined) conditions.push(sql`${relatedTo}::uuid = ANY(${historyEvents.relatedEventIds})`);
		const query = db.select().from(historyEvents).where(and(...conditions)).orderBy(asc(historyEvents.commitXid), asc(historyEvents.seq));
		return limit === undefined ? query : query.limit(limit);
	},
	listEntries: async ({ authorKind, authorId, linkedTo, limit, after, below }: ChronicleFilter): Promise<ChronicleEntryRow[]> => {
		const conditions: (SQL | undefined)[] = [sql`${chronicleEntries.commitXid} < ${below}::xid8`, afterCondition(chronicleEntries, after)];
		if (authorKind !== undefined) conditions.push(eq(chronicleEntries.authorKind, authorKind));
		if (authorId !== undefined) conditions.push(eq(chronicleEntries.authorId, authorId));
		if (linkedTo !== undefined) conditions.push(sql`${linkedTo}::uuid = ANY(${chronicleEntries.linkedEventIds})`);
		const query = db.select().from(chronicleEntries).where(and(...conditions)).orderBy(asc(chronicleEntries.commitXid), asc(chronicleEntries.seq));
		return limit === undefined ? query : query.limit(limit);
	},
	// history.md "Emergency erase": blanks the text, sets the tombstone, writes the erasure event and the erase-list row in the
	// calling transaction (af_history_erase of migration 0012). Granted to af_api only.
	erase: async (table: "history_events" | "chronicle_entries", id: string, reason: string, by: string): Promise<void> => {
		await db.execute(sql`SELECT af_history_erase(${table}, ${id}::uuid, ${reason}, ${by})`);
	},
	// The erase-list row of one erased row, in the shape the erasure file and the backup manifests carry (history/erase-list.ts,
	// ListedErasure; the time as PostgreSQL prints it, microseconds kept). af_api may read the list.
	eraseListEntry: async (table: "history_events" | "chronicle_entries", id: string): Promise<unknown> => {
		const [row] = await db.execute<{ entry: string }>(sql`SELECT jsonb_build_object('targetTable', target_table, 'targetId', target_id, 'reason', reason, 'erasedBy', erased_by, 'erasedAt', erased_at)::text AS entry FROM history_erase_list WHERE target_table = ${table} AND target_id = ${id}::uuid`);
		return row ? JSON.parse(row.entry) : undefined;
	},
	// history.md "Continuity and load": rows and bytes per space, shown to the owner so growth is seen before it is a problem.
	counters: async (): Promise<{ history: SpaceCounter; chronicle: SpaceCounter }> => {
		const [history] = await db.execute<{ rows: string; bytes: string; erased: string }>(sql`SELECT count(*) AS rows, coalesce(sum(octet_length(rationale)), 0) AS bytes, count(erased_at) AS erased FROM history_events`);
		const [chronicle] = await db.execute<{ rows: string; bytes: string; erased: string }>(sql`SELECT count(*) AS rows, coalesce(sum(octet_length(text)), 0) AS bytes, count(erased_at) AS erased FROM chronicle_entries`);
		const counter = (row: { rows: string; bytes: string; erased: string } | undefined): SpaceCounter => ({ rows: Number(row?.rows ?? 0), bytes: Number(row?.bytes ?? 0), erased: Number(row?.erased ?? 0) });
		return { history: counter(history), chronicle: counter(chronicle) };
	},
});

export type HistoryRepository = ReturnType<typeof historyRepo>;
