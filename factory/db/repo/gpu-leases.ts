// The queue for the graphics card of a machine (database.md "The graphics card", migration 0032). The factory does not look at what the owner runs on the
// card; it never starts two of its own tasks on it at once, and serves the requests in the order priority (higher first), then the time of the request, without
// pushing a running one off. The routing writes here in the transaction of its decision, under the routing lock (`capacityClaims.lock`), after the claim.
import { and, asc, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { gpuLeases } from "../schema/gpu-leases.ts";

export type GpuLease = typeof gpuLeases.$inferSelect;
export interface NewGpuRequest {
	readonly id: string;
	readonly taskId: string;
	readonly workerId: string;
	/** The task's priority now (null counts as 0). Kept as it was when the request was made. */
	readonly priority: number | null;
	/** The time of the request; the database's now() when absent. A test or a replay passes its own clock. */
	readonly requestedAt?: Date;
}

/** The machine's card is held by another task: the grant is refused by the index `gpu_leases_held_machine`, whatever the order says. */
export class GpuHeld extends Error {
	readonly workerId: string;
	readonly taskId: string;
	constructor(workerId: string, taskId: string) {
		super(["the graphics card of machine", workerId, "is held; task", taskId, "cannot be granted it"].join(" "));
		this.name = "GpuHeld";
		this.workerId = workerId;
		this.taskId = taskId;
	}
}

const pgConstraint = (error: unknown): string | undefined => [error, (error as { cause?: unknown } | null)?.cause].map((e) => (e as { constraint_name?: string } | null)?.constraint_name).find((name) => name !== undefined);

const OPEN = (): ReturnType<typeof isNull> => isNull(gpuLeases.releasedAt);
/** The order of the queue: the same as the index `gpu_leases_queue`. */
const QUEUE_ORDER = [desc(gpuLeases.priority), asc(gpuLeases.requestedAt), asc(gpuLeases.id)] as const;

export const gpuLeaseRepo = (db: PostgresJsDatabase<any>) => ({
	/** The task's open row (a request or a held lease), if any: a task has at most one (`gpu_leases_open_task`). */
	liveOf: async (taskId: string): Promise<GpuLease | undefined> =>
		(await db.select().from(gpuLeases).where(and(eq(gpuLeases.taskId, taskId), OPEN())).limit(1))[0],
	/**
	 * Asks for the card of a machine. Idempotent per task: a repeat of the step, or a second routing of a task that is still waiting, finds the open row and returns
	 * it unchanged (its priority, its time and its machine stay what they were). To ask on another machine, release the first request.
	 */
	request: async (input: NewGpuRequest): Promise<GpuLease> => {
		await db.insert(gpuLeases).values({
			id: input.id, taskId: input.taskId, workerId: input.workerId, priority: input.priority ?? 0, ...(input.requestedAt === undefined ? {} : { requestedAt: input.requestedAt }),
		}).onConflictDoNothing({ target: gpuLeases.taskId, where: sql`${gpuLeases.releasedAt} IS NULL` });
		return (await db.select().from(gpuLeases).where(and(eq(gpuLeases.taskId, input.taskId), OPEN())).limit(1))[0]!;
	},
	/** The open requests of the machine that are not granted yet, in the order they are served. */
	queue: async (workerId: string): Promise<GpuLease[]> =>
		db.select().from(gpuLeases).where(and(eq(gpuLeases.workerId, workerId), OPEN(), isNull(gpuLeases.grantedAt))).orderBy(...QUEUE_ORDER),
	/** The head of the queue: the request that goes first. The routing takes it, or the next one when the head cannot be placed by another filter. */
	head: async (workerId: string): Promise<GpuLease | undefined> =>
		(await db.select().from(gpuLeases).where(and(eq(gpuLeases.workerId, workerId), OPEN(), isNull(gpuLeases.grantedAt))).orderBy(...QUEUE_ORDER).limit(1))[0],
	/** The lease that holds the card of the machine now, if any. */
	heldOn: async (workerId: string): Promise<GpuLease | undefined> =>
		(await db.select().from(gpuLeases).where(and(eq(gpuLeases.workerId, workerId), OPEN(), isNotNull(gpuLeases.grantedAt))).limit(1))[0],
	/** Gives the card to the task's request (null when it has none open, or already holds it). Throws GpuHeld when another task holds the machine's card. */
	grant: async (taskId: string): Promise<GpuLease | null> => {
		try {
			return (await db.update(gpuLeases).set({ grantedAt: sql`now()` }).where(and(eq(gpuLeases.taskId, taskId), OPEN(), isNull(gpuLeases.grantedAt))).returning())[0] ?? null;
		} catch (error) {
			if (pgConstraint(error) === "gpu_leases_held_machine") {
				const request = await db.select({ workerId: gpuLeases.workerId }).from(gpuLeases).where(and(eq(gpuLeases.taskId, taskId), OPEN())).limit(1);
				throw new GpuHeld(request[0]?.workerId ?? "", taskId);
			}
			throw error;
		}
	},
	/** Ends the task's open row, a request or a lease. The status of the task and the end of its run release it too (migration 0032), so this is for a decision that withdraws it. */
	release: async (taskId: string, reason: string): Promise<boolean> =>
		(await db.update(gpuLeases).set({ releasedAt: sql`now()`, releaseReason: reason }).where(and(eq(gpuLeases.taskId, taskId), OPEN())).returning({ id: gpuLeases.id })).length > 0,
});

export type GpuLeaseRepository = ReturnType<typeof gpuLeaseRepo>;
