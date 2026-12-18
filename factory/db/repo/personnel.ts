// Read-only view of the configuration versions of an agent and the facts of their work (database.md "Personnel tables", migration 0033). Nothing here writes: the
// versions are made by the trigger on `agents` and the facts by the triggers of their source tables, so no caller, and no agent, can enter either.
import { and, asc, desc, eq, getTableColumns, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { agents } from "../schema/agents.ts";
import { agentVersions } from "../schema/agent-versions.ts";
import { personnelFacts } from "../schema/personnel-facts.ts";

export type AgentVersion = typeof agentVersions.$inferSelect;
export type PersonnelFact = typeof personnelFacts.$inferSelect;

/** What the facts say about one configuration of an agent. A version with no facts is a version with not enough data: the caller decides what is enough. */
export interface VersionProfile {
	readonly version: AgentVersion;
	readonly factCount: number;
	readonly firstFactAt: Date | null;
	readonly lastFactAt: Date | null;
	/** The facts by kind (`run_finished`, `check_failed`, `review_pass`, ...), most frequent first. */
	readonly byKind: readonly { readonly kind: string; readonly count: number }[];
}

export const personnelRepo = (db: PostgresJsDatabase<any>) => ({
	/** The versions of an agent, oldest first. */
	versionsOf: async (agentId: string): Promise<AgentVersion[]> =>
		db.select().from(agentVersions).where(eq(agentVersions.agentId, agentId)).orderBy(asc(agentVersions.version)),
	version: async (id: string): Promise<AgentVersion | undefined> =>
		(await db.select().from(agentVersions).where(eq(agentVersions.id, id)).limit(1))[0],
	/** The version of the agent's configuration as it is now (the one a run made now would record). */
	currentVersion: async (agentId: string): Promise<AgentVersion | undefined> =>
		(await db.select(getTableColumns(agentVersions)).from(agentVersions)
			.innerJoin(agents, and(eq(agents.id, agentVersions.agentId),
				sql`${agentVersions.configHash} = af_0033_config_hash(af_0033_config(${agents.provider}, ${agents.adapterType}, ${agents.configuration}, ${agents.capabilities}))`))
			.where(eq(agents.id, agentId)).limit(1))[0],
	/** The newest facts of a version, newest first. */
	facts: async (agentVersionId: string, limit = 100): Promise<PersonnelFact[]> =>
		db.select().from(personnelFacts).where(eq(personnelFacts.agentVersionId, agentVersionId)).orderBy(desc(personnelFacts.createdAt), desc(personnelFacts.id)).limit(limit),
	/** The profile of a configuration: the version and what its facts add up to. Undefined for an id that is no version. */
	profile: async (agentVersionId: string): Promise<VersionProfile | undefined> => {
		const version = (await db.select().from(agentVersions).where(eq(agentVersions.id, agentVersionId)).limit(1))[0];
		if (!version) return undefined;
		const counted = await db.select({ kind: personnelFacts.kind, count: sql<number>`count(*)::int`, first: sql<Date | null>`min(${personnelFacts.createdAt})`, last: sql<Date | null>`max(${personnelFacts.createdAt})` })
			.from(personnelFacts).where(eq(personnelFacts.agentVersionId, agentVersionId)).groupBy(personnelFacts.kind);
		const times = counted.flatMap((row) => (row.first && row.last ? [new Date(row.first), new Date(row.last)] : []));
		return {
			version,
			factCount: counted.reduce((sum, row) => sum + row.count, 0),
			firstFactAt: times.length === 0 ? null : new Date(Math.min(...times.map((t) => t.getTime()))),
			lastFactAt: times.length === 0 ? null : new Date(Math.max(...times.map((t) => t.getTime()))),
			byKind: counted.map((row) => ({ kind: row.kind, count: row.count })).sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)),
		};
	},
});

export type PersonnelRepository = ReturnType<typeof personnelRepo>;
