import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { agents } from "../../db/schema/agents.ts";
import { planBranch, taskBranch } from "../../contracts/branches.ts";
import { isPriced, usageMetricsOf, type UsageFigures } from "../../contracts/run-budget.ts";
import { sessionIdOf } from "../../contracts/session-id.ts";
import { createRepo } from "../../db/repo/index.ts";
import { ENDED_RUN_STATUSES } from "../../db/run-statuses.ts";
import { taskRuns, workspaces } from "../../db/schema/runs.ts";
import { runProfile } from "../../rights/run-profile.ts";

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
//
// The call that creates the row also writes what a right that ends needs to find the run (`profileOf` below): `participant`,
// `role_assignment_id`, `profile_rights` and, for a Claude run, `session_id`.
//
// It is also the one production write of a `workspaces` row. PrepareWorkspace makes the worktree on the machine and returns its path; the
// workflow names that result in a RecordRun call (`workspace`) before the agent starts, and the row is the record a cleanup order reads
// (control/cleanup-effect.ts: path, task and the machine of the run's worker). The row is `prepared` when written, `done` when its run
// ends, then `cleaned` or `kept` by the cleanup order (`in_use` is not written: no record says the agent is running, the run stays
// `starting` until it ends). A run holds one worktree: a repeat finds `task_runs.workspace_id` set and writes nothing.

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
	/**
	 * The worktree PrepareWorkspace made for this run (its activity result), named by the workflow right after the activity returned:
	 * the `workspaces` row that a cleanup order reads. Needs the machine (`workerId`): the row says which machine holds the worktree.
	 */
	readonly workspace?: { readonly repository: string; readonly baseCommit: string; readonly worktreePath: string };
	/**
	 * What the adapter measured of the run (the `usage` of its outcome): stored as `task_runs.usage_metrics` for the budgets (temporal.md "Run budgets").
	 * A figure that is absent stays out of the row (unknown, never zero), and the cost is kept only for a priced agent: a subscription agent has no price.
	 */
	readonly usage?: UsageFigures;
}

/** The statuses after which the run does not run again (`unclear` is not one: the inspection of D16 settles it by a later call). The one definition: db/run-statuses.ts. */
const ENDED: ReadonlySet<string> = new Set(ENDED_RUN_STATUSES);

/** The branch the run's worktree is on: the brief names the same one (api/run-brief.ts), so the record and the worker agree. */
const branchOf = (role: RecordRunInput["role"], taskId: string): string => (role === "planner" ? planBranch(taskId) : taskBranch(taskId));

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

// `started_at` is the first call that records the run as going (every status but `created`), `finished_at` the first call that records it
// ended (ENDED): the readers that ask "is this run still live" (rights stop targets, the revocation of a grant, the engineer's run
// lookup) test `finished_at IS NULL`, so a run that ended and was never stamped would look live for good.
const recordWorkspace = async (db: PostgresJsDatabase<any>, input: RecordRunInput, workspace: NonNullable<RecordRunInput["workspace"]>, now: Date): Promise<void> => {
	await db.transaction(async (tx) => {
		const run = (await tx.select({ id: taskRuns.id, workerId: taskRuns.workerId, workspaceId: taskRuns.workspaceId }).from(taskRuns)
			.where(eq(taskRuns.executionId, input.executionId)).limit(1).for("update"))[0];
		if (run === undefined) throw new Error(`RecordRun: no run row for execution ${input.executionId} to attach the worktree to`);
		if (run.workspaceId !== null) return;
		// The row says which machine holds the worktree: a cleanup order reads it (control/cleanup-effect.ts), so a run with no machine has none to name.
		if (run.workerId === null) throw new Error(`RecordRun: the run of execution ${input.executionId} has no machine, so its worktree has no holder`);
		const id = randomUUID();
		await tx.insert(workspaces).values({
			id, taskId: input.taskId, workerId: run.workerId, repository: workspace.repository, baseCommit: workspace.baseCommit,
			branch: branchOf(input.role, input.taskId), worktreePath: workspace.worktreePath, state: "prepared",
			createdAt: now, updatedAt: now,
		});
		await tx.update(taskRuns).set({ workspaceId: id, updatedAt: sql`now()`, rowVersion: sql`${taskRuns.rowVersion} + 1` }).where(eq(taskRuns.id, run.id));
	});
};

// The usage of the run, written whole under the run's key (a repeat writes the same value). Whether the agent is priced is read from the agent's row:
// the figures are the adapter's, what a subscription agent is shown is the rule of contracts/run-budget.ts.
const recordUsage = async (db: PostgresJsDatabase<any>, input: RecordRunInput, usage: UsageFigures): Promise<void> => {
	const agent = input.agentId === null ? undefined : (await db.select({ capabilities: agents.capabilities }).from(agents).where(eq(agents.id, input.agentId)).limit(1))[0];
	await db.update(taskRuns).set({
		usageMetrics: usageMetricsOf(usage, isPriced(agent?.capabilities)), updatedAt: sql`now()`, rowVersion: sql`${taskRuns.rowVersion} + 1`,
	}).where(eq(taskRuns.executionId, input.executionId));
};

/**
 * What the run row holds so that a right which ends can find the run (database.md `task_runs`, "Where a right can live"), written once
 * with the row, when the run is assigned, and never edited (the database refuses a change of the profile):
 *  - `participant`: the participant the run works as. The plan does not name participants yet, so a run is its role's participant
 *    ("implementer", "planner", "reviewer"): stable across the attempts of a task, which is what a grant needs to pass to the next
 *    attempt (governance.md G17, the participant is the plan's name "stable across attempts");
 *  - `role_assignment_id`: the open assignment of that participant in the task ("a run takes the row of its participant when it starts"),
 *    null while the chief engineer has given no role;
 *  - `profile_rights`: the rights the run starts with, each with its source (`role`, a grant id or a permission record id): the same
 *    profile the brief hands to the machine (rights/run-profile.ts), so the migration's stop order for an ending right and the owner's
 *    revocation find exactly the runs that hold it;
 *  - `session_id`: the Claude session the run starts (the one the adapter passes to `claude -p`); a Codex job's session is not known
 *    before the job ran, so it stays null.
 * The chief engineer's run holds none of it (it is no participant of a task's plan and holds no profile).
 */
const profileOf = async (db: PostgresJsDatabase<any>, input: RecordRunInput) => {
	if (input.role === "chief_engineer") return {};
	const repo = createRepo(db);
	const participant = input.participant ?? input.role;
	const task = await repo.tasks.get(input.taskId);
	const project = task?.projectId ? await repo.projects.get(task.projectId) : undefined;
	const worker = input.workerId ? await repo.workers.get(input.workerId) : undefined;
	const agent = input.agentId ? await repo.agents.get(input.agentId) : undefined;
	const assignment = (await repo.roleAssignments.listForTask(input.taskId)).find((row) => row.participant === participant);
	const profile = await runProfile(repo, {
		agentId: input.agentId, taskId: input.taskId, participant, projectId: task?.projectId ?? null,
		repository: project?.repositoryUrl ?? null, machineId: worker?.machineId ?? null,
	});
	return { participant, roleAssignmentId: assignment?.id ?? null, profileRights: profile, sessionId: agent?.provider === "claude" ? sessionIdOf(input.executionId) : null };
};

/**
 * A run's status only moves forward: created, starting, running, then the two "going out" states (`cancelling`, `unclear`), then an end
 * (finished, failed, died, cancelled; an end is final, whichever it is). A late retry or a replayed step with an older status must not
 * bring an ended run back to `running` (the readers that ask whether a run is live test `finished_at`, and the status would contradict it).
 */
const STATUS_RANK: Readonly<Record<RecordRunInput["status"], number>> = {
	created: 0, starting: 1, running: 2, cancelling: 3, unclear: 3, finished: 4, failed: 4, died: 4, cancelled: 4,
};

/** Whether a call that names `incoming` may move a run now at `current`: an end is final, every other status moves to the same rank or later. */
export const statusMayMove = (current: string, incoming: RecordRunInput["status"]): boolean => {
	const from = STATUS_RANK[current as RecordRunInput["status"]];
	if (from === undefined) return true;
	return from < 4 && STATUS_RANK[incoming] >= from;
};

// The facts of one transition (the limit gate, the run row, the worktree record and its `done` state) are one transaction: a failure
// anywhere leaves none of them, so a retry of the activity writes the whole transition, never a half of it.
export const RecordRun = async (db: PostgresJsDatabase<any>, input: RecordRunInput, now: Date): Promise<{ readonly recorded: boolean; readonly statusKept?: string }> => {
	const started = input.status === "created" ? null : now;
	const ended = ENDED.has(input.status) ? now : null;
	return db.transaction(async (tx) => {
		if (input.limitWaitSeconds !== undefined && input.agentId !== null) await recordLimitGate(tx, input.agentId, input.limitWaitSeconds, now);
		// Only the call that creates the row works out the profile: a later call finds the row and writes none of it.
		const existing = (await tx.select({ id: taskRuns.id, status: taskRuns.status }).from(taskRuns).where(eq(taskRuns.executionId, input.executionId)).limit(1).for("update"))[0];
		const profile = existing !== undefined ? {} : await profileOf(tx, input);
		const inserted = await tx.insert(taskRuns).values({
			id: randomUUID(),
			taskId: input.taskId,
			executionId: input.executionId,
			role: input.role,
			...(input.participant === undefined ? {} : { participant: input.participant }),
			...profile,
			agentId: input.agentId,
			workerId: input.workerId ?? null,
			attemptNumber: input.attemptNumber,
			status: input.status,
			startedAt: started,
			finishedAt: ended,
			errorCode: input.errorCode ?? null,
			errorMessage: input.errorMessage ?? null,
		}).onConflictDoNothing({ target: taskRuns.executionId }).returning({ id: taskRuns.id });
		let statusKept: string | undefined;
		if (inserted.length === 0) {
			if (existing !== undefined && existing.status !== null && !statusMayMove(existing.status, input.status)) {
				// A step back (or a change of an end): the status, the error fields and the stamps stay; only a machine not yet named is filled.
				statusKept = existing.status;
				console.warn(`RecordRun: execution ${input.executionId} stays ${existing.status}, a call with ${input.status} is ignored`);
				await tx.update(taskRuns).set({ workerId: sql`coalesce(${taskRuns.workerId}, ${input.workerId ?? null}::uuid)` }).where(eq(taskRuns.executionId, input.executionId));
			} else {
				await tx.update(taskRuns).set({
					status: input.status, errorCode: input.errorCode ?? null, errorMessage: input.errorMessage ?? null,
					workerId: sql`coalesce(${taskRuns.workerId}, ${input.workerId ?? null}::uuid)`,
					...(started === null ? {} : { startedAt: sql`coalesce(${taskRuns.startedAt}, ${started.toISOString()}::timestamptz)` }),
					...(ended === null ? {} : { finishedAt: sql`coalesce(${taskRuns.finishedAt}, ${ended.toISOString()}::timestamptz)` }),
					updatedAt: sql`now()`, rowVersion: sql`${taskRuns.rowVersion} + 1`,
				}).where(eq(taskRuns.executionId, input.executionId));
			}
		}
		if (input.workspace !== undefined) await recordWorkspace(tx, input, input.workspace, now);
		if (input.usage !== undefined) await recordUsage(tx, input, input.usage);
		// The agent no longer writes in the worktree once its run ended; the worktree stays until a cleanup order (database.md "Cleanup on command").
		if (ended !== null) {
			await tx.update(workspaces).set({ state: "done", updatedAt: now, rowVersion: sql`${workspaces.rowVersion} + 1` })
				.where(and(inArray(workspaces.state, ["prepared", "in_use"]), inArray(workspaces.id, tx.select({ id: taskRuns.workspaceId }).from(taskRuns).where(eq(taskRuns.executionId, input.executionId)))));
		}
		return statusKept === undefined ? { recorded: inserted.length > 0 } : { recorded: false, statusKept };
	});
};

