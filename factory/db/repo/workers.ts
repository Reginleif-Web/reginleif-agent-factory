import { and, eq, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { workers } from "../schema/workers.ts";
import { versionedUpdate } from "./errors.ts";

type WorkerInsert = typeof workers.$inferInsert;
type Worker = typeof workers.$inferSelect;
type RegisterWorker = Pick<WorkerInsert, "id" | "machineId" | "name" | "platform" | "capabilities" | "version" | "contractVersion" | "status" | "concurrencyLimit"> & { machineId: string };

export type MachineRefusal = "machine_mismatch" | "machine_conflict" | "queue_isolation_required";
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
			const updated = (await tx.update(workers).set({
				machineId: input.machineId,
				name: input.name, platform: input.platform, capabilities: input.capabilities, version: input.version, contractVersion: input.contractVersion, status: input.status,
				...(input.concurrencyLimit === undefined ? {} : { concurrencyLimit: input.concurrencyLimit }),
				lastSeenAt: new Date(), updatedAt: new Date(), rowVersion: sql`${workers.rowVersion} + 1`,
			}).where(and(eq(workers.id, input.id), or(isNull(workers.machineId), eq(workers.machineId, input.machineId)))).returning())[0];
			if (!updated) throw new MachineRegistrationRefused("machine_mismatch");
			return updated;
		}),
	heartbeat: async (id: string, capabilities?: unknown, now = new Date()): Promise<Worker | null> =>
		(await db.update(workers).set({ ...(capabilities === undefined ? {} : { capabilities }), lastSeenAt: now, updatedAt: now, rowVersion: sql`${workers.rowVersion} + 1` }).where(eq(workers.id, id)).returning())[0] ?? null,
	update: async (id: string, expectedVersion: bigint, patch: WorkerPatch): Promise<Worker | null> => versionedUpdate({
		subject: ["worker", id].join(" "), expectedVersion,
		update: async () => (await db.update(workers).set({ ...patch, updatedAt: new Date(), rowVersion: expectedVersion + 1n }).where(and(eq(workers.id, id), eq(workers.rowVersion, expectedVersion))).returning())[0],
		current: async () => (await db.select({ rowVersion: workers.rowVersion }).from(workers).where(eq(workers.id, id)).limit(1))[0],
	}),
});

export type WorkerRepository = ReturnType<typeof workerRepo>;
