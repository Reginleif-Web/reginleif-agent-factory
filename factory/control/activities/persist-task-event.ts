import type { TaskEventWriter, TaskProjection } from "../../db/repo/decisions.ts";

interface PersistTaskEventBase {
	id: string;
	taskId: string;
	runId: string | null;
	eventType: string;
	actorType: "owner" | "worker" | "workflow" | "system";
	actorId: string | null;
	payload: unknown;
	correlationId: string | null;
	dedupeKey: string;
	/** The key lets a concurrent twin's stored event win whatever its content (otherwise another content under the key raises DedupeKeyConflict). */
	adoptStored?: true;
}

/**
 * An event with a projection carries both sides of the row write: `projection` is the task row after this event (written in the event's
 * transaction, temporal.md "The task row follows the workflow"), `expect` the row the workflow decided against (its memory before the
 * change). The write is conditional on `expect`: a row that moved meanwhile is never overwritten, the call fails with StaleProjection.
 * The type makes `expect` impossible to forget: a projection without it does not compile.
 */
export type PersistTaskEventInput = PersistTaskEventBase & (
	| { projection?: undefined; expect?: undefined }
	| { projection: TaskProjection; expect: TaskProjection }
);

// Idempotent by (task_id, dedupe_key): a repeat returns the stored event and writes nothing (its projection committed with it).
// Returns only the id: a local activity result goes through the JSON payload converter, and the stored row carries a bigint
// `seq` and an xid8, which JSON cannot hold; a failed conversion would retry the activity forever.
export const PersistTaskEvent = async (taskEvents: TaskEventWriter, { projection, expect, adoptStored, ...event }: PersistTaskEventInput): Promise<{ id: string }> => {
	const stored = await taskEvents.persist(event, projection === undefined ? undefined : { to: projection, expect }, adoptStored === true ? { adoptStored: true } : {});
	return { id: stored.id };
};
