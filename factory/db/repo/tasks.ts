import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { canTransition, type BlockKind, type TaskState } from "../../contracts/states.ts";
import { refusing, versionedUpdate } from "./errors.ts";
import { taskDependencies } from "../schema/task-dependencies.ts";
import { taskRevisions } from "../schema/decisions.ts";
import { tasks } from "../schema/tasks.ts";
import { workers } from "../schema/workers.ts";
import { taskArtifacts, taskRuns, workspaces } from "../schema/runs.ts";

type Task = typeof tasks.$inferSelect;
type TaskInsert = typeof tasks.$inferInsert;
type Revision = typeof taskRevisions.$inferSelect;
type Dependency = typeof taskDependencies.$inferSelect;
type InitialRevision = Omit<typeof taskRevisions.$inferInsert, "taskId" | "revisionNumber" | "changeReason" | "authorId">;
type RevisionInput = Omit<typeof taskRevisions.$inferInsert, "taskId" | "revisionNumber" | "createdAt">;
type TransitionPatch = Partial<Pick<TaskInsert, "blockKind" | "blockReason" | "blockHandler" | "resumeTo" | "pauseRequested" | "stopping" | "endUnconfirmed" | "assignedAgentId" | "workflowRunId" | "completedAt" | "currentRevision">>;
type TaskSort = "created_at" | "updated_at" | "priority";
type TaskCreateInput = Pick<TaskInsert, "id"> & {
	projectId: string;
	title: string;
	description?: string | null;
	priority: number;
	createdBy?: string | null;
};

export class TransitionRefusedError extends Error {
	readonly name = "TransitionRefusedError";
	readonly reason: string;
	constructor(reason: string) { super(reason); this.reason = reason; }
}

export class DependencyRefusedError extends Error {
	readonly name = "DependencyRefusedError";
	readonly reason: string;
	constructor(reason: string) { super(reason); this.reason = reason; }
}

export class TaskDeleteRefusedError extends Error {
	readonly name = "TaskDeleteRefusedError";
	readonly reason: string;
	constructor(reason: string) { super(reason); this.reason = reason; }
}

export const TransitionGuard = {
	allows: (from: TaskState, to: TaskState, blockKind?: BlockKind): boolean => canTransition(from, to, blockKind),
};

// Artifact types that count as logs for the retention period (`retention.logSeconds`); every other type uses `retention.artifactSeconds`.
const LOG_ARTIFACT_TYPES = ["log", "check_log"] as const;
const FINAL_TASK_STATUSES = ["ACCEPTED", "REJECTED", "CANCELLED", "FAILED"] as const;
// The statuses of `task_runs` after which nothing runs any more; any other status (or none) is a run that may still be live.
/** The final statuses of a run (task_runs_status, migration 0004); migration 0021 revokes the run's registry tokens when a run reaches one of them. */
export { ENDED_RUN_STATUSES } from "../run-statuses.ts";
import { ENDED_RUN_STATUSES } from "../run-statuses.ts";
/** True only for a task with no run that may still be live: a retention removal never meets a running execution. */
const noLiveRun = (taskId: SQL.Aliased | SQL | typeof tasks.id): SQL =>
	sql`NOT EXISTS (SELECT 1 FROM task_runs live WHERE live.task_id = ${taskId} AND (live.status IS NULL OR live.status NOT IN ('finished','failed','died','cancelled')))`;

// The worktrees of a task a cleanup order still has to remove (database.md "Cleanup on command"): the workspace rows that are not
// cleaned yet, each with the machine of the worker that holds it. A row with no path or no machine has nothing the worker could remove.
// The worktrees of a task a cleanup order still has to remove (database.md "Cleanup on command"): the workspace rows that are not
// cleaned yet, each with the worker row of the machine that holds it (the id the machine's queue is named by, contracts/machine-queue.ts).
// A row with no path, or a worker that never registered a machine, has nothing a worker could remove.
const worktreesToClean = async (db: PostgresJsDatabase<any>, taskId: string): Promise<{ id: string; worktreePath: string; workerId: string }[]> => {
	const rows = await db.select({ id: workspaces.id, worktreePath: workspaces.worktreePath, state: workspaces.state, workerId: workers.id, machineId: workers.machineId })
		.from(workspaces).innerJoin(workers, eq(workers.id, workspaces.workerId)).where(eq(workspaces.taskId, taskId)).orderBy(asc(workspaces.createdAt), asc(workspaces.id));
	return rows.filter((row) => row.state !== "cleaned" && row.worktreePath !== null && row.machineId !== null).map((row) => ({ id: row.id, worktreePath: row.worktreePath!, workerId: row.workerId }));
};

export const taskRepo = (db: PostgresJsDatabase<any>) => ({
	create: async (input: TaskCreateInput, initialRevision: InitialRevision): Promise<Task> => db.transaction(async (tx) => {
		const task = (await tx.insert(tasks).values({
			...input, status: "CREATED", currentRevision: 1, workflowId: ["task", input.id].join("-"), depth: 0,
			originType: "owner", pauseRequested: false, stopping: false, endUnconfirmed: false,
		}).returning())[0]!;
		await tx.insert(taskRevisions).values({ ...initialRevision, taskId: task.id, revisionNumber: 1, changeReason: "initial", authorId: input.createdBy ?? null });
		return task;
	}),
	createStanding: async (input: { id: string; projectId: string; createdBy: string; revisionId: string }): Promise<void> => db.transaction(async tx => {
		await tx.insert(tasks).values({ id: input.id, projectId: input.projectId, createdBy: input.createdBy,
			title: "Standing task", description: "", priority: 0, status: "RUNNING", currentRevision: 1,
			workflowId: ["task", input.id].join("-"), depth: 0, originType: "standing", pauseRequested: false, stopping: false, endUnconfirmed: false });
		await tx.insert(taskRevisions).values({ id: input.revisionId, taskId: input.id, revisionNumber: 1,
			requirements: "", acceptanceCriteria: [], constraints: {}, changeReason: "initial", authorId: input.createdBy });
	}),
	get: async (id: string, { includeDeleted = false, lock = false }: { includeDeleted?: boolean; lock?: boolean } = {}): Promise<Task | undefined> => {
		const query = db.select().from(tasks).where(and(eq(tasks.id, id), ...(includeDeleted ? [] : [isNull(tasks.deletedAt)]))).limit(1);
		return (await (lock ? query.for("no key update") : query))[0];
	},
	/**
	 * The tasks whose block waits for the chief engineer (BLOCKED, handler `chief_engineer`), in id order after `after`: what the
	 * Control Worker's block loop asks `AnswerBlock` about (temporal.md, the `AnswerBlock` row). A deleted task is not asked.
	 */
	blockedForEngineer: async (after: string | null, limit: number): Promise<{ id: string }[]> =>
		db.select({ id: tasks.id }).from(tasks)
			.where(and(eq(tasks.status, "BLOCKED"), eq(tasks.blockHandler, "chief_engineer"), isNull(tasks.deletedAt), ...(after === null ? [] : [gt(tasks.id, after)])))
			.orderBy(asc(tasks.id)).limit(limit),
	// The order and its dry run both read this one function, so the dry run lists what the order will ask the worker to remove.
	cleanupWorktrees: (taskId: string) => worktreesToClean(db, taskId),
	// How many of those worktrees no machine has answered for yet: still `prepared`, `in_use` or `done`. A `cleanup` order is answered when
	// this is zero (every worktree is `cleaned` or `kept`, the two answers of CleanupWorkspace), which the relay's sent sweep reads.
	worktreesUnanswered: async (taskId: string): Promise<number> =>
		(await db.select({ id: workspaces.id }).from(workspaces).innerJoin(workers, eq(workers.id, workspaces.workerId))
			.where(and(eq(workspaces.taskId, taskId), isNotNull(workspaces.worktreePath), isNotNull(workers.machineId), sql`${workspaces.state} NOT IN ('cleaned', 'kept')`))).length,
	// The dry run of a cleanup: those worktrees as plan items (only worktrees: logs, artifacts and execution folders go by retention).
	cleanupItems: async (taskId: string): Promise<{ kind: "worktree"; ref: string; size: number | null }[]> =>
		(await worktreesToClean(db, taskId)).map((tree) => ({ kind: "worktree" as const, ref: tree.id, size: null })),
	// What the retention sweep may remove (database.md "Retention"): artifacts confirmed before the cut of their kind, of a task in a final
	// state with no run that is not ended. A `null` cut leaves that kind out (its period is unset).
	retentionArtifacts: async (cuts: { readonly logBefore: Date | null; readonly artifactBefore: Date | null }): Promise<{ id: string; kind: "log" | "artifact"; storageKey: string; confirmedAt: Date }[]> => {
		const isLog = inArray(taskArtifacts.artifactType, [...LOG_ARTIFACT_TYPES]);
		const age = sql`coalesce(${taskArtifacts.confirmedAt}, ${taskArtifacts.createdAt})`;
		const expired: SQL[] = [];
		if (cuts.logBefore !== null) expired.push(and(isLog, sql`${age} < ${cuts.logBefore.toISOString()}::timestamptz`)!);
		if (cuts.artifactBefore !== null) expired.push(and(sql`NOT coalesce(${isLog}, false)`, sql`${age} < ${cuts.artifactBefore.toISOString()}::timestamptz`)!);
		if (expired.length === 0) return [];
		const rows = await db.select({ id: taskArtifacts.id, type: taskArtifacts.artifactType, storageKey: taskArtifacts.storageKey, at: age.mapWith((value: unknown) => new Date(value as string)) })
			.from(taskArtifacts).innerJoin(tasks, eq(tasks.id, taskArtifacts.taskId))
			.where(and(eq(taskArtifacts.uploadState, "confirmed"), isNull(taskArtifacts.removedAt), isNotNull(taskArtifacts.storageKey), inArray(tasks.status, [...FINAL_TASK_STATUSES]), noLiveRun(tasks.id), or(...expired)))
			.orderBy(asc(taskArtifacts.createdAt), asc(taskArtifacts.id));
		return rows.map((row) => ({ id: row.id, kind: LOG_ARTIFACT_TYPES.includes(row.type as never) ? "log" as const : "artifact" as const, storageKey: row.storageKey!, confirmedAt: row.at }));
	},
	// The ended runs of tasks in a final state whose execution folder may have expired: the folder itself says when the execution ended.
	// The machine of the run (`worker_id`) holds the folder; a run with no machine on record never had one. A run whose folder a machine
	// already reported gone (`execution_folder_gone_at`) is not asked again.
	retentionExecutions: async (before: Date): Promise<{ runId: string; executionId: string; workerId: string }[]> =>
		(await db.select({ runId: taskRuns.id, executionId: taskRuns.executionId, workerId: taskRuns.workerId }).from(taskRuns).innerJoin(tasks, eq(tasks.id, taskRuns.taskId))
			.where(and(isNotNull(taskRuns.executionId), isNotNull(taskRuns.workerId), isNull(taskRuns.executionFolderGoneAt), inArray(taskRuns.status, [...ENDED_RUN_STATUSES]), inArray(tasks.status, [...FINAL_TASK_STATUSES]), noLiveRun(tasks.id), or(isNull(taskRuns.finishedAt), lt(taskRuns.finishedAt, before))))
			.orderBy(asc(taskRuns.createdAt), asc(taskRuns.id))).map((row) => ({ runId: row.runId, executionId: row.executionId!, workerId: row.workerId! })),
	// The machine answered `removed` or `absent` for the folder of this run: it is not asked again.
	markExecutionFolderGone: async (runId: string, at: Date = new Date()): Promise<void> => {
		await db.update(taskRuns).set({ executionFolderGoneAt: at, updatedAt: at, rowVersion: sql`${taskRuns.rowVersion} + 1` }).where(and(eq(taskRuns.id, runId), isNull(taskRuns.executionFolderGoneAt)));
	},
	// The removal mark of an artifact whose file the sweep removed: the row stays with its key and checksum (database.md "Retention").
	markArtifactRemoved: async (id: string, at: Date = new Date()): Promise<boolean> =>
		(await db.update(taskArtifacts).set({ uploadState: "removed", removedAt: at, updatedAt: at, rowVersion: sql`${taskArtifacts.rowVersion} + 1` })
			.where(and(eq(taskArtifacts.id, id), eq(taskArtifacts.uploadState, "confirmed"))).returning({ id: taskArtifacts.id })).length === 1,
	// What the worker answered for the worktree: `cleaned` (removed) or `kept` (it holds unpublished work). Only a worktree not cleaned yet moves.
	markWorktree: async (id: string, state: "cleaned" | "kept", at: Date = new Date()): Promise<void> => {
		await db.update(workspaces).set({ state, ...(state === "cleaned" ? { cleanedAt: at } : {}), updatedAt: at, rowVersion: sql`${workspaces.rowVersion} + 1` }).where(and(eq(workspaces.id, id), sql`${workspaces.state} IS DISTINCT FROM 'cleaned'`));
	},
	list: async ({
		includeDeleted = false, projectId, status, priorityGte, agentId, parentId, createdAfter, createdBefore, updatedAfter,
		awaitingApproval, q, originType, sort = "created_at", direction = "desc",
	}: {
		includeDeleted?: boolean; projectId?: string; status?: TaskState | readonly TaskState[]; priorityGte?: number;
		agentId?: string; parentId?: string; createdAfter?: Date; createdBefore?: Date; updatedAfter?: Date;
		awaitingApproval?: boolean; q?: string; originType?: string; sort?: TaskSort; direction?: "asc" | "desc";
	} = {}): Promise<Task[]> => {
		const conditions: SQL[] = [];
		if (!includeDeleted) conditions.push(isNull(tasks.deletedAt));
		if (projectId !== undefined) conditions.push(eq(tasks.projectId, projectId));
		if (status !== undefined) conditions.push(Array.isArray(status) ? inArray(tasks.status, [...status]) : eq(tasks.status, status as TaskState));
		if (priorityGte !== undefined) conditions.push(gte(tasks.priority, priorityGte));
		if (agentId !== undefined) conditions.push(eq(tasks.assignedAgentId, agentId));
		if (parentId !== undefined) conditions.push(eq(tasks.parentTaskId, parentId));
		if (createdAfter !== undefined) conditions.push(gte(tasks.createdAt, createdAfter));
		if (createdBefore !== undefined) conditions.push(lte(tasks.createdAt, createdBefore));
		if (updatedAfter !== undefined) conditions.push(gte(tasks.updatedAt, updatedAfter));
		if (awaitingApproval === true) conditions.push(eq(tasks.status, "AWAITING_APPROVAL"));
		if (q !== undefined) conditions.push(sql`strpos(lower(coalesce(${tasks.title}, '')), lower(${q}::text)) > 0`);
		if (originType !== undefined) conditions.push(eq(tasks.originType, originType));
		const orderColumn = sort === "updated_at" ? tasks.updatedAt : sort === "priority" ? tasks.priority : tasks.createdAt;
		return db.select().from(tasks).where(and(...conditions)).orderBy(direction === "asc" ? asc(orderColumn) : desc(orderColumn));
	},
	transition: async (id: string, expectedVersion: bigint, to: TaskState, patch: TransitionPatch = {}): Promise<Task | null> => {
		const current = await db.select().from(tasks).where(and(eq(tasks.id, id), isNull(tasks.deletedAt))).limit(1);
		if (!current[0]) return null;
		if (current[0].rowVersion !== expectedVersion) {
			await versionedUpdate({
				subject: ["task", id].join(" "), expectedVersion,
				update: async () => undefined,
				current: async () => (await db.select({ rowVersion: tasks.rowVersion }).from(tasks).where(and(eq(tasks.id, id), isNull(tasks.deletedAt))).limit(1))[0],
			});
			return null;
		}
		const handoff = current[0].status === "BLOCKED" && to === "BLOCKED" && current[0].blockHandler === "chief_engineer" && patch.blockHandler === "owner";
		if (!handoff && !TransitionGuard.allows(current[0].status as TaskState, to, (current[0].blockKind ?? undefined) as BlockKind | undefined)) throw new TransitionRefusedError("illegal task transition");
		const clearBlock = current[0].status === "BLOCKED" && to !== "BLOCKED" ? { blockKind: null, blockHandler: null } : {};
		const clearPause = current[0].status === "PAUSED" && to !== "PAUSED" ? { resumeTo: null } : {};
		return refusing((reason) => new TransitionRefusedError(reason), async () =>
			versionedUpdate({
				subject: ["task", id].join(" "), expectedVersion,
				update: async () => (await db.update(tasks).set({ ...clearBlock, ...clearPause, ...patch, status: to, updatedAt: new Date(), rowVersion: expectedVersion + 1n })
					.where(and(eq(tasks.id, id), eq(tasks.rowVersion, expectedVersion), isNull(tasks.deletedAt))).returning())[0],
				current: async () => (await db.select({ rowVersion: tasks.rowVersion }).from(tasks).where(and(eq(tasks.id, id), isNull(tasks.deletedAt))).limit(1))[0],
			}));
	},
	softDelete: async (id: string, expectedVersion: bigint): Promise<Task | null> =>
		refusing((reason) => new TaskDeleteRefusedError(reason), async () =>
			versionedUpdate({
				subject: ["task", id].join(" "), expectedVersion,
				update: async () => (await db.update(tasks).set({ deletedAt: new Date(), updatedAt: new Date(), rowVersion: expectedVersion + 1n })
					.where(and(eq(tasks.id, id), eq(tasks.rowVersion, expectedVersion), isNull(tasks.deletedAt))).returning())[0],
				current: async () => (await db.select({ rowVersion: tasks.rowVersion }).from(tasks).where(and(eq(tasks.id, id), isNull(tasks.deletedAt))).limit(1))[0],
			})),
	revisions: async (taskId: string): Promise<Revision[]> =>
		db.select().from(taskRevisions).where(eq(taskRevisions.taskId, taskId)).orderBy(asc(taskRevisions.revisionNumber)),
	getRevision: async (taskId: string, revisionNumber: number): Promise<Revision | undefined> =>
		(await db.select().from(taskRevisions).where(and(eq(taskRevisions.taskId, taskId), eq(taskRevisions.revisionNumber, revisionNumber))).limit(1))[0],
	appendRevision: async (taskId: string, input: RevisionInput): Promise<Revision | null> => db.transaction(async (tx) => {
		const task = (await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for("update").limit(1))[0];
		if (!task) return null;
		const revisions = await tx.select({ revisionNumber: taskRevisions.revisionNumber }).from(taskRevisions)
			.where(eq(taskRevisions.taskId, taskId)).orderBy(desc(taskRevisions.revisionNumber)).limit(1);
		const revisionNumber = (revisions[0]?.revisionNumber ?? 0) + 1;
		return (await tx.insert(taskRevisions).values({ ...input, taskId, revisionNumber }).returning())[0]!;
	}),
	dependencies: async (taskId: string, { includeRemoved = false }: { includeRemoved?: boolean } = {}): Promise<Dependency[]> =>
		db.select().from(taskDependencies).where(and(eq(taskDependencies.taskId, taskId), ...(includeRemoved ? [] : [isNull(taskDependencies.removedAt)])))
			.orderBy(asc(taskDependencies.createdAt), asc(taskDependencies.dependsOnTaskId)),
	addDependency: async (taskId: string, dependsOnTaskId: string, dependencyType: "requires_accepted"): Promise<Dependency> =>
		refusing((reason) => new DependencyRefusedError(reason), async () =>
			(await db.insert(taskDependencies).values({ taskId, dependsOnTaskId, dependencyType }).returning())[0]!),
	removeDependency: async (taskId: string, dependsOnTaskId: string, expectedVersion: bigint, removedBy?: string): Promise<Dependency | null> =>
		refusing((reason) => new DependencyRefusedError(reason), async () =>
			versionedUpdate({
				subject: ["task dependency", taskId, dependsOnTaskId].join(" "), expectedVersion,
				update: async () => (await db.update(taskDependencies).set({ removedAt: new Date(), removedBy, updatedAt: new Date(), rowVersion: expectedVersion + 1n })
					.where(and(eq(taskDependencies.taskId, taskId), eq(taskDependencies.dependsOnTaskId, dependsOnTaskId), eq(taskDependencies.rowVersion, expectedVersion), isNull(taskDependencies.removedAt))).returning())[0],
				current: async () => (await db.select({ rowVersion: taskDependencies.rowVersion }).from(taskDependencies)
					.where(and(eq(taskDependencies.taskId, taskId), eq(taskDependencies.dependsOnTaskId, dependsOnTaskId), isNull(taskDependencies.removedAt))).limit(1))[0],
			})),
});

export type TaskRepository = ReturnType<typeof taskRepo>;
