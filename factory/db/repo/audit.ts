import { and, asc, eq, gt, gte, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { refuseSecrets } from "../../lib/secret-scan.ts";
import { auditLog } from "../schema/audit-log.ts";

export const AUDIT_FREE_TEXT = ["details"] as const;

type AuditInsert = typeof auditLog.$inferInsert;
type AuditRow = typeof auditLog.$inferSelect;
type AuditColumns = Omit<AuditInsert, "seq" | "commitXid" | "createdAt">;
// The authenticated principal behind a request. The repo maps it to exactly one actor column, so a caller cannot put a
// device session id into token_id (database.md: device_session_id is set on every row a device session caused).
export type AuditPrincipal = { kind: "token" | "device_session"; id: string };
export type AuditInput = Omit<AuditColumns, "tokenId" | "deviceSessionId"> & { principal?: AuditPrincipal | null };
export const principalOf = (identity: { id: string; role: string | null } | null | undefined): AuditPrincipal | null =>
	identity ? { kind: identity.role === "device" ? "device_session" : "token", id: identity.id } : null;
// below: an xid8 as text; only rows whose commit_xid is smaller are listed. Production callers take it from snapshotXmin().
export interface AuditFilter { actorId?: string; action?: string; targetId?: string; limit?: number; after?: { commitXid: string; seq: bigint }; below: string }

export const auditRepo = (db: PostgresJsDatabase<any>) => ({
	// history.md rule (b): the audit takes the same secret scan as the history. `details` is the only free text of a row (the other
	// columns are ids, enumerations and a hash); a secret in it refuses the write whole.
	append: async ({ principal, ...input }: AuditInput): Promise<AuditRow> => {
		refuseSecrets(input, AUDIT_FREE_TEXT);
		return (await db.insert(auditLog).values({
			...input, tokenId: principal?.kind === "token" ? principal.id : null, deviceSessionId: principal?.kind === "device_session" ? principal.id : null,
		}).returning())[0]!;
	},
	// Whether a `denied` row of this request exists that was written at or after `since` (the request's start): a handler that audits its
	// own refusal (with its own action name) is not audited a second time by the server. The time bound keeps a client-chosen
	// X-Request-Id from borrowing an older request's row.
	deniedSince: async (requestId: string, since: Date): Promise<boolean> =>
		(await db.select({ id: auditLog.id }).from(auditLog).where(and(eq(auditLog.requestId, requestId), eq(auditLog.outcome, "denied"), gte(auditLog.createdAt, since))).limit(1)).length > 0,
	// xids are cluster-wide: an open transaction in another database holds this value down, so it is read per call, not fixed.
	snapshotXmin: async (): Promise<string> => (await db.execute<{ xmin: string }>(sql`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin`))[0]!.xmin,
	list: async ({ actorId, action, targetId, limit, after, below }: AuditFilter): Promise<AuditRow[]> => {
		const conditions: SQL[] = [];
		if (actorId !== undefined) conditions.push(eq(auditLog.actorId, actorId));
		if (action !== undefined) conditions.push(eq(auditLog.action, action));
		if (targetId !== undefined) conditions.push(eq(auditLog.targetId, targetId));
		conditions.push(sql`${auditLog.commitXid} < ${below}::xid8`);
		if (after) conditions.push(or(gt(auditLog.commitXid, sql`${after.commitXid}::xid8`), and(eq(auditLog.commitXid, sql`${after.commitXid}::xid8`), gt(auditLog.seq, after.seq)))!);
		const query = db.select().from(auditLog).where(and(...conditions)).orderBy(asc(auditLog.commitXid), asc(auditLog.seq));
		return limit === undefined ? query : query.limit(limit);
	},
});

export type AuditRepository = ReturnType<typeof auditRepo>;
