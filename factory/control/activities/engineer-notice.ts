import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { AdapterErrorCode } from "../../adapters/api.ts";
import { notifications } from "../../db/schema/decisions.ts";
import { NotifyUser } from "./notify-user.ts";

// The chief engineer's adapter that cannot run is the owner's to fix, so unlike an engineer that is away (a limit, an outage, suspended:
// G13, nobody is told) it is told, once: a start the adapter refuses for a reason that repeating will not change (the environment checks
// failed: no `claude`, no allowed account, a full disk, a skewed clock; a model or a path it does not accept) raises one open
// `infrastructure_unavailable` notice, and the first start that works resolves it. One notice for the whole outage: while it is open
// the later refusals add nothing, so a loop that asks every few seconds does not write a row each time.

/** One notice for the engineer's adapter, however many blocks and requests wait for it. */
export const ENGINEER_ADAPTER_NOTICE_KEY = "infrastructure_unavailable:chief-engineer-adapter";

/** The refusals of `adapter.start` that repeating cannot fix. `Unclear` is a read that failed and is asked again, so it is not one. */
const CANNOT_RUN: ReadonlySet<AdapterErrorCode> = new Set<AdapterErrorCode>(["EnvironmentFailed", "PermissionDenied", "BadInput"]);

export const adapterCannotRun = (code: AdapterErrorCode): boolean => CANNOT_RUN.has(code);

const openNotice = (db: PostgresJsDatabase<any>) => db.select({ id: notifications.id }).from(notifications)
	.where(and(eq(notifications.dedupKey, ENGINEER_ADAPTER_NOTICE_KEY), eq(notifications.state, "open"))).limit(1);

export const raiseEngineerAdapterNotice = async (db: PostgresJsDatabase<any>, now: Date): Promise<void> => {
	if ((await openNotice(db)).length > 0) return;
	await NotifyUser(db, { id: randomUUID(), eventType: "infrastructure_unavailable", dedupKey: ENGINEER_ADAPTER_NOTICE_KEY, taskId: null, now });
};

export const resolveEngineerAdapterNotice = async (db: PostgresJsDatabase<any>, now: Date): Promise<void> => {
	if ((await openNotice(db)).length === 0) return;
	await db.update(notifications).set({ state: "resolved", resolvedAt: now, updatedAt: now, rowVersion: sql`${notifications.rowVersion} + 1` })
		.where(and(eq(notifications.dedupKey, ENGINEER_ADAPTER_NOTICE_KEY), eq(notifications.state, "open")));
};
