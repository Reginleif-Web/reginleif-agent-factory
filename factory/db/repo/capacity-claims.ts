// Capacity claims (database.md "Capacity claims", "Occupancy"): what SelectAgent writes in the transaction of its decision, and the load it reads.
// A limit is enforced by an atomic claim: the routing lock serializes every routing, the load is read after the lock is taken, and the claim is
// written before the lock is released (the end of the transaction), so no two routings see the same free place.
import { and, eq, isNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { isMachineExclusive } from "../../adapters/machine-exclusive.ts";
import type { RoutingLoad } from "../../control/routing.ts";
import { capacityClaims } from "../schema/capacity-claims.ts";
import { capacityWaits } from "../schema/capacity-waits.ts";

/** Task statuses in which a task holds capacity (the trigger of migration 0022 releases the claim when a task leaves them). */
export const HOLDING_STATUSES = ["PLANNING", "ASSIGNED", "RUNNING", "VERIFYING"] as const;
/** Run statuses in which a run occupies its machine (and its agent, and its project's places). The triggers of migrations 0023 and 0027 name the same list. */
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
export type NewCapacityClaim = Pick<typeof capacityClaims.$inferInsert, "id" | "decisionKey" | "taskId" | "projectId" | "agentId" | "workerId" | "exclusiveKey" | "reservedTokens" | "reservedCost">;

type Occupied = { taskId: string; projectId: string | null; agentId: string | null; workerId: string | null; adapterType: string | null; exclusiveKey: string | null };

export const capacityClaimRepo = (db: PostgresJsDatabase<any>) => ({
	/** Takes the routing lock until the end of the transaction. Must be the first statement of a routing. */
	lock: async (): Promise<void> => { await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ROUTING_LOCK_KEY}, 0))`); },
	/** The task's live claim, if any (a task holds at most one: capacity_claims_live_task). */
	liveOf: async (taskId: string): Promise<CapacityClaim | undefined> =>
		(await db.select().from(capacityClaims).where(and(eq(capacityClaims.taskId, taskId), isNull(capacityClaims.releasedAt))).limit(1))[0],
	/** Releases the task's live claim (a new decision replaces it). The status triggers and the end of a run release the others. */
	release: async (taskId: string, reason: string): Promise<void> => {
		await db.update(capacityClaims).set({ releasedAt: sql`now()`, releaseReason: reason }).where(and(eq(capacityClaims.taskId, taskId), isNull(capacityClaims.releasedAt)));
	},
	insert: async (claim: NewCapacityClaim): Promise<void> => { await db.insert(capacityClaims).values(claim); },
	/**
	 * What occupies a place now (database.md "Occupancy"), one task counted once in each scope it occupies:
	 *  - the live runs, whatever status their task is in: a task that was cancelled or blocked while its run is still stopping occupies the run's agent,
	 *    project and machine until the run is recorded as ended;
	 *  - the live claims of the other tasks that no run of their task has taken over: a claim covers only the gap between a routing decision and its
	 *    run, so once a run exists since the claim was made the claim counts nothing, and a task that waits for a reviewer holds no place of its finished
	 *    implementer's run (no hold and wait).
	 * The task being routed (`exceptTaskId`) holds nothing in the scopes that count tasks (the project's, and the project's per agent), and its own live
	 * runs still occupy the agent's, the machine's and the exclusive adapter's places.
	 */
	load: async (projectId: string | null, exceptTaskId: string): Promise<RoutingLoad> => {
		const occupied = await db.execute<Occupied>(sql`
			select r.task_id as "taskId", t.project_id as "projectId", r.agent_id as "agentId", r.worker_id as "workerId", a.adapter_type as "adapterType", null::text as "exclusiveKey"
			from task_runs r join tasks t on t.id = r.task_id left join agents a on a.id = r.agent_id
			where r.status in (${OCCUPYING_RUNS})
			union all
			select c.task_id, c.project_id, c.agent_id, c.worker_id, null, c.exclusive_key
			from capacity_claims c
			where c.released_at is null and c.task_id <> ${exceptTaskId}
				and not exists (select 1 from task_runs r where r.task_id = c.task_id and r.created_at >= c.created_at)`);
		// A scope is occupied by tasks: a task with two rows in one scope (the claim of its next attempt beside a run that is still stopping) counts once there.
		const tasksIn = { project: new Set<string>(), projectAgent: {} as Record<string, Set<string>>, agent: {} as Record<string, Set<string>>, worker: {} as Record<string, Set<string>>, exclusive: {} as Record<string, Set<string>> };
		const add = (scope: Record<string, Set<string>>, key: string | null, taskId: string): void => { if (key !== null) (scope[key] ??= new Set()).add(taskId); };
		for (const row of occupied) {
			add(tasksIn.agent, row.agentId, row.taskId);
			add(tasksIn.worker, row.workerId, row.taskId);
			add(tasksIn.exclusive, row.exclusiveKey ?? (row.workerId !== null && isMachineExclusive(row.adapterType) ? [row.adapterType, row.workerId].join("@") : null), row.taskId);
			if (projectId !== null && row.projectId === projectId && row.taskId !== exceptTaskId) {
				tasksIn.project.add(row.taskId);
				add(tasksIn.projectAgent, row.agentId, row.taskId);
			}
		}
		const sizes = (scope: Record<string, Set<string>>): Record<string, number> => Object.fromEntries(Object.entries(scope).map(([key, tasks]) => [key, tasks.size]));
		return { projectActive: tasksIn.project.size, projectAgentActive: sizes(tasksIn.projectAgent), agentActive: sizes(tasksIn.agent), workerActive: sizes(tasksIn.worker), exclusiveActive: sizes(tasksIn.exclusive) };
	},
});

export type CapacityClaimRepository = ReturnType<typeof capacityClaimRepo>;

/**
 * The tasks in VERIFYING or RUNNING that wait for a place of a reviewer or a settler (migration 0026; the wake trigger of migration 0023 reads
 * the rows). `mark` commits by itself, before the check that follows it is made; a claim that ends the wait calls `clear` in its transaction.
 * Order of locks (migration 0027): a writer that takes both a task's wait row and its claim row takes the wait row first.
 */
export const capacityWaitRepo = (db: PostgresJsDatabase<any>) => ({
	mark: async (taskId: string, role: "review" | "settle"): Promise<void> => { await db.insert(capacityWaits).values({ taskId, role }).onConflictDoNothing({ target: capacityWaits.taskId }); },
	clear: async (taskId: string): Promise<void> => { await db.delete(capacityWaits).where(eq(capacityWaits.taskId, taskId)); },
});
