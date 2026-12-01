// The retention sweep (database.md "Retention of logs, artifacts and execution folders", D24; owner decision of 1 Dec): logs, artifacts and
// execution folders are removed once they pass their period. The periods are settings and have no default: a kind whose period is unset or
// invalid is skipped, and the plan names the key, so nothing is removed by a value nobody chose.
//
// One function plans and removes: `runRetention(deps, { dryRun })` builds the plan and, unless it is a dry run, carries out exactly that
// plan, so what a dry run lists is what the sweep removes. Every file and folder goes through deploy/owned.ts (identity read before the
// removal). A running execution is never touched: a folder is a candidate only when its run is ended in PostgreSQL, the task is in a
// final state, and the folder holds an exit record older than the period; the exit record is read again at the moment of the removal.
// The row of a removed artifact stays with its key and checksum, marked `removed`.
import { lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { SettingsReader } from "../db/repo/settings.ts";
import type { TaskRepository } from "../db/repo/tasks.ts";
import { OwnedDir, OwnedFiles } from "../deploy/owned.ts";
import { assertExecutionId, ExecutionFolder } from "../runner/execution-folder.ts";
import { realTimers, type RelayTimers } from "./outbox-relay.ts";

export const RETENTION_KEYS = { log: "retention.logSeconds", artifact: "retention.artifactSeconds", execution: "retention.executionSeconds" } as const;
export const ARTIFACTS_ROOT_KEY = "artifacts.root";
export const SWEEP_INTERVAL_KEY = "retention.sweepSeconds";
const SETTING_KEYS = [...Object.values(RETENTION_KEYS), ARTIFACTS_ROOT_KEY] as const;

export interface RetentionDeps {
	readonly repo: { readonly settings: SettingsReader; readonly tasks: Pick<TaskRepository, "retentionArtifacts" | "retentionExecutions" | "markArtifactRemoved"> };
	/** The executions folder of this machine; without it execution folders are skipped and the plan says so. */
	readonly executionsRoot?: string;
	readonly now?: () => Date;
}

export interface RetentionItem {
	readonly kind: "log" | "artifact" | "execution_folder";
	/** The artifact id, or the execution id. */
	readonly ref: string;
	readonly path: string;
}

export interface RetentionPlan {
	readonly items: readonly RetentionItem[];
	/** Settings (or wiring) that are missing or invalid: the kind that needs each is skipped. One entry per key, naming it. */
	readonly unset: readonly string[];
	/** Things that are due but cannot be removed (a key that leads outside the root, an exit record that cannot be read), with the reason. */
	readonly refused: readonly string[];
	/** The moment before which an execution ended to be due; the removal reads the exit record again against it. */
	readonly executionCut: Date | null;
}

export interface RetentionResult {
	readonly dryRun: boolean;
	readonly plan: RetentionPlan;
	/** The items removed (always empty for a dry run). */
	readonly removed: readonly RetentionItem[];
	readonly problems: readonly string[];
}

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** The path of `key` below `root`, or undefined when the key is absolute or leads out of the root. */
const below = (root: string, key: string): string | undefined => {
	if (key === "" || isAbsolute(key)) return undefined;
	const path = resolve(root, key);
	const rel = relative(root, path);
	return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? undefined : path;
};

/** When the execution of `folder` ended, or why it did not (no exit record: it may still be running; or unreadable). */
const endOf = async (folder: ExecutionFolder): Promise<{ ended: Date } | { skip: "running" } | { skip: "unreadable"; error: string }> => {
	const exit = await folder.readExit();
	if (exit.kind === "absent") return { skip: "running" };
	if (exit.kind !== "ok") return { skip: "unreadable", error: exit.error };
	const ended = new Date(exit.value.endedAt);
	return Number.isNaN(ended.getTime()) ? { skip: "unreadable", error: `endedAt ${exit.value.endedAt} is not a time` } : { ended };
};

export const planRetention = async (deps: RetentionDeps): Promise<RetentionPlan> => {
	const now = (deps.now ?? (() => new Date()))().getTime();
	const snapshot = await deps.repo.settings.snapshot(SETTING_KEYS);
	const unset: string[] = [];
	const period = (key: string): number | null => {
		const value = snapshot[key];
		if (positive(value)) return value;
		unset.push(value === undefined || value === null ? `${key}: not set` : `${key}: must be a positive number of seconds`);
		return null;
	};
	const rootValue = snapshot[ARTIFACTS_ROOT_KEY];
	const root = typeof rootValue === "string" && isAbsolute(rootValue) ? rootValue : null;
	const logSeconds = period(RETENTION_KEYS.log);
	const artifactSeconds = period(RETENTION_KEYS.artifact);
	const executionSeconds = period(RETENTION_KEYS.execution);
	if ((logSeconds !== null || artifactSeconds !== null) && root === null) {
		unset.push(rootValue === undefined || rootValue === null ? `${ARTIFACTS_ROOT_KEY}: not set` : `${ARTIFACTS_ROOT_KEY}: must be an absolute path`);
	}
	if (executionSeconds !== null && deps.executionsRoot === undefined) unset.push("executions folder of this machine: not known to the Control Worker");

	const items: RetentionItem[] = [];
	const refused: string[] = [];
	const cut = (seconds: number | null): Date | null => (seconds === null ? null : new Date(now - seconds * 1000));

	if (root !== null) {
		const rows = await deps.repo.tasks.retentionArtifacts({ logBefore: cut(logSeconds), artifactBefore: cut(artifactSeconds) });
		for (const row of rows) {
			const path = below(root, row.storageKey);
			if (path === undefined) refused.push(`artifact ${row.id}: its storage key leads outside ${ARTIFACTS_ROOT_KEY}`);
			else items.push({ kind: row.kind, ref: row.id, path });
		}
	}

	const executionCut = deps.executionsRoot === undefined ? null : cut(executionSeconds);
	if (executionCut !== null && deps.executionsRoot !== undefined) {
		for (const run of await deps.repo.tasks.retentionExecutions(executionCut)) {
			let folder: ExecutionFolder;
			try {
				folder = new ExecutionFolder(deps.executionsRoot, assertExecutionId(run.executionId));
			} catch (error) {
				refused.push(`execution ${run.executionId}: ${error instanceof Error ? error.message : String(error)}`);
				continue;
			}
			const end = await endOf(folder);
			if ("skip" in end) {
				if (end.skip === "unreadable") refused.push(`execution ${run.executionId}: the exit record cannot be read (${end.error}); kept`);
				continue;
			}
			if (end.ended.getTime() < executionCut.getTime()) items.push({ kind: "execution_folder", ref: run.executionId, path: folder.dir });
		}
	}
	return { items, unset, refused, executionCut };
};

/** Removes one file recorded by identity just now; "absent" when it is already gone. */
const removeFile = async (path: string): Promise<"removed" | "absent"> => {
	let stats;
	try {
		stats = await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
		throw error;
	}
	if (!stats.isFile() && !stats.isSymbolicLink()) throw new Error(`${path} is not a file`);
	const files = new OwnedFiles();
	await files.adopt(path);
	const outcome = await files.remove(path);
	if (outcome === "left") throw new Error(`${path} changed while it was taken; kept`);
	return outcome;
};

export const runRetention = async (deps: RetentionDeps, options: { readonly dryRun: boolean }): Promise<RetentionResult> => {
	const plan = await planRetention(deps);
	if (options.dryRun) return { dryRun: true, plan, removed: [], problems: [] };
	const removed: RetentionItem[] = [];
	const problems: string[] = [];
	const now = deps.now ?? (() => new Date());
	for (const item of plan.items) {
		try {
			if (item.kind === "execution_folder") {
				// The guard is read again at the moment of the removal: only a folder with an old exit record is taken.
				const end = await endOf(new ExecutionFolder(deps.executionsRoot!, item.ref));
				if ("skip" in end || plan.executionCut === null || end.ended.getTime() >= plan.executionCut.getTime()) continue;
				const dir = await OwnedDir.adoptExisting(item.path);
				if (dir === undefined) continue;
				const left = await dir.remove();
				if (left.length > 0) problems.push(...left);
				else removed.push(item);
			} else {
				await removeFile(item.path);
				if (!(await deps.repo.tasks.markArtifactRemoved(item.ref, now()))) problems.push(`artifact ${item.ref}: its row was not confirmed any more; the file is gone`);
				else removed.push(item);
			}
		} catch (error) {
			problems.push(`${item.kind} ${item.ref}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { dryRun: false, plan, removed, problems };
};

/** `retention.sweepSeconds`, or null (with the reason) when the sweep is not scheduled. */
export const loadSweepSeconds = async (settings: SettingsReader): Promise<{ seconds: number } | { reason: string }> => {
	const value = (await settings.snapshot([SWEEP_INTERVAL_KEY]))[SWEEP_INTERVAL_KEY];
	if (positive(value)) return { seconds: value };
	return { reason: value === undefined || value === null ? `${SWEEP_INTERVAL_KEY} is not set` : `${SWEEP_INTERVAL_KEY} must be a positive number of seconds` };
};

export interface RetentionLoopOptions {
	readonly deps: RetentionDeps;
	readonly intervalSeconds: number;
	readonly timers?: RelayTimers;
	readonly log?: (message: string, error: unknown) => void;
}

/** A sweep, then a wait of the interval, until the signal aborts. A sweep that fails is logged and tried again after the wait. */
export const createRetentionLoop = (options: RetentionLoopOptions) => {
	const timers = options.timers ?? realTimers;
	const log = options.log ?? ((message: string, error: unknown) => { if (error === null) console.log(message); else console.error(message); });
	let lastUnset = "";
	const pressOnce = async (): Promise<RetentionResult> => {
		const result = await runRetention(options.deps, { dryRun: false });
		const unset = result.plan.unset.join("; ");
		if (unset !== lastUnset) { lastUnset = unset; if (unset !== "") log(`retention sweep: skipped for lack of settings: ${unset}`, null); }
		for (const problem of result.problems) log(`retention sweep: ${problem}`, new Error(problem));
		return result;
	};
	const run = async (signal: AbortSignal): Promise<void> => {
		while (!signal.aborted) {
			try {
				await pressOnce();
			} catch (error) {
				log(`retention sweep: a round failed, trying again after the interval: ${error instanceof Error ? error.message : String(error)}`, error);
			}
			await timers.sleep(options.intervalSeconds * 1000, signal);
		}
	};
	return { pressOnce, run };
};
