import { and, eq, gt, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { workers } from "../schema/workers.ts";
import { auditRepo, type AuditInput } from "./audit.ts";
import { versionedUpdate } from "./errors.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type WorkerInsert = typeof workers.$inferInsert;
type Worker = typeof workers.$inferSelect;
type RegisterWorker = Pick<WorkerInsert, "id" | "machineId" | "name" | "platform" | "capabilities" | "version" | "contractVersion" | "status" | "concurrencyLimit" | "certificateId"> & { machineId: string };
type NewWorker = Pick<WorkerInsert, "id" | "name" | "platform" | "status" | "concurrencyLimit" | "certificateId" | "joinCreatedBy">;
export type JoinCode = { hash: string; expiresAt: Date; createdBy: string };

export type MachineRefusal = "machine_mismatch" | "machine_conflict" | "queue_isolation_required" | "certificate_conflict";
export class MachineRegistrationRefused extends Error {
	readonly code: MachineRefusal;
	constructor(code: MachineRefusal) { super(code); this.name = "MachineRegistrationRefused"; this.code = code; }
}
type WorkerPatch = Partial<Omit<WorkerInsert, "id" | "machineId" | "createdAt" | "rowVersion">>;

export const workerRepo = (db: PostgresJsDatabase<any>) => ({
	list: async ({ status, platform }: { status?: string; platform?: string } = {}): Promise<Worker[]> => {
		const conditions: SQL[] = [];
		if (status !== undefined) conditions.push(eq(workers.status, status));
		if (platform !== undefined) conditions.push(eq(workers.platform, platform));
		return db.select().from(workers).where(and(...conditions)).orderBy(workers.name);
	},
	get: async (id: string): Promise<Worker | undefined> => (await db.select().from(workers).where(eq(workers.id, id)).limit(1))[0],
	// Registration updates the worker row the token was issued for and binds it to its machine. It never inserts a row (the
		// old upsert by machine_id could leave one machine with two rows). Null when no worker has that id.
		// The machine invariants (one machine per worker, one worker per machine, one machine in all until the queue gateway, T26/D28)
		// hold in the write itself: an advisory transaction lock serializes registrations, the checks run after the lock under the
		// same statement snapshot rules, and the UPDATE carries `machine_id IS NULL OR machine_id = $machine`. A refusal throws
		// MachineRegistrationRefused. Called outside a transaction it opens one, so the lock always covers the checks and the write.
		register: async (input: RegisterWorker, options: { allowSecondMachine?: boolean } = {}): Promise<Worker | null> => db.transaction(async (tx) => {
			await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"factory:workers:machine-binding"}, 0))`);
			const own = (await tx.select().from(workers).where(eq(workers.id, input.id)).limit(1))[0];
			if (!own) return null;
			if (own.machineId !== null && own.machineId !== input.machineId) throw new MachineRegistrationRefused("machine_mismatch");
			if ((await tx.select({ id: workers.id }).from(workers).where(and(eq(workers.machineId, input.machineId), ne(workers.id, input.id))).limit(1))[0]) {
				throw new MachineRegistrationRefused("machine_conflict");
			}
			if (own.machineId === null && !options.allowSecondMachine
				&& (await tx.select({ id: workers.id }).from(workers).where(and(isNotNull(workers.machineId), ne(workers.id, input.id))).limit(1))[0]) {
				throw new MachineRegistrationRefused("queue_isolation_required");
			}
			// One certificate is one machine: an id another worker row holds is refused (the column is unique too, this names the refusal).
			if (input.certificateId != null
				&& (await tx.select({ id: workers.id }).from(workers).where(and(eq(workers.certificateId, input.certificateId), ne(workers.id, input.id))).limit(1))[0]) {
				throw new MachineRegistrationRefused("certificate_conflict");
			}
			const updated = (await tx.update(workers).set({
				machineId: input.machineId,
				...(input.certificateId == null ? {} : { certificateId: input.certificateId }),
				name: input.name, platform: input.platform, capabilities: input.capabilities, version: input.version, contractVersion: input.contractVersion, status: input.status,
				...(input.concurrencyLimit === undefined ? {} : { concurrencyLimit: input.concurrencyLimit }),
				lastSeenAt: new Date(), updatedAt: new Date(), rowVersion: sql`${workers.rowVersion} + 1`,
			}).where(and(eq(workers.id, input.id), or(isNull(workers.machineId), eq(workers.machineId, input.machineId)))).returning())[0];
			if (!updated) throw new MachineRegistrationRefused("machine_mismatch");
			return updated;
		}),
	// The row of a machine that is added before it exists (`raf factory machine add`, and the server's own worker): no machine yet, and the
	// registration that binds one is the only writer of `machine_id`. Disabled until then unless the caller says otherwise.
	create: async (input: NewWorker): Promise<Worker> => (await db.insert(workers).values({ ...input, status: input.status ?? "disabled" }).returning())[0]!,
	byName: async (name: string): Promise<Worker | undefined> => (await db.select().from(workers).where(eq(workers.name, name)).orderBy(workers.createdAt, workers.id).limit(1))[0],
	byCertificateId: async (certificateId: string): Promise<Worker | undefined> => (await db.select().from(workers).where(eq(workers.certificateId, certificateId)).limit(1))[0],
	// Gives an unbound worker a new join code, in place of the one it had (a code that was not used is simply replaced; a used one is cleared).
	// Null for a worker that is bound to a machine: its way in is its token, never a code.
	issueJoinCode: async (id: string, code: JoinCode): Promise<Worker | null> =>
		(await db.update(workers).set({ joinCodeHash: code.hash, joinCodeExpiresAt: code.expiresAt, joinCodeUsedAt: null, joinCreatedBy: code.createdBy, updatedAt: new Date(), rowVersion: sql`${workers.rowVersion} + 1` })
			.where(and(eq(workers.id, id), isNull(workers.machineId))).returning())[0] ?? null,
	// The one check that makes a code a one-time code: a single UPDATE that takes the code only while it is unused and not expired. Two
	// callers with the same code cannot both get the row, and a used, expired or unknown code gets none. `now` is the caller's clock.
	consumeJoinCode: async (codeHash: string, now: Date): Promise<Worker | null> =>
		(await db.update(workers).set({ joinCodeUsedAt: now, updatedAt: now, rowVersion: sql`${workers.rowVersion} + 1` })
			.where(and(eq(workers.joinCodeHash, codeHash), isNull(workers.joinCodeUsedAt), isNull(workers.machineId), gt(workers.joinCodeExpiresAt, now))).returning())[0] ?? null,
	heartbeat: async (id: string, capabilities?: unknown, now = new Date()): Promise<Worker | null> =>
		(await db.update(workers).set({ ...(capabilities === undefined ? {} : { capabilities }), lastSeenAt: now, updatedAt: now, rowVersion: sql`${workers.rowVersion} + 1` }).where(eq(workers.id, id)).returning())[0] ?? null,
	// The `stop_run` orders still open for the runs of this worker (database.md "Where a right can live"): an outbox row that is not
	// finished and has no confirming audit row `worker.stop_run` of its own. A run with no execution id has nothing to stop. A `failed`
	// order (the relay gave up after relay.maxAttempts and told the owner) is still open: only the confirmation closes a stop, so a
	// machine that was offline longer than the retry limit still gets the order when it comes back.
	stopOrders: async (workerId: string): Promise<{ orderId: string; runId: string; executionId: string }[]> => {
		const rows = await db.execute<{ order_id: string; run_id: string; execution_id: string }>(sql`
			SELECT o.id AS order_id, r.id AS run_id, r.execution_id AS execution_id
			FROM outbox_events o JOIN task_runs r ON r.id = (o.payload->>'run_id')::uuid
			WHERE o.kind = 'stop_run' AND o.state IN ('pending', 'sent', 'failed') AND r.worker_id = ${workerId} AND r.execution_id IS NOT NULL
			  AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'worker.stop_run' AND a.target_id = o.id)
			ORDER BY o.seq`);
		return rows.map((row) => ({ orderId: row.order_id, runId: row.run_id, executionId: row.execution_id }));
	},
	// The order's own row, for the worker that reports its result: only an order for a run of this worker can be confirmed by it.
	stopOrder: async (workerId: string, orderId: string): Promise<{ orderId: string; runId: string; executionId: string } | undefined> => {
		const rows = await db.execute<{ order_id: string; run_id: string; execution_id: string }>(sql`
			SELECT o.id AS order_id, r.id AS run_id, r.execution_id AS execution_id
			FROM outbox_events o JOIN task_runs r ON r.id = (o.payload->>'run_id')::uuid
			WHERE o.id = ${orderId} AND o.kind = 'stop_run' AND r.worker_id = ${workerId} AND r.execution_id IS NOT NULL`);
		const row = rows[0];
		return row === undefined ? undefined : { orderId: row.order_id, runId: row.run_id, executionId: row.execution_id };
	},
	confirmedStop: async (orderId: string): Promise<boolean> => (await db.execute(sql`SELECT 1 FROM audit_log WHERE action = 'worker.stop_run' AND target_id = ${orderId} LIMIT 1`)).length > 0,
	// The one confirmation of a stop order, shared by both ways it reaches the machine (the worker's heartbeat result and the
	// StopExecution activity of the relay): the audit row `worker.stop_run` of the order. An advisory transaction lock per order makes the
	// look and the write one step, so two confirmations at the same moment still leave one row. True when this call wrote it.
	confirmStop: async (order: { orderId: string; runId: string; executionId: string }, by: { path: "heartbeat" | "temporal" | "bypass"; workerId: string | null; actor: Pick<AuditInput, "id" | "actorId" | "requestId" | "principal"> }): Promise<boolean> => db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${["stop_run", order.orderId].join(":")}, 0))`);
		if ((await tx.execute(sql`SELECT 1 FROM audit_log WHERE action = 'worker.stop_run' AND target_id = ${order.orderId} LIMIT 1`)).length > 0) return false;
		await auditRepo(tx).append({
			...by.actor, action: "worker.stop_run", targetType: "outbox_events", targetId: order.orderId, outcome: "ok",
			details: { run_id: order.runId, execution_id: order.executionId, worker_id: by.workerId, path: by.path },
		});
		return true;
	}),
	// The worker row of the machine that runs an execution: the id its queue `machine-<id>` is named by (contracts/machine-queue.ts), where a
	// stop order is sent; undefined when the run has no worker on record or that worker never registered a machine.
	workerOfExecution: async (executionId: string): Promise<string | undefined> => {
		if (!UUID.test(executionId)) return undefined;
		const rows = await db.execute<{ id: string }>(sql`SELECT w.id FROM task_runs r JOIN workers w ON w.id = r.worker_id WHERE r.execution_id = ${executionId} AND w.machine_id IS NOT NULL`);
		return rows[0]?.id ?? undefined;
	},
	// The text id of the machine that holds an execution (`workers.machine_id` of the run's worker): what the control component compares with
	// its own machine before it acts on the run's folder itself (control/stop-run-effect.ts, the bypass). Undefined when there is none.
	machineOfExecution: async (executionId: string): Promise<string | undefined> => {
		if (!UUID.test(executionId)) return undefined;
		const rows = await db.execute<{ machine_id: string }>(sql`SELECT w.machine_id FROM task_runs r JOIN workers w ON w.id = r.worker_id WHERE r.execution_id = ${executionId} AND w.machine_id IS NOT NULL`);
		return rows[0]?.machine_id ?? undefined;
	},
	update: async (id: string, expectedVersion: bigint, patch: WorkerPatch): Promise<Worker | null> => versionedUpdate({
		subject: ["worker", id].join(" "), expectedVersion,
		update: async () => (await db.update(workers).set({ ...patch, updatedAt: new Date(), rowVersion: expectedVersion + 1n }).where(and(eq(workers.id, id), eq(workers.rowVersion, expectedVersion))).returning())[0],
		current: async () => (await db.select({ rowVersion: workers.rowVersion }).from(workers).where(eq(workers.id, id)).limit(1))[0],
	}),
});

export type WorkerRepository = ReturnType<typeof workerRepo>;
