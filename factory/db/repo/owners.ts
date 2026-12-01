import { and, asc, eq, isNull } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { owners } from "../schema/owners.ts";

type Owner = typeof owners.$inferSelect;
type NewOwner = Pick<typeof owners.$inferInsert, "id" | "name" | "telegramUserId">;

export const ownerRepo = (db: PostgresJsDatabase<any>) => ({
	// An owner that is not disabled; a disabled or unknown id gives undefined.
	activeById: async (id: string): Promise<Owner | undefined> => (await db.select().from(owners).where(and(eq(owners.id, id), isNull(owners.disabledAt))).limit(1))[0],
	byTelegramUserId: async (telegramUserId: bigint): Promise<Owner | undefined> => (await db.select().from(owners).where(and(eq(owners.telegramUserId, telegramUserId), isNull(owners.disabledAt))).limit(1))[0],
	// The owner of a name (a server setup repeated with the same name finds the row it made).
	activeByName: async (name: string): Promise<Owner | undefined> => (await db.select().from(owners).where(and(eq(owners.name, name), isNull(owners.disabledAt))).limit(1))[0],
	// The oldest active owner: "one row per human, usually one" (database.md), the owner a command run on the server acts as.
	firstActive: async (): Promise<Owner | undefined> => (await db.select().from(owners).where(isNull(owners.disabledAt)).orderBy(asc(owners.createdAt), asc(owners.id)).limit(1))[0],
	// The first owner of a new server (`raf factory install --server`, api/provisioning.ts); no API route creates an owner.
	create: async (input: NewOwner): Promise<Owner> => (await db.insert(owners).values(input).returning())[0]!,
});

export type OwnerRepository = ReturnType<typeof ownerRepo>;
