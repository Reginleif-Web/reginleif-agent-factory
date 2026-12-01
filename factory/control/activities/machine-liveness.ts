// MachineLiveness (package 57, MachineLivenessWorkflow): one pass over the `workers` rows. A worker whose last heartbeat is
// older than `liveness.silenceSeconds` becomes `offline` and gets one `worker_offline` notice (dedup key
// `worker_offline:<id>`). A worker that is offline and heartbeats again becomes `online` (or `outdated` when its contract is
// outside the supported range, never plain `online`) and its open notice is resolved,
// so every outage has its own notice. The pass is a local activity inside a workflow task (bound: 10 s, WORKFLOW_TASK_TIMEOUT_SECONDS), so
// its cost must not grow with the number of workers that change: the changes are applied in pages of at most LIVENESS_PAGE workers,
// one transaction and a fixed number of statements per page (a status update per target status, one notice insert, one notice resolve),
// not one transaction per worker. Each row is written only at the rowVersion it was read at: a heartbeat or another writer in
// between leaves that row unchanged, and the worker is evaluated again at the next tick.
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { createRepo } from "../../db/repo/index.ts";
import { isContractSupported } from "../../contracts/contract-range.ts";
import { notifications } from "../../db/schema/decisions.ts";
import { workers } from "../../db/schema/workers.ts";
import { LIVENESS_SETTING_KEYS, LIVENESS_SILENCE_KEY, livenessSettingsProblems } from "../liveness-settings.ts";

export interface MachineLivenessInput {
	/** The tick's time as ISO 8601: the workflow's now(), so the activity reads no clock of its own. */
	readonly now: string;
	/** The contract version the Control Worker runs at: a recovering worker on another version is `outdated`, not `online`. */
	readonly contractVersion: number;
}

export interface MachineLivenessResult {
	readonly wentOffline: string[];
	readonly wentOnline: string[];
	/** Workers whose row changed or vanished during the pass; they are evaluated again at the next tick. */
	readonly skipped: string[];
}

export const offlineDedupKey = (workerId: string): string => `worker_offline:${workerId}`;

/**
 * Workers changed by one transaction. Chosen, not measured: it bounds the row locks one transaction holds and the size of its statements
 * (a page is about five statements whatever its size), and at the 50 workers of the measurement it is one page.
 */
export const LIVENESS_PAGE = 100;

type WorkerRow = Awaited<ReturnType<ReturnType<typeof createRepo>["workers"]["list"]>>[number];
export type LivenessStatus = "offline" | "online" | "outdated";
export interface LivenessChange { readonly worker: WorkerRow; readonly to: LivenessStatus }

/** What a pass needs from the database; the pass is tested on a fake of it that counts its calls. */
export interface LivenessStore {
	settings(): Promise<Record<string, unknown>>;
	workers(): Promise<readonly WorkerRow[]>;
	/** Applies one page in one transaction, each row at its read version; returns the ids that were written (the others changed or vanished). */
	applyPage(page: readonly LivenessChange[], now: Date): Promise<ReadonlySet<string>>;
}

export const livenessStore = (db: PostgresJsDatabase<any>): LivenessStore => {
	const repo = createRepo(db);
	return {
		settings: () => repo.settings.snapshot(LIVENESS_SETTING_KEYS),
		workers: () => repo.workers.list(),
		applyPage: (page, now) => db.transaction(async (tx) => {
			const written = new Set<string>();
			for (const to of ["offline", "online", "outdated"] as const) {
				const group = page.filter((change) => change.to === to);
				if (group.length === 0) continue;
				const pairs = sql.join(group.map(({ worker }) => sql`(${worker.id}::uuid, ${String(worker.rowVersion)}::bigint)`), sql`, `);
				const rows = await tx.update(workers).set({ status: to, updatedAt: new Date(), rowVersion: sql`${workers.rowVersion} + 1` })
					.where(sql`(${workers.id}, ${workers.rowVersion}) IN (${pairs})`).returning({ id: workers.id });
				for (const row of rows) written.add(row.id);
			}
			const wentOffline = page.filter((change) => change.to === "offline" && written.has(change.worker.id));
			if (wentOffline.length > 0) {
				// One open notice per outage: a key that is already open is bumped, not doubled (the unique partial index notifications_open_dedup).
				await tx.insert(notifications).values(wentOffline.map(({ worker }) => ({
					id: randomUUID(), eventType: "worker_offline" as const, dedupKey: offlineDedupKey(worker.id), taskId: null, workerId: worker.id,
					state: "open", occurrences: 1, firstRaisedAt: now, lastRaisedAt: now,
				}))).onConflictDoUpdate({
					target: notifications.dedupKey, targetWhere: sql`${notifications.state} = 'open'`,
					set: { occurrences: sql`${notifications.occurrences} + 1`, lastRaisedAt: now },
				});
			}
			const wentOnline = page.filter((change) => change.to !== "offline" && written.has(change.worker.id));
			if (wentOnline.length > 0) {
				await tx.update(notifications).set({ state: "resolved", resolvedAt: now, updatedAt: now, rowVersion: sql`${notifications.rowVersion} + 1` })
					.where(and(inArray(notifications.dedupKey, wentOnline.map(({ worker }) => offlineDedupKey(worker.id))), eq(notifications.state, "open")));
			}
			return written;
		}),
	};
};

export const livenessPass = async (store: LivenessStore, input: MachineLivenessInput): Promise<MachineLivenessResult> => {
	const now = new Date(input.now);
	if (Number.isNaN(now.getTime())) throw new Error(`MachineLiveness: now is not a timestamp: ${input.now}`);
	// The same rule as the Control Worker start: an absent or non-positive setting is an error, never a default.
	const snapshot = await store.settings();
	const problems = livenessSettingsProblems(snapshot);
	if (problems.length > 0) throw new Error(`MachineLiveness refused: ${problems.join("; ")}`);
	const silenceMs = Number(snapshot[LIVENESS_SILENCE_KEY]) * 1000;

	const changes: LivenessChange[] = [];
	for (const worker of await store.workers()) {
		// A disabled worker is out of service on purpose: its heartbeats do not decide anything.
		if (worker.status === "disabled") continue;
		// A worker that never sent a heartbeat has been silent since forever.
		const silent = worker.lastSeenAt === null || now.getTime() - worker.lastSeenAt.getTime() > silenceMs;
		if (silent && worker.status !== "offline") changes.push({ worker, to: "offline" });
		// Recovery re-derives the status from the worker's own contract version; it never writes `online` over an unsupported one.
		else if (!silent && worker.status === "offline") changes.push({ worker, to: isContractSupported(worker.contractVersion, input.contractVersion) ? "online" : "outdated" });
	}

	const result: MachineLivenessResult = { wentOffline: [], wentOnline: [], skipped: [] };
	for (let at = 0; at < changes.length; at += LIVENESS_PAGE) {
		const page = changes.slice(at, at + LIVENESS_PAGE);
		const written = await store.applyPage(page, now);
		for (const change of page) (!written.has(change.worker.id) ? result.skipped : change.to === "offline" ? result.wentOffline : result.wentOnline).push(change.worker.id);
	}
	return result;
};

export const MachineLiveness = (db: PostgresJsDatabase<any>, input: MachineLivenessInput): Promise<MachineLivenessResult> => livenessPass(livenessStore(db), input);
