import { randomUUID } from "node:crypto";
import { and, asc, eq, exists, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { deviceSessions } from "../schema/device-sessions.ts";
import { confirmations, idempotencyKeys, outboxEvents, taskDecisions } from "../schema/decisions.ts";
import { taskApprovals } from "../schema/reviews.ts";
import { taskEvents, taskRuns, workspaces } from "../schema/runs.ts";
import { tasks } from "../schema/tasks.ts";

type DecisionInsert = typeof taskDecisions.$inferInsert;
type Decision = typeof taskDecisions.$inferSelect;
type OutboxInsert = typeof outboxEvents.$inferInsert;
type OutboxEvent = typeof outboxEvents.$inferSelect;
type ConfirmationInsert = typeof confirmations.$inferInsert;
type Confirmation = typeof confirmations.$inferSelect;
type IdempotencyKeyInsert = typeof idempotencyKeys.$inferInsert;
type IdempotencyKey = typeof idempotencyKeys.$inferSelect;

export const decisionRepo = (db: PostgresJsDatabase<any>) => ({
	// Serialize requests for the same principal/key across the decision and confirmation tables.
	lockKey: async (principal: string, key: string): Promise<void> => {
		await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${principal}::text || ':' || ${key}::text, 0))`);
	},
	tryLockKey: async (principal: string, key: string): Promise<boolean> =>
		(await db.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${principal}::text || ':' || ${key}::text, 0)) as locked`))[0]!.locked,
	record: async (input: { decision: DecisionInsert; outbox: OutboxInsert }): Promise<{ decision: Decision; outbox: OutboxEvent }> =>
		db.transaction(async (tx) => {
			return decisionRepo(tx).insertPair(input);
		}),
	insertPair: async (input: { decision: DecisionInsert; outbox: OutboxInsert }): Promise<{ decision: Decision; outbox: OutboxEvent }> => {
		const outbox = (await db.insert(outboxEvents).values(input.outbox).returning())[0]!;
		const decision = (await db.insert(taskDecisions).values(input.decision).returning())[0]!;
		return { decision, outbox };
	},
	get: async (id: string): Promise<Decision | undefined> => (await db.select().from(taskDecisions).where(eq(taskDecisions.id, id)).limit(1))[0],
	byActorKey: async (actorId: string, idempotencyKey: string): Promise<Decision | undefined> =>
		(await db.select().from(taskDecisions).where(and(eq(taskDecisions.actorId, actorId), eq(taskDecisions.idempotencyKey, idempotencyKey))).limit(1))[0],
	byEngineerKey: async (engineerRunId: string, idempotencyKey: string): Promise<Decision | undefined> =>
		(await db.select().from(taskDecisions).where(and(eq(taskDecisions.engineerRunId, engineerRunId), eq(taskDecisions.idempotencyKey, idempotencyKey))).limit(1))[0],
	listForTask: async (taskId: string): Promise<Decision[]> => db.select().from(taskDecisions).where(eq(taskDecisions.taskId, taskId)).orderBy(asc(taskDecisions.recordedAt), asc(taskDecisions.id)),
	// First outcome wins: the row changes only while the decision is unresolved (recorded or delivering), so a repeat
	// or a late contradicting call writes nothing and gets null. Writes only the four columns af_control may change
	// (plus updated_at and row_version); the state transitions are checked by the database triggers.
	resolveOutcome: async (id: string, outcome: { deliveryState: "applied" | "refused"; refusalReason: string | null }): Promise<Decision | null> =>
		(await db.update(taskDecisions).set({
			deliveryState: outcome.deliveryState, refusalReason: outcome.refusalReason,
			deliveredAt: sql`coalesce(${taskDecisions.deliveredAt}, now())`, resolvedAt: sql`now()`,
			updatedAt: sql`now()`, rowVersion: sql`${taskDecisions.rowVersion} + 1`,
		}).where(and(eq(taskDecisions.id, id), or(eq(taskDecisions.deliveryState, "recorded"), eq(taskDecisions.deliveryState, "delivering")))).returning())[0] ?? null,
	updateDelivery: async (id: string, patch: Pick<DecisionInsert, "deliveryState" | "refusalReason" | "deliveredAt" | "resolvedAt">, from: readonly NonNullable<Decision["deliveryState"]>[]): Promise<Decision | null> =>
		(await db.update(taskDecisions).set({ ...patch, updatedAt: sql`now()`, rowVersion: sql`${taskDecisions.rowVersion} + 1` }).where(and(eq(taskDecisions.id, id), inArray(taskDecisions.deliveryState, [...from]))).returning())[0] ?? null,
});

const finishOutbox = async (db: PostgresJsDatabase<any>, id: string, owner: string, patch: { [K in keyof OutboxInsert]?: OutboxInsert[K] | SQL }): Promise<boolean> =>
	(await db.update(outboxEvents).set({ ...patch, leaseOwner: null, leaseUntil: null, updatedAt: sql`now()`, rowVersion: sql`${outboxEvents.rowVersion} + 1` })
		.where(and(eq(outboxEvents.id, id), eq(outboxEvents.leaseOwner, owner), eq(outboxEvents.state, "pending"))).returning({ id: outboxEvents.id })).length === 1;

export type OutboxRepository = ReturnType<typeof outboxRepo>;

export const outboxRepo = (db: PostgresJsDatabase<any>) => ({
	create: async (input: OutboxInsert): Promise<OutboxEvent> => (await db.insert(outboxEvents).values(input).returning())[0]!,
	/**
	 * The one way a new task gets its workflow (temporal.md): a `start_workflow` row the relay turns into a TaskWorkflow. Every site
	 * that inserts a task row calls it in the same transaction as the insert (API, conversation message, CreateChildTasks).
	 * A second call for the same task is a no-op (unique index outbox_start_workflow), so a replay adds no second row.
	 */
	queueStart: async (taskId: string): Promise<void> => {
		await db.insert(outboxEvents).values({ id: randomUUID(), taskId, kind: "start_workflow", state: "pending", attempts: 0, payload: { task_id: taskId } }).onConflictDoNothing();
	},
	get: async (id: string): Promise<OutboxEvent | undefined> => (await db.select().from(outboxEvents).where(eq(outboxEvents.id, id)).limit(1))[0],
	// Lease (database.md: the relay claims a row with `for update skip locked`). One statement picks the oldest due `pending`
		// rows nobody holds (no lease, or a lease that ran out: a relay that died midway) and stamps them with this owner. Only
		// the columns af_control may write are set, and every time comes from the database clock. `attempts` counts claims.
		// Per-task order (temporal.md "Delivery order"): a row with a task is claimable only while no older row of that task
		// (smaller `seq`) is still `pending`, leased or not, or `failed`. `sent` and `done` rows do not block. A leased older row is
		// still `pending` for every other transaction until its relay commits the mark, so a second relay cannot overtake it. The
		// check sees the states as they were before this statement, so one claim takes at most one row per task.
		claim: async (input: { owner: string; leaseSeconds: number; limit: number }): Promise<OutboxEvent[]> => {
			const due = db.select({ id: outboxEvents.id }).from(outboxEvents).where(and(
				eq(outboxEvents.state, "pending"),
				or(isNull(outboxEvents.nextAttemptAt), sql`${outboxEvents.nextAttemptAt} <= now()`),
				or(isNull(outboxEvents.leaseUntil), sql`${outboxEvents.leaseUntil} <= now()`),
				or(isNull(outboxEvents.taskId), sql`not exists (select 1 from outbox_events older where older.task_id = ${outboxEvents.taskId} and older.seq < ${outboxEvents.seq} and older.state in ('pending', 'failed'))`),
			)).orderBy(asc(outboxEvents.seq)).limit(input.limit).for("update", { skipLocked: true });
			const rows = await db.update(outboxEvents).set({
				leaseOwner: input.owner, leaseUntil: sql`now() + make_interval(secs => ${input.leaseSeconds}::double precision)`,
				attempts: sql`coalesce(${outboxEvents.attempts}, 0) + 1`, updatedAt: sql`now()`, rowVersion: sql`${outboxEvents.rowVersion} + 1`,
			}).where(inArray(outboxEvents.id, due)).returning();
			return rows.sort((a, b) => (a.seq! < b.seq! ? -1 : a.seq! > b.seq! ? 1 : 0));
		},
		// Extends a lease still held by `owner`; false means it ran out or went to another relay.
		extend: async (id: string, owner: string, leaseSeconds: number): Promise<boolean> =>
			(await db.update(outboxEvents).set({ leaseUntil: sql`now() + make_interval(secs => ${leaseSeconds}::double precision)`, updatedAt: sql`now()`, rowVersion: sql`${outboxEvents.rowVersion} + 1` })
				.where(and(eq(outboxEvents.id, id), eq(outboxEvents.leaseOwner, owner), eq(outboxEvents.state, "pending"), sql`${outboxEvents.leaseUntil} > now()`)).returning({ id: outboxEvents.id })).length === 1,
		// The ends of a claimed row. Each writes only while `owner` is still the lease owner of a `pending` row, and clears the
		// lease; false means another relay took the row over, whose repeat is harmless (the Update id is stable per decision).
		// `sent` is not final (temporal.md "Sent and done"): the sent sweep (listSent, closeSent) closes the row later.
		markSent: async (id: string, owner: string): Promise<boolean> => finishOutbox(db, id, owner, { state: "sent", lastError: null }),
		markDone: async (id: string, owner: string): Promise<boolean> => finishOutbox(db, id, owner, { state: "done", doneAt: sql`now()`, lastError: null }),
		markFailed: async (id: string, owner: string, error: string): Promise<boolean> => finishOutbox(db, id, owner, { state: "failed", lastError: error }),
		// A retryable failure: the row stays `pending`, the lease is dropped, and the row is due again after `retryAfterSeconds`.
		// `refundAttempt`: the claim that was just released is given back (attempts - 1, never below 0), because the delivery's outcome is unknown
		// (deadline, transport failure): it must not count toward relay.maxAttempts (temporal.md "Retry limit").
		release: async (id: string, owner: string, error: string, retryAfterSeconds: number, options: { readonly refundAttempt?: boolean } = {}): Promise<boolean> =>
			finishOutbox(db, id, owner, {
				lastError: error, nextAttemptAt: sql`now() + make_interval(secs => ${retryAfterSeconds}::double precision)`,
				...(options.refundAttempt ? { attempts: sql`greatest(coalesce(${outboxEvents.attempts}, 0) - 1, 0)` } : {}),
			}),
		// The sent sweep. `sent` rows whose check time has come, oldest first; the relay closes a row once PostgreSQL shows its effect.
		listSent: async (limit: number): Promise<OutboxEvent[]> =>
			db.select().from(outboxEvents).where(and(eq(outboxEvents.state, "sent"), or(isNull(outboxEvents.nextAttemptAt), sql`${outboxEvents.nextAttemptAt} <= now()`))).orderBy(asc(outboxEvents.seq)).limit(limit),
		// `sent` -> `done` (no lease involved: a `sent` row is held by nobody). False when the row is not `sent` any more.
		closeSent: async (id: string): Promise<boolean> =>
			(await db.update(outboxEvents).set({ state: "done", doneAt: sql`now()`, nextAttemptAt: null, updatedAt: sql`now()`, rowVersion: sql`${outboxEvents.rowVersion} + 1` })
				.where(and(eq(outboxEvents.id, id), eq(outboxEvents.state, "sent"))).returning({ id: outboxEvents.id })).length === 1,
		// The effect of a `sent` row is not visible yet: look again after `seconds`; the row is not delivered again. The look counts
		// as an attempt (attempts + 1, like a claim), so the looks are bounded by relay.maxAttempts (failSent below).
		recheckSent: async (id: string, seconds: number): Promise<boolean> =>
			(await db.update(outboxEvents).set({ attempts: sql`coalesce(${outboxEvents.attempts}, 0) + 1`, nextAttemptAt: sql`now() + make_interval(secs => ${seconds}::double precision)`, updatedAt: sql`now()`, rowVersion: sql`${outboxEvents.rowVersion} + 1` })
				.where(and(eq(outboxEvents.id, id), eq(outboxEvents.state, "sent"))).returning({ id: outboxEvents.id })).length === 1,
		// `sent` -> `failed`: the effect never showed within the attempts allowed. No lease involved. False when the row is not `sent` any more.
		failSent: async (id: string, error: string): Promise<boolean> =>
			(await db.update(outboxEvents).set({ state: "failed", lastError: error, nextAttemptAt: null, updatedAt: sql`now()`, rowVersion: sql`${outboxEvents.rowVersion} + 1` })
				.where(and(eq(outboxEvents.id, id), eq(outboxEvents.state, "sent"))).returning({ id: outboxEvents.id })).length === 1,
		listPending: async (limit?: number): Promise<OutboxEvent[]> => {
		const query = db.select().from(outboxEvents).where(and(or(eq(outboxEvents.state, "pending"), eq(outboxEvents.state, "sent")), or(isNull(outboxEvents.nextAttemptAt), sql`${outboxEvents.nextAttemptAt} <= now()`))).orderBy(asc(outboxEvents.seq));
		return limit === undefined ? query : query.limit(limit);
	},
});

export const confirmationRepo = (db: PostgresJsDatabase<any>) => ({
	create: async (input: ConfirmationInsert): Promise<Confirmation> => (await db.insert(confirmations).values(input).returning())[0]!,
	get: async (id: string): Promise<Confirmation | undefined> => (await db.select().from(confirmations).where(eq(confirmations.id, id)).limit(1))[0],
	consume: async (input: { id: string; actorId: string; channel: string; deviceSessionId: string | null; operation: string; targetType: string; targetId: string; requestHash: string; now: Date; decisionId?: string }): Promise<Confirmation | null> =>
		(await db.update(confirmations).set({ usedAt: input.now, decisionId: input.decisionId ?? null, updatedAt: sql`now()`, rowVersion: sql`${confirmations.rowVersion} + 1` }).where(and(
			eq(confirmations.id, input.id), eq(confirmations.actorId, input.actorId), eq(confirmations.channel, input.channel),
			eq(confirmations.operation, input.operation), eq(confirmations.targetType, input.targetType), eq(confirmations.targetId, input.targetId),
			eq(confirmations.requestHash, input.requestHash), isNull(confirmations.usedAt), gt(confirmations.expiresAt, input.now),
			input.deviceSessionId === null ? isNull(confirmations.deviceSessionId) : and(
				eq(confirmations.deviceSessionId, input.deviceSessionId), exists(db.select({ id: deviceSessions.id }).from(deviceSessions).where(and(
					eq(deviceSessions.id, input.deviceSessionId), isNull(deviceSessions.revokedAt), or(isNull(deviceSessions.expiresAt), gt(deviceSessions.expiresAt, input.now)),
				))),
			),
		)).returning())[0] ?? null,
});

export const idempotencyKeyRepo = (db: PostgresJsDatabase<any>) => ({
	claim: async (input: IdempotencyKeyInsert): Promise<{ row: IdempotencyKey; replayed: boolean }> => {
		const inserted = await db.insert(idempotencyKeys).values(input).onConflictDoNothing().returning();
		if (inserted[0]) return { row: inserted[0], replayed: false };
		const row = (await db.select().from(idempotencyKeys).where(and(eq(idempotencyKeys.actorId, input.actorId!), eq(idempotencyKeys.key, input.key!))).limit(1))[0]!;
		return { row, replayed: true };
	},
	get: async (actorId: string, key: string): Promise<IdempotencyKey | undefined> =>
		(await db.select().from(idempotencyKeys).where(and(eq(idempotencyKeys.actorId, actorId), eq(idempotencyKeys.key, key))).limit(1))[0],
	complete: async (actorId: string, key: string, responseStatus: number, responseBody: unknown): Promise<IdempotencyKey | null> =>
		(await db.update(idempotencyKeys).set({ responseStatus, responseBody, state: "done", updatedAt: sql`now()`, rowVersion: sql`${idempotencyKeys.rowVersion} + 1` }).where(and(eq(idempotencyKeys.actorId, actorId), eq(idempotencyKeys.key, key))).returning())[0] ?? null,
});

export type DecisionRepository = ReturnType<typeof decisionRepo>;

/** The columns of a task's row the workflow owns (temporal.md "The task row follows the workflow"): the same names af_control may update. */
export interface TaskProjection {
	status: string;
	currentRevision: number;
	blockKind: string | null;
	blockReason: string | null;
	blockHandler: string | null;
	resumeTo: string | null;
	pauseRequested: boolean;
	stopping: boolean;
	endUnconfirmed: boolean;
	assignedAgentId: string | null;
	/** Set (to now) when the projected status is final. */
	completed: boolean;
}

/**
 * A write of the task row: `to` is the projection the event brings, `expect` the projection the writer made its decision against (the
 * workflow's memory before the change). The write is conditional on the row still showing `expect` (see `projectTask`).
 */
export interface ProjectionWrite {
	readonly to: TaskProjection;
	readonly expect: TaskProjection;
}

/**
 * A side row a transition brings with it, written in the event's transaction like the projection. `pullRequest`: the pull request the
 * transition `published` opened for the task's branch (recorded on the workspace of the implementer run that made the commits).
 */
export type TransitionEffect =
	| { readonly kind: "pullRequest"; readonly branch: string; readonly url: string }
	// The acceptance of the owner's decision `decisionId`: the `task_approvals` row naming the latest review of the task, written before the
	// projection in the same transaction, because the status change to ACCEPTED is refused without it (migration 0029, tasks_review_evidence).
	| { readonly kind: "approval"; readonly decisionId: string };

/**
 * The acceptance has no review to rely on, or the one it relies on no longer counts (not the latest round, not a pass, not independent). The
 * database refused the evidence; the same call meets the same rows, so a repeat cannot cure it (the workflow lists it among the data conflicts).
 */
export class ApprovalEvidenceMissing extends Error {
	readonly taskId: string;
	constructor(taskId: string, reason: string) {
		super(["task", taskId, "has no review to accept on:", reason].join(" "));
		this.taskId = taskId;
		this.name = "ApprovalEvidenceMissing";
	}
}

export interface PersistOptions {
	/** A stored row under the same key wins whatever its content (routing and registry fail-open keys: a concurrent twin's row is the answer). */
	adoptStored?: boolean;
	/** Written in the same transaction as the event, whether the event is new or a replay (a replay with the same value changes nothing). */
	effect?: TransitionEffect;
}

// The URL goes on the newest implementer workspace of the task on the effect's branch. A row that already holds another URL is a conflict:
// the throw rolls the transaction back, the event with it. No such row is a defect too (every run has a worktree, workspacePolicy is
// always `worktree`), so it raises as well rather than dropping the URL.
const applyEffect = async (tx: PostgresJsDatabase<any>, taskId: string, effect: Extract<TransitionEffect, { kind: "pullRequest" }>): Promise<void> => {
	const implementerRun = tx.select({ one: sql`1` }).from(taskRuns).where(and(eq(taskRuns.workspaceId, workspaces.id), eq(taskRuns.role, "implementer")));
	const [row] = await tx.select({ id: workspaces.id, url: workspaces.pullRequestUrl }).from(workspaces)
		.where(and(eq(workspaces.taskId, taskId), eq(workspaces.branch, effect.branch), exists(implementerRun)))
		.orderBy(sql`${workspaces.createdAt} desc`, sql`${workspaces.id} desc`).limit(1).for("update");
	if (!row) throw new Error(["task", taskId, "- no implementer workspace on", effect.branch, "to record the pull request", effect.url, "on"].join(" "));
	if (row.url === effect.url) return;
	if (row.url !== null) throw new Error(["task", taskId, "- workspace", row.id, "already records the pull request", row.url, "- not", effect.url].join(" "));
	await tx.update(workspaces).set({ pullRequestUrl: effect.url, updatedAt: sql`now()`, rowVersion: sql`${workspaces.rowVersion} + 1` }).where(eq(workspaces.id, row.id));
};

// The pg error code of a driver error, which drizzle wraps in its own: on the error or on its cause.
const pgCode = (error: unknown): string | undefined => [error, (error as { cause?: unknown } | null)?.cause].map((e) => (e as { code?: string } | null)?.code).find((code) => code !== undefined);
const pgMessage = (error: unknown): string => String((error as { cause?: { message?: string } } | null)?.cause?.message ?? (error as Error).message);

// The acceptance row of an owner's `approve` decision: it names the review of the task's latest round (the database's own definition,
// af_0029_latest_review) and the same function judges it at the insert and again at the status change. A repeat finds the row and writes nothing.
// A raise of the database (no review, one that does not count) becomes ApprovalEvidenceMissing, not an infrastructure failure.
const applyApproval = async (tx: PostgresJsDatabase<any>, taskId: string, decisionId: string): Promise<void> => {
	const existing = await tx.select({ id: taskApprovals.id }).from(taskApprovals).where(and(eq(taskApprovals.taskId, taskId), eq(taskApprovals.decisionId, decisionId))).limit(1);
	if (existing.length > 0) return;
	const decision = (await tx.select().from(taskDecisions).where(eq(taskDecisions.id, decisionId)).limit(1))[0];
	if (!decision || decision.taskId !== taskId || decision.kind !== "approve") throw new ApprovalEvidenceMissing(taskId, ["decision", decisionId, "is not an approval of the task"].join(" "));
	// A generation task is accepted by the owner on its files, with no review (database.md "Task kind"); a code task relies on the review of its latest round.
	const generation = (await tx.select({ kind: tasks.kind }).from(tasks).where(eq(tasks.id, taskId)).limit(1))[0]?.kind === "generation";
	const latest = generation ? null : (await tx.execute<{ id: string | null }>(sql`select af_0029_latest_review(${taskId}::uuid) as id`))[0]?.id ?? null;
	if (latest === null && !generation) throw new ApprovalEvidenceMissing(taskId, "the task has no review");
	try {
		await tx.insert(taskApprovals).values({
			id: randomUUID(), taskId, revisionNumber: decision.revisionNumber, approvalType: "manual", decision: "accept", decisionId, actorId: decision.actorId, reviewId: latest,
		}).onConflictDoNothing({ target: [taskApprovals.taskId, taskApprovals.decisionId] });
	} catch (error) {
		if (pgCode(error) === "P0001" || pgCode(error) === "23514") throw new ApprovalEvidenceMissing(taskId, pgMessage(error));
		throw error;
	}
};

// Key-sorted JSON of a value after a JSON round trip: what jsonb stores (it reorders keys), so the same payload compares equal either side.
const canonical = (value: unknown): string => {
	const walk = (v: unknown): unknown => Array.isArray(v) ? v.map(walk)
		: v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, walk((v as Record<string, unknown>)[k])])) : v;
	return JSON.stringify(walk(JSON.parse(JSON.stringify(value ?? null))));
};

// Same event: the columns that say what happened. Not the id (a retry may carry another) and not the correlation id (a request's, not the event's).
const sameEvent = (stored: typeof taskEvents.$inferSelect, event: typeof taskEvents.$inferInsert): boolean =>
	stored.eventType === event.eventType && (stored.runId ?? null) === (event.runId ?? null) && stored.actorType === event.actorType
	&& (stored.actorId ?? null) === (event.actorId ?? null) && canonical(stored.payload) === canonical(event.payload);

export const taskEventRepo = (db: PostgresJsDatabase<any>, hooks: ProjectionHooks = {}) => ({
	// The stored event of a (task, key) pair, if any: how a replay recognises an effect its first run already committed (D28).
	byDedupeKey: async (taskId: string, dedupeKey: string): Promise<typeof taskEvents.$inferSelect | undefined> =>
		(await db.select().from(taskEvents).where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.dedupeKey, dedupeKey))).limit(1))[0],
	// With `projection` the task's row is brought to `projection.to` in the same transaction as the event, only when the event is new
	// (a replayed event already committed its projection), and only while the row still shows `projection.expect`: a row that moved
	// raises StaleProjection and the transaction (the event with it) rolls back. The status change is checked by the af_task_guard
	// trigger, the activity writes no transition row.
	// An event is identified by (task_id, dedupe_key): a repeat of the same key is the same event and returns the stored row. The id the
	// workflow supplies is derived from that key (workflows/stable-id.ts), so an id that already belongs to another event is a defect
	// of the caller: the conflict is only absorbed on (task_id, dedupe_key), a primary-key clash raises its unique violation.
	// A repeat is the same event only when its content is the same (type, run, actor, payload): a stored row of another content under the
	// key is two writers sharing one key, and returning it would drop the second event silently (and its projection with it), so it raises
	// DedupeKeyConflict. `adoptStored` is for the callers whose key deliberately lets a concurrent twin's row win (routing, registry fail-open).
	persist: async (event: typeof taskEvents.$inferInsert & { taskId: string; dedupeKey: string }, projection?: ProjectionWrite, options: PersistOptions = {}): Promise<typeof taskEvents.$inferSelect> => db.transaction(async (tx) => {
		const inserted = (await tx.insert(taskEvents).values(event).onConflictDoNothing({ target: [taskEvents.taskId, taskEvents.dedupeKey] }).returning())[0];
		// An approval's row goes first: the status change to ACCEPTED is refused without it. A pull request's URL goes after the projection.
		const applyEffects = async (after: boolean): Promise<void> => {
			const effect = options.effect;
			if (effect === undefined) return;
			if (effect.kind === "approval") { if (!after) await applyApproval(tx, event.taskId, effect.decisionId); } else if (after) await applyEffect(tx, event.taskId, effect);
		};
		if (inserted) {
			await applyEffects(false);
			if (projection) await projectTask(tx, event.taskId, projection, hooks);
			await applyEffects(true);
			return inserted;
		}
		const stored = (await tx.select().from(taskEvents).where(and(eq(taskEvents.taskId, event.taskId), eq(taskEvents.dedupeKey, event.dedupeKey))).limit(1))[0]!;
		if (options.adoptStored !== true && !sameEvent(stored, event)) throw new DedupeKeyConflict(event.taskId, event.dedupeKey);
		await applyEffects(false);
		await applyEffects(true);
		return stored;
	}),
	stream: async ({ below, after, limit, taskId, runId, type }: { below: string; after?: { commitXid: string; seq: bigint }; limit?: number; taskId?: string; runId?: string; type?: string }) => {
		const conditions = [sql`${taskEvents.commitXid} < ${below}::xid8`];
		if (after) conditions.push(or(gt(taskEvents.commitXid, sql`${after.commitXid}::xid8`), and(eq(taskEvents.commitXid, sql`${after.commitXid}::xid8`), gt(taskEvents.seq, after.seq)))!);
		if (taskId !== undefined) conditions.push(eq(taskEvents.taskId, taskId));
		if (runId !== undefined) conditions.push(eq(taskEvents.runId, runId));
		if (type !== undefined) conditions.push(eq(taskEvents.eventType, type));
		const query = db.select().from(taskEvents).where(and(...conditions)).orderBy(asc(taskEvents.commitXid), asc(taskEvents.seq));
		return limit === undefined ? query : query.limit(limit);
	},
});

export type TaskEventWriter = Pick<ReturnType<typeof taskEventRepo>, "persist">;

/**
 * The task row's version moved under the projection writer twice, or a workflow-owned column of the row changed between the two reads: the
 * projection in hand is stale. A plain (retryable) error on purpose: the transaction rolls back (the event with it), the activity retries and
 * the next run reads the newer row (database.md "Optimistic check", temporal.md PersistTaskEvent).
 */
export class TaskRowConflictError extends Error {
	readonly taskId: string;
	constructor(taskId: string) {
		super(["task", taskId, "row_version conflict"].join(" "));
		this.taskId = taskId;
		this.name = "TaskRowConflictError";
	}
}

/**
 * The row of the task no longer shows the projection the writer decided against (`expect`) and is not already at the projection to write:
 * another writer moved a workflow-owned column. Never retried (its name is in the workflow's non-retryable list): the same call would meet
 * the same row, and writing over a newer status is never allowed. The transaction rolls back, so neither the event nor the row changes.
 * The workflow answers a decision with an Update failure and parks a lifecycle step in BLOCKED recovery (temporal.md "Operations").
 */
export class StaleProjection extends Error {
	readonly taskId: string;
	constructor(taskId: string) {
		super(["task", taskId, "row moved since the projection was decided"].join(" "));
		this.taskId = taskId;
		this.name = "StaleProjection";
	}
}

/**
 * A second event under a (task_id, dedupe_key) that already holds an event of another content: two writers share one key (the class of
 * defect `decision-recorded:` was introduced to avoid). Never retried (the same call meets the same row) and never absorbed: the task
 * answers a decision with refusal `dedupe_conflict` and a lifecycle step with the owner notice (temporal.md "Operations").
 */
export class DedupeKeyConflict extends Error {
	readonly taskId: string;
	readonly dedupeKey: string;
	constructor(taskId: string, dedupeKey: string) {
		super(["task", taskId, "event key", dedupeKey, "already holds an event of another content"].join(" "));
		this.taskId = taskId;
		this.dedupeKey = dedupeKey;
		this.name = "DedupeKeyConflict";
	}
}

/** Test seam: runs between the row read and the guarded update of one attempt (attempt counts from 1). Production passes none. */
export interface ProjectionHooks {
	afterRead?: (attempt: number) => Promise<void>;
}

/** Attempts of the optimistic check: the first and one re-read (database.md "Optimistic check": "re-reads and retries once"). */
const PROJECTION_ATTEMPTS = 2;

/** The workflow-owned columns of a row or of a projection, in one fixed order (the same ten names af_control may update). */
type OwnedColumns = { [K in keyof Omit<TaskProjection, "completed">]: TaskProjection[K] | null };
const ownedColumns = (c: OwnedColumns) => [c.status, c.currentRevision, c.blockKind, c.blockReason, c.blockHandler, c.resumeTo, c.pauseRequested, c.stopping, c.endUnconfirmed, c.assignedAgentId];
const sameOwned = (a: OwnedColumns, b: OwnedColumns): boolean => {
	const left = ownedColumns(a);
	const right = ownedColumns(b);
	return left.every((value, index) => value === right[index]);
};

// Conditional on the version the writer decided against, in two layers. (1) `expect`: a row whose owned columns are neither `expect` nor
// already `to` was moved by someone else, and writing over it is never allowed: StaleProjection, not retried, nothing written. This holds
// across transactions and activity retries, because the baseline travels with the call and is never re-read from the row.
// (2) Optimistic: no row lock, the update carries `row_version = $read`; zero rows is a conflict (under READ COMMITTED a concurrent writer's
// commit makes the predicate fail), the re-read repeats layer (1), and a writer outside the owned columns that keeps winning gives a retryable
// TaskRowConflictError.
const projectTask = async (tx: PostgresJsDatabase<any>, taskId: string, { to: p, expect }: ProjectionWrite, hooks: ProjectionHooks = {}): Promise<void> => {
	for (let attempt = 1; attempt <= PROJECTION_ATTEMPTS; attempt++) {
		const row = (await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
		if (!row) throw new Error(["task", taskId, "not found"].join(" "));
		if (sameOwned(row, p)) return;
		if (!sameOwned(row, expect)) throw new StaleProjection(taskId);
		await hooks.afterRead?.(attempt);
		const updated = await tx.update(tasks).set({
			status: p.status, currentRevision: p.currentRevision, blockKind: p.blockKind, blockReason: p.blockReason, blockHandler: p.blockHandler, resumeTo: p.resumeTo,
			pauseRequested: p.pauseRequested, stopping: p.stopping, endUnconfirmed: p.endUnconfirmed, assignedAgentId: p.assignedAgentId,
			...(p.completed && row.completedAt === null ? { completedAt: sql`now()` } : {}),
			updatedAt: sql`now()`, rowVersion: sql`${tasks.rowVersion} + 1`,
		}).where(and(eq(tasks.id, taskId), eq(tasks.rowVersion, row.rowVersion))).returning({ id: tasks.id });
		if (updated.length > 0) return;
	}
	throw new TaskRowConflictError(taskId);
};
