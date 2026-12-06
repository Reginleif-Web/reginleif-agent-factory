import { Database } from "bun:sqlite";

import type { ApiResult } from "../output.js";
import type { MapRuntime } from "./runtime.js";

import { messagesFor } from "../messages.js";
import { apiFail, apiOk } from "../output.js";
import { errorText } from "../result.js";
import { MAP_STORE_FAILED } from "./store.js";

// The update lock: one writer per repository for the whole length of an update.
//
// Why a second SQLite file and not the database's own write lock: SQLite's write lock is held per transaction, and an update is
// many transactions (a batch each, so a killed build keeps what it wrote). Between two batches the database's own lock is free,
// so a second updater could start and a reader could not tell "between batches" from "nothing running". The lock here is SQLite's
// own `BEGIN IMMEDIATE` on a small file that nothing else uses, held from the first batch to the last. It is an OS file lock
// underneath, so a writer that dies holds nothing (the spec's "a dead writer holds nothing"): no lock file to clean up, no pid to check.
//
// bun:sqlite is synchronous, and a busy wait inside it would block the whole process, including the writer if that is another call
// of the same process. So the lock is tried without waiting and the wait is a sleep on the runtime's clock between tries.

// 25 ms: a held lock is released at the end of an update (seconds); a reader's added delay is at most one interval.
const LOCK_POLL_INTERVAL_MS = 25;
// The longest a call waits for another update. The first build of the largest repository is targeted at 60 s (spec); this is the
// 15-minute limit Rig puts on every child process, well above it: past this the writer is stuck, not slow.
const MS_PER_MINUTE = 60_000;
export const LOCK_WAIT_LIMIT_MS = 15 * MS_PER_MINUTE;
export const MAP_BUSY = "map-busy";

export type UpdateLock = { release(): void };

const isBusy = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && error.code === "SQLITE_BUSY";

// Takes the update lock, waiting (without blocking the process) while another update holds it.
export const acquireUpdateLock = async (runtime: MapRuntime, lockPath: string, waitLimitMs: number = LOCK_WAIT_LIMIT_MS): Promise<ApiResult<UpdateLock>> => {
	const messages = messagesFor(runtime.language).map;
	const deadline = runtime.clock.now().getTime() + waitLimitMs;
	for (;;) {
		const connection = new Database(lockPath, { create: true });
		try {
			connection.run("PRAGMA busy_timeout = 0");
			connection.run("BEGIN IMMEDIATE");
			let released = false;
			return apiOk({
				release: () => {
					if (released) return;
					released = true;
					try {
						connection.run("ROLLBACK");
					} finally {
						connection.close();
					}
				},
			});
		} catch (error) {
			connection.close();
			if (!isBusy(error)) return apiFail(MAP_STORE_FAILED,messages.storeFailed(errorText(error)));
		}
		if (runtime.clock.now().getTime() >= deadline) return apiFail(MAP_BUSY, messages.busy(Math.round(waitLimitMs / MS_PER_MINUTE)));
		await runtime.clock.sleep(LOCK_POLL_INTERVAL_MS);
	}
};
