// The budget of live runs: a counter file that lets at most BUDGET_LIMIT runs START in this package. A start is written to the file
// (atomically, temp file then rename) BEFORE the run begins, so a crash after the write still counts as spent. The file keeps one
// record per start (run id, attempt, time), which also tells the driver which started runs have no saved result (interrupted).
// A missing file is a fresh budget; an unreadable or invalid one is an error, never a fresh budget (a reset would give runs back).
import { existsSync, readFileSync } from "node:fs";

import { writeJsonAtomic } from "./files.ts";

/** Runs that may start in this package: 12 of the 20 live runs the plan allots (measurement plan section 4; 8 stay for the acceptance package). */
export const BUDGET_LIMIT = 12;

export class BudgetExhausted extends Error {
	readonly spent: number;
	readonly limit: number;
	readonly runId: string;
	constructor(runId: string, spent: number, limit: number) {
		super(`the live budget is used up (${spent} of ${limit} runs started): run ${runId} is not started`);
		this.name = "BudgetExhausted";
		this.runId = runId;
		this.spent = spent;
		this.limit = limit;
	}
}

export interface StartRecord {
	readonly runId: string;
	readonly attempt: number;
	readonly at: string;
}

interface BudgetFile {
	readonly version: 1;
	/** A lower cap for this file's package (a rerun with its own allowance); never above BUDGET_LIMIT. */
	readonly limit?: number;
	readonly started: readonly StartRecord[];
}

export interface Budget {
	/** The cap of this file: its own `limit` when it has one, at most BUDGET_LIMIT. */
	limit(): number;
	spent(): number;
	left(): number;
	/** How many times `runId` was started (records in the file). */
	startsOf(runId: string): number;
	/** Counts one start of `runId` and persists it; returns its attempt number. Throws BudgetExhausted when none is left (nothing is written then). */
	spend(runId: string, atIso: string): Promise<number>;
}

function isStartRecord(value: unknown): value is StartRecord {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return typeof record.runId === "string" && typeof record.attempt === "number" && typeof record.at === "string";
}

function read(file: string): BudgetFile {
	if (!existsSync(file)) return { version: 1, started: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`the budget file ${file} cannot be read: ${error instanceof Error ? error.message : String(error)}; fix or remove it by hand (a lost budget is not reset silently)`);
	}
	const started = (parsed as { started?: unknown } | null)?.started;
	if (!Array.isArray(started) || !started.every(isStartRecord)) throw new Error(`the budget file ${file} is not a budget (no list of started runs); fix or remove it by hand`);
	const limit = (parsed as { limit?: unknown }).limit;
	if (limit !== undefined && !(Number.isInteger(limit) && (limit as number) >= 0)) throw new Error(`the budget file ${file} has a limit that is not a whole number of runs; fix or remove it by hand`);
	return { version: 1, ...(limit === undefined ? {} : { limit: limit as number }), started };
}

const capOf = (file: BudgetFile): number => Math.min(file.limit ?? BUDGET_LIMIT, BUDGET_LIMIT);

export function openBudget(file: string, writeJson: typeof writeJsonAtomic = writeJsonAtomic): Budget {
	// Every call reads the file again: the file, not memory, is the counter.
	return {
		limit: () => capOf(read(file)),
		spent: () => read(file).started.length,
		left: () => Math.max(0, capOf(read(file)) - read(file).started.length),
		startsOf: (runId) => read(file).started.filter((record) => record.runId === runId).length,
		async spend(runId, atIso) {
			const current = read(file);
			if (current.started.length >= capOf(current)) throw new BudgetExhausted(runId, current.started.length, capOf(current));
			const attempt = current.started.filter((record) => record.runId === runId).length + 1;
			await writeJson(file, { ...current, started: [...current.started, { runId, attempt, at: atIso }] } satisfies BudgetFile);
			return attempt;
		},
	};
}
