// Capacity claims (database.md "Capacity claims"): what SelectAgent writes in the transaction of its decision, and the load it reads from them.
// A limit is enforced by an atomic claim: the routing lock serializes every routing, the load is read after the lock is taken, and the claim is
// written before the lock is released (the end of the transaction), so no two routings see the same free place.
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { isMachineExclusive } from "../../adapters/machine-exclusive.ts";
import type { RoutingLoad } from "../../control/routing.ts";
import { capacityClaims } from "../schema/capacity-claims.ts";
import { capacityWaits } from "../schema/capacity-waits.ts";

/** Task statuses in which a task holds capacity (the trigger of migration 0022 releases the claim when a task leaves them). */
export const HOLDING_STATUSES = ["PLANNING", "ASSIGNED", "RUNNING", "VERIFYING"] as const;
/** Run statuses in which a run occupies its machine. */
export const OCCUPYING_RUN_STATUSES = ["created", "starting", "running", "cancelling"] as const;
// The same statuses as a SQL list of bound parameters (constants, never input; no string-built SQL in the repo).
const OCCUPYING_RUNS = sql.join(OCCUPYING_RUN_STATUSES.map((status) => sql`${status}`), sql`, `);

/**
 * One lock for every routing, taken before the load is read. The scopes of a limit (project, agent, machine) overlap in every decision (a
 * decision ranks all agents on all machines), so one lock is the smallest set that serializes the competitors of every scope; a routing is a
 * few queries, and the lock is held to the end of its transaction only.
 */
export const ROUTING_LOCK_KEY = "factory:routing:capacity";

export type CapacityClaim = typeof capacityClaims.$inferSelect;
export type NewCapacityClaim = Pick<typeof capacityClaims.$inferInsert, "id" | "decisionKey" | "taskId" | "projectId" | "agentId" | "workerId" | "exclusiveKey">;

const bump = (tally: Record<string, number>, key: string | null): void => { if (key !== null) tally[key] = (tally[key] ?? 0) + 1; };

export const capacityClaimRepo = (db: PostgresJsDatabase<any>) => ({
	/** Takes the routing lock until the end of the transaction. Must be the first statement of a routing. */
	lock: async (): Promise<void> => { await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ROUTING_LOCK_KEY}, 0))`); },
	/** The task's live claim, if any (a task holds at most one: capacity_claims_live_task). */
	liveOf: async (taskId: string): Promise<CapacityClaim | undefined> =>
		(await db.select().from(capacityClaims).where(and(eq(capacityClaims.taskId, taskId), isNull(capacityClaims.releasedAt))).limit(1))[0],
	/** Releases the task's live claim (a new decision replaces it). The status triggers release the others. */
	release: async (taskId: string, reason: string): Promise<void> => {
		await db.update(capacityClaims).set({ releasedAt: sql`now()`, releaseReason: reason }).where(and(eq(capacityClaims.taskId, taskId), isNull(capacityClaims.releasedAt)));
	},
	insert: async (claim: NewCapacityClaim): Promise<void> => { await db.insert(capacityClaims).values(claim); },
	/**
	 * The capacity other tasks hold, `exceptTaskId` (the task being routed) left out: its live claims, and the runs on a machine that no live
	 * claim of their own task accounts for (a reviewer's, a run whose task was already released, a run of the task being routed). A run
	 * covered by its task's claim on the same machine is counted once, through the claim.
	 */
	load: async (projectId: string | null, exceptTaskId: string): Promise<RoutingLoad> => {
		const claims = await db.select({ projectId: capacityClaims.projectId, agentId: capacityClaims.agentId, workerId: capacityClaims.workerId, exclusiveKey: capacityClaims.exclusiveKey })
			.from(capacityClaims).where(and(isNull(capacityClaims.releasedAt), ne(capacityClaims.taskId, exceptTaskId)));
		const runs = await db.execute<{ workerId: string; adapterType: string | null; workerClaimed: boolean; exclusiveClaimed: boolean }>(sql`
			select r.worker_id as "workerId", a.adapter_type as "adapterType",
				exists (select 1 from capacity_claims c where c.task_id = r.task_id and c.task_id <> ${exceptTaskId} and c.released_at is null and c.worker_id = r.worker_id) as "workerClaimed",
				exists (select 1 from capacity_claims c where c.task_id = r.task_id and c.task_id <> ${exceptTaskId} and c.released_at is null and c.exclusive_key = a.adapter_type || '@' || r.worker_id::text) as "exclusiveClaimed"
			from task_runs r left join agents a on a.id = r.agent_id
			where r.worker_id is not null and r.status in (${OCCUPYING_RUNS})`);
		const load = { projectActive: 0, projectAgentActive: {} as Record<string, number>, agentActive: {} as Record<string, number>, workerActive: {} as Record<string, number>, exclusiveActive: {} as Record<string, number> };
		for (const claim of claims) {
			bump(load.agentActive, claim.agentId);
			bump(load.workerActive, claim.workerId);
			bump(load.exclusiveActive, claim.exclusiveKey);
			if (projectId !== null && claim.projectId === projectId) {
				load.projectActive += 1;
				bump(load.projectAgentActive, claim.agentId);
			}
		}
		for (const run of runs) {
			if (!run.workerClaimed) bump(load.workerActive, run.workerId);
			if (!run.exclusiveClaimed && isMachineExclusive(run.adapterType)) bump(load.exclusiveActive, [run.adapterType, run.workerId].join("@"));
		}
		return load;
	},
});

export type CapacityClaimRepository = ReturnType<typeof capacityClaimRepo>;

/**
 * The tasks in VERIFYING or RUNNING that wait for a place of a reviewer or a settler (migration 0026; the wake trigger of migration 0023 reads
 * the rows). `mark` commits by itself, before the check that follows it is made; a claim that ends the wait calls `clear` in its transaction.
 */
export const capacityWaitRepo = (db: PostgresJsDatabase<any>) => ({
	mark: async (taskId: string, role: "review" | "settle"): Promise<void> => { await db.insert(capacityWaits).values({ taskId, role }).onConflictDoNothing({ target: capacityWaits.taskId }); },
	clear: async (taskId: string): Promise<void> => { await db.delete(capacityWaits).where(eq(capacityWaits.taskId, taskId)); },
});
