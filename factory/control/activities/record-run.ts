import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { agents } from "../../db/schema/agents.ts";
import { taskRuns } from "../../db/schema/runs.ts";

// RecordRun (temporal.md "Run rows"): the one production write of a task_runs row. The reviewer pick (RequestReview, D20)
// reads the implementers from these rows, so a run the workflow starts is recorded when its execution id is committed, and a
// publish that failed after ACCEPTED is recorded as a failed run (not only as an event). Idempotent: the key is the execution
// id, a retry of the activity (or a replayed step) inserts nothing. A second call for a known execution id only moves its
// status (and the error fields), so the run row ends where the run ended (finished, died, unclear). The machine the workflow gave
// the run to is the `workers` row id the routing chose (SelectAgent, `chosen.workerId`); the call that assigns the run names it
// (`workerId`) and the row keeps it from then on (api.md `GET /runs/{execution_id}/brief` and the worker's artifact routes read
// the row, not the events). The assignment is written once: a later call for the same execution fills it only while it is still
// null and never moves a run to another machine. A reviewer run has no attempt number (the column is nullable and the unique key
// over (task, attempt) lets several NULLs through).

export interface RecordRunInput {
	readonly taskId: string;
	readonly executionId: string;
	readonly role: "planner" | "implementer" | "tester" | "reviewer" | "chief_engineer";
	readonly agentId: string | null;
	/** The `workers` row of the machine the run is assigned to; absent for a run no machine carries (the chief engineer's). */
	readonly workerId?: string | null;
	readonly attemptNumber: number | null;
	/**
	 * Named only by a run on a standing task (the chief engineer's): the database checks a proposed row before it looks for the
	 * conflict, and refuses a standing task's run with no participant (migration 0007), so a repeat must carry it too.
	 */
	readonly participant?: string;
	readonly status: "created" | "starting" | "running" | "finished" | "failed" | "died" | "unclear" | "cancelling" | "cancelled";
	readonly errorCode?: string;
	readonly errorMessage?: string;
	/** Present only when the run ended `limit`: seconds to the reset (the output's, or `limit.maxWait` when the output carried none). */
	readonly limitWaitSeconds?: number;
}

// A `limit` outcome records the agent's limit state (agent-adapters.md): `agents.configuration` gets `gateBlocked` with `gateResetAt`
// (now + the wait; the workflow passes `limit.maxWait` when the output had no reset time, so every gate clears by itself). Routing
// ignores the gate by the clock after the reset time. One UPDATE merges the two keys into the jsonb: other keys survive. A later reset
// time is never shortened by an earlier one, so a retried activity or a second limit cannot lift the gate.
const recordLimitGate = async (db: PostgresJsDatabase<any>, agentId: string, waitSeconds: number, now: Date): Promise<void> => {
	const resetAt = new Date(now.getTime() + waitSeconds * 1000).toISOString();
	await db.update(agents).set({
		configuration: sql`CASE
			WHEN ${agents.configuration}->>'gateBlocked' = 'true' AND ${agents.configuration}->>'gateResetAt' > ${resetAt}::text
			THEN ${agents.configuration}
			ELSE coalesce(${agents.configuration}, '{}'::jsonb) || jsonb_build_object('gateBlocked', true, 'gateResetAt', ${resetAt}::text)
		END`,
		updatedAt: sql`now()`, rowVersion: sql`${agents.rowVersion} + 1`,
	}).where(eq(agents.id, agentId));
};

export const RecordRun = async (db: PostgresJsDatabase<any>, input: RecordRunInput, now: Date): Promise<{ readonly recorded: boolean }> => {
	if (input.limitWaitSeconds !== undefined && input.agentId !== null) await recordLimitGate(db, input.agentId, input.limitWaitSeconds, now);
	const rows = await db.insert(taskRuns).values({
		id: randomUUID(),
		taskId: input.taskId,
		executionId: input.executionId,
		role: input.role,
		...(input.participant === undefined ? {} : { participant: input.participant }),
		agentId: input.agentId,
		workerId: input.workerId ?? null,
		attemptNumber: input.attemptNumber,
		status: input.status,
		errorCode: input.errorCode ?? null,
		errorMessage: input.errorMessage ?? null,
	}).onConflictDoNothing({ target: taskRuns.executionId }).returning({ id: taskRuns.id });
	if (rows.length === 0) {
		await db.update(taskRuns).set({
			status: input.status, errorCode: input.errorCode ?? null, errorMessage: input.errorMessage ?? null,
			workerId: sql`coalesce(${taskRuns.workerId}, ${input.workerId ?? null}::uuid)`,
			updatedAt: sql`now()`, rowVersion: sql`${taskRuns.rowVersion} + 1`,
		}).where(eq(taskRuns.executionId, input.executionId));
	}
	return { recorded: rows.length > 0 };
};
