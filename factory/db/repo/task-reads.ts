import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { MACHINE_RUN_ROLES } from '../../contracts/run-roles.ts';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { reviewFindingOutcomes, taskReviews } from '../schema/reviews.ts';
import { taskArtifacts, taskEvents, taskRuns, workspaces } from '../schema/runs.ts';

/** The run roles of the machine contract (contracts/run-roles.ts). */
const MACHINE_ROLES = MACHINE_RUN_ROLES;
export type MachineRole = (typeof MACHINE_ROLES)[number];

/** The lifecycle events after which the next implementer run belongs to a new round (see `lastRoundEvent`). */
const ROUND_EVENTS = ['lifecycle_base_changed', 'lifecycle_rework_required', 'lifecycle_check_repair', 'lifecycle_review_passed', 'lifecycle_run_finished', 'lifecycle_run_unclear_settled'];

export const taskReadRepo = (db: PostgresJsDatabase<any>) => ({
	getRun: async (id: string) => (await db.select().from(taskRuns).where(eq(taskRuns.id, id)).limit(1))[0],
	runByExecution: async (executionId: string) => (await db.select().from(taskRuns).where(eq(taskRuns.executionId, executionId)).limit(1))[0],
	/**
	 * The machine a run was given to and the role it was given for, as the workflow recorded them when it chose the machine (the
	 * events `lifecycle_agent_assigned` for an implementer's run and `lifecycle_side_run_started` for a planner's, a reviewer's and a
	 * settling run, written before the machine is called). `machineId` is the id of the `workers` row the routing chose. The holder
	 * of a run is `task_runs.worker_id` (RecordRun writes it where the run is assigned); these events are what the row cannot say:
	 * a review run and a settling run are both a `reviewer` row (temporal.md "Run outcome"), and the event tells them apart. They
	 * also serve as the consistency check of the row.
	 */
	assignmentOf: async (taskId: string, executionId: string): Promise<{ machineId: string; role: MachineRole } | undefined> => {
		const rows = await db.select({ eventType: taskEvents.eventType, payload: taskEvents.payload }).from(taskEvents)
			.where(and(eq(taskEvents.taskId, taskId), inArray(taskEvents.eventType, ['lifecycle_agent_assigned', 'lifecycle_side_run_started']), sql`${taskEvents.payload}->>'executionId' = ${executionId}`))
			.orderBy(asc(taskEvents.seq)).limit(1);
		const row = rows[0];
		const payload = row?.payload as { machineId?: unknown; role?: unknown } | null | undefined;
		if (!row || typeof payload?.machineId !== 'string') return undefined;
		const role = row.eventType === 'lifecycle_agent_assigned' ? 'implement' : payload.role;
		return (MACHINE_ROLES as readonly unknown[]).includes(role) ? { machineId: payload.machineId, role: role as MachineRole } : undefined;
	},
	/**
	 * The newest event that closes or opens a round of the implementer's work (a move to rework, a pass, the end of a run). A rework run's
	 * brief reads it to know why the round was opened: `lifecycle_base_changed` means the base moved under the task's result (temporal.md
	 * "The base moved"). A run that died and is replaced adds no such event, so the replacement reads the same one.
	 */
	lastRoundEvent: async (taskId: string): Promise<{ eventType: string | null; payload: unknown } | undefined> =>
		(await db.select({ eventType: taskEvents.eventType, payload: taskEvents.payload }).from(taskEvents)
			.where(and(eq(taskEvents.taskId, taskId), inArray(taskEvents.eventType, ROUND_EVENTS))).orderBy(desc(taskEvents.seq)).limit(1))[0],
	/**
	 * The worktree of a run (`task_runs.workspace_id` -> `workspaces.worktree_path`): the path bound of a wide grant (rights/grant-scope.ts).
	 * Null while the run has no workspace yet, and once its workspace is cleaned (the path may then belong to another task's worktree).
	 */
	worktreeOfRun: async (runId: string): Promise<string | null> => {
		const [row] = await db.select({ path: workspaces.worktreePath, state: workspaces.state }).from(taskRuns)
			.innerJoin(workspaces, eq(workspaces.id, taskRuns.workspaceId)).where(eq(taskRuns.id, runId)).limit(1);
		return row && row.state !== 'cleaned' && typeof row.path === 'string' && row.path !== '' ? row.path : null;
	},
	runsForSession: async (sessionId: string) => db.select().from(taskRuns).where(and(eq(taskRuns.sessionId, sessionId), isNull(taskRuns.finishedAt))),
  runs: (taskId: string, { status, role }: { status?: string; role?: string } = {}) => db.select().from(taskRuns).where(and(
    eq(taskRuns.taskId, taskId), status === undefined ? undefined : eq(taskRuns.status, status),
    role === undefined ? undefined : eq(taskRuns.role, role),
  )),
  engineerRun: async (taskId: string, workerId: string, runId?: string | null, includeFinished = false) => {
    const bound = and(eq(taskRuns.taskId, taskId), eq(taskRuns.workerId, workerId), eq(taskRuns.role, 'chief_engineer'),
      runId ? eq(taskRuns.id, runId) : undefined);
    const active = await db.select().from(taskRuns).where(and(bound, inArray(taskRuns.status, ['starting', 'running']), isNull(taskRuns.finishedAt))).limit(2);
    // An authenticated run may replay a previous response after finishing, but only a live run can record a new decision.
    const candidates = active.length || !includeFinished ? active : await db.select().from(taskRuns).where(bound).limit(2);
    return candidates.length === 1 ? candidates[0] : undefined;
  },
  artifacts: ({ taskId, runId, type, workerId, includeDeleted }: {
    taskId: string; runId?: string; type?: string; workerId?: string; includeDeleted: boolean;
  }) => db.select({ artifact: taskArtifacts }).from(taskArtifacts)
    .leftJoin(taskRuns, and(eq(taskArtifacts.runId, taskRuns.id), eq(taskRuns.taskId, taskId)))
    .where(and(eq(taskArtifacts.taskId, taskId), runId === undefined ? undefined : eq(taskArtifacts.runId, runId),
      type === undefined ? undefined : eq(taskArtifacts.artifactType, type),
      workerId === undefined ? undefined : eq(taskRuns.workerId, workerId),
      includeDeleted ? undefined : isNull(taskArtifacts.removedAt))).then(rows => rows.map(({ artifact }) => artifact)),
  reviews: async (taskId: string) => {
    const reviews = await db.select().from(taskReviews).where(eq(taskReviews.taskId, taskId));
    if (!reviews.length) return [];
    const outcomes = await db.select().from(reviewFindingOutcomes).where(inArray(reviewFindingOutcomes.reviewId, reviews.map(review => review.id)))
      .orderBy(reviewFindingOutcomes.createdAt, reviewFindingOutcomes.id);
    const grouped = new Map<string | null, typeof outcomes>();
    for (const outcome of outcomes) {
      const entries = grouped.get(outcome.reviewId) ?? [];
      entries.push(outcome);
      grouped.set(outcome.reviewId, entries);
    }
    return reviews.map(review => ({ ...review, outcomes: grouped.get(review.id) ?? [] }));
  },
});
