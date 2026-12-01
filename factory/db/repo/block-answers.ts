import { asc, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { blockAnswers } from "../schema/block-answers.ts";
import { databaseRefusal } from "./errors.ts";

type BlockAnswerInsert = typeof blockAnswers.$inferInsert;
export type BlockAnswer = typeof blockAnswers.$inferSelect;

/** The database refused a ledger row: a rule of the guard trigger (role, order, state of the block, the engineer's run, the override). */
export class BlockAnswerRefusedError extends Error {
	readonly name = "BlockAnswerRefusedError";
	readonly reason: string;
	constructor(reason: string) { super(reason); this.reason = reason; }
}

// The ledger of the answers to a block and to an agent's question (database.md "Block answers"): rows are only inserted.
export const blockAnswerRepo = (db: PostgresJsDatabase<any>) => ({
	create: async (input: BlockAnswerInsert): Promise<BlockAnswer> => {
		try {
			return (await db.insert(blockAnswers).values(input).returning())[0]!;
		} catch (error) {
			const refusal = databaseRefusal(error);
			if (refusal) throw new BlockAnswerRefusedError(refusal.reason);
			throw error;
		}
	},
	get: async (id: string): Promise<BlockAnswer | undefined> => (await db.select().from(blockAnswers).where(eq(blockAnswers.id, id)).limit(1))[0],
	listForTask: async (taskId: string): Promise<BlockAnswer[]> => db.select().from(blockAnswers).where(eq(blockAnswers.taskId, taskId)).orderBy(asc(blockAnswers.step)),
	supersededBy: async (id: string): Promise<BlockAnswer | undefined> => (await db.select().from(blockAnswers).where(eq(blockAnswers.supersedesId, id)).limit(1))[0],
});
