import { and, eq, ilike, isNull, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { agents } from "../schema/agents.ts";
import { versionedUpdate } from "./errors.ts";

type AgentInsert = typeof agents.$inferInsert;
type Agent = typeof agents.$inferSelect;
type AgentPatch = Partial<Omit<AgentInsert, "id" | "createdAt" | "rowVersion" | "deletedAt">>;

export const agentRepo = (db: PostgresJsDatabase<any>) => ({
	lock: async (id: string): Promise<void> => { await db.select({ id: agents.id }).from(agents).where(eq(agents.id, id)).for('update'); },
	list: async ({ includeDeleted = false, provider, enabled }: { includeDeleted?: boolean; provider?: string; enabled?: boolean } = {}): Promise<Agent[]> => {
		const conditions: SQL[] = [];
		if (!includeDeleted) conditions.push(isNull(agents.deletedAt));
		if (provider !== undefined) conditions.push(eq(agents.provider, provider));
		if (enabled !== undefined) conditions.push(eq(agents.enabled, enabled));
		return db.select().from(agents).where(and(...conditions)).orderBy(agents.name);
	},
	get: async (id: string, { includeDeleted = false }: { includeDeleted?: boolean } = {}): Promise<Agent | undefined> =>
		(await db.select().from(agents).where(and(eq(agents.id, id), ...(includeDeleted ? [] : [isNull(agents.deletedAt)]))).limit(1))[0],
	create: async (input: AgentInsert): Promise<Agent> => (await db.insert(agents).values(input).returning())[0]!,
	/**
	 * Lifts the usage-limit gate of every agent whose reset time has passed (migration 0023, af_0023_settle_expired_gates) and returns how many it
	 * lifted. The lifting is a write to `agents`, so the wake rows of the tasks that wait for an agent come with it (temporal.md "Wake-ups").
	 */
	settleExpiredGates: async (): Promise<number> => (await db.execute<{ lifted: number }>(sql`select af_0023_settle_expired_gates() as lifted`))[0]!.lifted,
	update: async (id: string, expectedVersion: bigint, patch: AgentPatch): Promise<Agent | null> => versionedUpdate({
		subject: ["agent", id].join(" "), expectedVersion,
		update: async () => (await db.update(agents).set({ ...patch, updatedAt: new Date(), rowVersion: expectedVersion + 1n }).where(and(eq(agents.id, id), eq(agents.rowVersion, expectedVersion), isNull(agents.deletedAt))).returning())[0],
		current: async () => (await db.select({ rowVersion: agents.rowVersion }).from(agents).where(and(eq(agents.id, id), isNull(agents.deletedAt))).limit(1))[0],
	}),
	softDelete: async (id: string, expectedVersion: bigint): Promise<Agent | null> => versionedUpdate({
		subject: ["agent", id].join(" "), expectedVersion,
		update: async () => (await db.update(agents).set({ deletedAt: new Date(), updatedAt: new Date(), rowVersion: expectedVersion + 1n }).where(and(eq(agents.id, id), eq(agents.rowVersion, expectedVersion), isNull(agents.deletedAt))).returning())[0],
		current: async () => (await db.select({ rowVersion: agents.rowVersion }).from(agents).where(and(eq(agents.id, id), isNull(agents.deletedAt))).limit(1))[0],
	}),
});

export type AgentRepository = ReturnType<typeof agentRepo>;
