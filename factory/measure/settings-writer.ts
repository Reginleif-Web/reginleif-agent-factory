// Writes the values of the measuring phase into the `settings` table, each with its source (migration 0018, `settings.source`):
// `measure:<report id>` for a measured or derived value, `owner:2026-12-01` for an owner's choice (`owner:2026-12-02` for registry.gateTimeoutMs and gpu.maxSeconds, rules.ts sourceOf). A pending or violated key is never
// written (the Control Worker then refuses to start and names it, which is the right outcome). The target database is the caller's:
// this module never chooses one, and the measuring runs hand it a disposable stack only.
import { drizzle } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import { settingsRepo } from "../db/repo/settings.ts";
import { sourceOf, type KeyResult } from "./rules.ts";

export interface WriteOutcome {
	readonly written: readonly string[];
	/** Keys that were not written, with the reason (pending or violation). */
	readonly skipped: readonly { readonly key: string; readonly status: string; readonly why: string }[];
}

/** The writable results: a number or a string value with status measured, derived or owner. */
export const writable = (result: KeyResult): boolean => result.value !== null && result.key !== "invariants" && ["measured", "derived", "owner"].includes(result.status);

export const writeSettings = async (sql: Sql, results: readonly KeyResult[], reportId: string): Promise<WriteOutcome> => {
	const repo = settingsRepo(drizzle(sql));
	const written: string[] = [];
	const skipped: { key: string; status: string; why: string }[] = [];
	for (const result of results) {
		if (!writable(result)) {
			skipped.push({ key: result.key, status: result.status, why: result.blockedBy ?? result.detail });
			continue;
		}
		await repo.set(result.key, result.value, null, undefined, sourceOf(result, reportId));
		written.push(result.key);
	}
	return { written, skipped };
};

/** Reads back what a snapshot holds with its source, for the report and for a test. */
export const readWithSource = async (sql: Sql, keys: readonly string[]): Promise<Record<string, { value: unknown; source: string | null }>> => {
	const rows = await sql<{ key: string; value: unknown; source: string | null }[]>`SELECT key, value, source FROM settings WHERE key = ANY(${keys as string[]})`;
	return Object.fromEntries(rows.map((row) => [row.key, { value: row.value, source: row.source }]));
};
