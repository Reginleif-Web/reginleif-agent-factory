// The retention sweep (database.md "Retention of logs, artifacts and execution folders", D24; owner decision of 1 Dec): logs, artifacts and
// execution folders are removed once they pass their period. The periods are settings and have no default: a kind whose period is unset or
// invalid is skipped, and the plan names the key, so nothing is removed by a value nobody chose.
//
// One function plans and removes: `runRetention(deps, { dryRun })` builds the plan and, unless it is a dry run, carries out exactly that
// plan, so what a dry run lists is what the sweep asks for. Every file and folder goes through deploy/owned.ts (identity read before the
// removal). Logs and artifacts lie under `artifacts.root` on the server and are removed here. An execution folder lies on the machine
// that ran it, so the Control Worker sends each machine one order (SweepExecutionFolders, the same transport as a cleanup order,
// temporal.md "Orders of the outbox") naming that machine's candidate executions: their runs are ended in PostgreSQL and their tasks are
// in a final state. The machine has the last word: it removes a folder only when the folder's own exit record is older than the period,
// read again at the moment of the removal, and so never a running execution's. The row of a removed artifact stays with its key and
// checksum, marked `removed`; the run of a removed folder is marked `execution_folder_gone_at` and not asked again.
import { lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { KEPT_NOT_OLD_ENOUGH, KEPT_STILL_RUNNING, SWEEP_FOLDERS_PER_ORDER } from "../contracts/machine-activities.ts";
import type { SettingsReader } from "../db/repo/settings.ts";
import type { TaskRepository } from "../db/repo/tasks.ts";
import { OwnedFiles } from "../deploy/owned.ts";
import type { MachineOrders } from "./machine-orders.ts";
import { realTimers, type RelayTimers } from "./outbox-relay.ts";

export const RETENTION_KEYS = { log: "retention.logSeconds", artifact: "retention.artifactSeconds", execution: "retention.executionSeconds" } as const;
export const ARTIFACTS_ROOT_KEY = "artifacts.root";
export const SWEEP_INTERVAL_KEY = "retention.sweepSeconds";
const SETTING_KEYS = [...Object.values(RETENTION_KEYS), ARTIFACTS_ROOT_KEY] as const;

export interface RetentionDeps {
	readonly repo: { readonly settings: SettingsReader; readonly tasks: Pick<TaskRepository, "retentionArtifacts" | "retentionExecutions" | "markArtifactRemoved" | "markExecutionFolderGone"> };
	/** How an order reaches a machine; without it execution folders are skipped and the plan says so. */
	readonly orders?: Pick<MachineOrders, "sweepExecutionFolders">;
	readonly now?: () => Date;
}

export type RetentionItem =
	| { readonly kind: "log" | "artifact"; /** The artifact id. */ readonly ref: string; readonly path: string }
	/** `ref` is the execution id; `runId` the run whose folder it is; `workerId` the machine that holds it. */
	| { readonly kind: "execution_folder"; readonly ref: string; readonly runId: string; readonly workerId: string };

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
	if (executionSeconds !== null && deps.orders === undefined) unset.push("machine orders: not wired into the Control Worker, so the execution folders of the machines cannot be swept");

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

	const executionCut = deps.orders === undefined ? null : cut(executionSeconds);
	if (executionCut !== null) {
		// Candidates by the database alone (ended run, final task, no live run); the exit record of each folder is the machine's to read.
		for (const run of await deps.repo.tasks.retentionExecutions(executionCut)) items.push({ kind: "execution_folder", ref: run.executionId, runId: run.runId, workerId: run.workerId });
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
	const folders: Extract<RetentionItem, { kind: "execution_folder" }>[] = [];
	for (const item of plan.items) {
		if (item.kind === "execution_folder") { folders.push(item); continue; }
		try {
			await removeFile(item.path);
			if (!(await deps.repo.tasks.markArtifactRemoved(item.ref, now()))) problems.push(`artifact ${item.ref}: its row was not confirmed any more; the file is gone`);
			else removed.push(item);
		} catch (error) {
			problems.push(`${item.kind} ${item.ref}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	await sweepMachines(deps, plan, folders, removed, problems);
	return { dryRun: false, plan, removed, problems };
};

/**
 * One order per machine and chunk (SWEEP_FOLDERS_PER_ORDER). A machine that does not answer is a problem of that machine only: its
 * folders are asked again at the next sweep, and the other machines are still swept.
 */
const sweepMachines = async (deps: RetentionDeps, plan: RetentionPlan, folders: readonly Extract<RetentionItem, { kind: "execution_folder" }>[], removed: RetentionItem[], problems: string[]): Promise<void> => {
	if (folders.length === 0 || deps.orders === undefined || plan.executionCut === null) return;
	const now = deps.now ?? (() => new Date());
	const round = now().getTime().toString();
	const byMachine = new Map<string, Extract<RetentionItem, { kind: "execution_folder" }>[]>();
	for (const item of folders) byMachine.set(item.workerId, [...(byMachine.get(item.workerId) ?? []), item]);
	for (const [workerId, items] of byMachine) {
		for (let start = 0, chunk = 0; start < items.length; start += SWEEP_FOLDERS_PER_ORDER, chunk += 1) {
			const part = items.slice(start, start + SWEEP_FOLDERS_PER_ORDER);
			try {
				const answer = await deps.orders.sweepExecutionFolders(workerId, `${round}-${chunk}`, part.map((item) => item.ref), plan.executionCut);
				for (const folder of answer.folders) {
					const item = part.find((candidate) => candidate.ref === folder.executionId);
					if (item === undefined) { problems.push(`machine ${workerId}: answered for ${folder.executionId}, which was not asked`); continue; }
					if (folder.status === "kept") {
						// A folder still in its period, or of a run that left no exit record, is asked again at the next sweep; only a real obstacle is a problem.
						if (folder.reason !== undefined && !KEPT_AS_PLANNED.has(folder.reason)) problems.push(`execution_folder ${folder.executionId} on machine ${workerId}: ${folder.reason}`);
						continue;
					}
					await deps.repo.tasks.markExecutionFolderGone(item.runId, now());
					if (folder.status === "removed") removed.push(item);
				}
			} catch (error) {
				problems.push(`machine ${workerId}: its execution folders were not swept: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
};

/** The reasons a machine keeps a folder that are the rule working, not a fault. Shared with the activity (worker/activities/workspace.ts). */
const KEPT_AS_PLANNED: ReadonlySet<string> = new Set([KEPT_STILL_RUNNING, KEPT_NOT_OLD_ENOUGH]);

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
