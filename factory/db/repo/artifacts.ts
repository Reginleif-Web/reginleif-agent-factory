import { and, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { taskArtifacts } from "../schema/runs.ts";

export type ArtifactRow = typeof taskArtifacts.$inferSelect;

export interface PendingArtifact {
	readonly id: string;
	readonly taskId: string;
	readonly runId: string;
	readonly artifactType: string;
	readonly storageKey: string;
	/** sha-256 as lower-case hex (database.md). */
	readonly checksum: string;
	readonly size: number;
	readonly metadata: unknown;
	readonly clientUploadId: string;
}

// The writers of `task_artifacts` (database.md): the upload routes' pending row, and its confirmation once the bytes are stored and
// their checksum matched. A confirmed row never changes again (trigger af_0004_artifact_guard); the removal mark is the retention sweep's
// (db/repo/tasks.ts markArtifactRemoved).
export const artifactRepo = (db: PostgresJsDatabase<any>) => ({
	get: async (id: string): Promise<ArtifactRow | undefined> => (await db.select().from(taskArtifacts).where(eq(taskArtifacts.id, id)).limit(1))[0],
	/**
	 * Creates the pending row, or returns the row an earlier call of the same `clientUploadId` made for this run (`created` false): the
	 * repeat of an upload names the same row, whatever its other fields say; the caller compares them.
	 */
	createPending: async (input: PendingArtifact): Promise<{ row: ArtifactRow; created: boolean }> => {
		const inserted = await db.insert(taskArtifacts).values({
			id: input.id, taskId: input.taskId, runId: input.runId, artifactType: input.artifactType, storageBackend: "fs", storageKey: input.storageKey,
			checksum: input.checksum, size: BigInt(input.size), metadata: input.metadata, uploadState: "pending", clientUploadId: input.clientUploadId,
		}).onConflictDoNothing({ target: [taskArtifacts.runId, taskArtifacts.clientUploadId] }).returning();
		if (inserted[0] !== undefined) return { row: inserted[0], created: true };
		const existing = (await db.select().from(taskArtifacts).where(and(eq(taskArtifacts.runId, input.runId), eq(taskArtifacts.clientUploadId, input.clientUploadId))).limit(1))[0];
		if (existing === undefined) throw new Error("the artifact row of this upload vanished");
		return { row: existing, created: false };
	},
	/** `pending` to `confirmed`; undefined when the row is not pending any more (another call confirmed it first). */
	confirm: async (id: string, at: Date = new Date(), stored?: { checksum: string; size: number; metadata: unknown }): Promise<ArtifactRow | undefined> =>
		(await db.update(taskArtifacts).set({
			uploadState: "confirmed", confirmedAt: at, updatedAt: at, rowVersion: sql`${taskArtifacts.rowVersion} + 1`,
			// The bytes stored after the server's own masking: the row's checksum and size are those of what is stored (the declared ones go to the metadata).
			...(stored === undefined ? {} : { checksum: stored.checksum, size: BigInt(stored.size), metadata: stored.metadata }),
		})
			.where(and(eq(taskArtifacts.id, id), eq(taskArtifacts.uploadState, "pending"))).returning())[0],
});
