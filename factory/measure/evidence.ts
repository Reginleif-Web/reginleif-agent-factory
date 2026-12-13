// Evidence of a measurement run that no later run can overwrite (the two stalls of the act.* program could not be explained because the
// executor's stderr, executor.log and failed-*.json of the earlier run were replaced by the next one). Every run, and every resume, opens its own
// folder `<out>/runs/<start stamp>/` and everything a run leaves for diagnosis goes there: the executor's stdout and stderr, a copy of executor.log,
// the in-flight dump of a watchdog, the exit record of a child that ended unasked. The older paths (`<out>/failed-*`, `<out>/progress.log`) are
// still written for the readers that know them. Time and liveness are injected, so a test needs no real wait and no real process.
import type { ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { OwnedDir } from "../deploy/owned.ts";

export interface RunFolder {
	readonly dir: string;
	/** A file inside the run folder. */
	path(name: string): string;
}

/** Opens `<out>/runs/<start stamp>/`, never an existing one: a second run in the same millisecond gets a numbered folder. */
export function openRunFolder(out: string, startedAt: Date = new Date()): RunFolder {
	const stamp = startedAt.toISOString().replace(/[:.]/gu, "-");
	mkdirSync(join(out, "runs"), { recursive: true });
	for (let n = 0; ; n++) {
		const dir = join(out, "runs", n === 0 ? stamp : `${stamp}-${n}`);
		try {
			mkdirSync(dir);
			return { dir, path: (name) => join(dir, name) };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

export interface ChildState {
	readonly name: string;
	readonly pid: number | undefined;
	readonly alive: boolean;
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly exitedAt: string | null;
	/** True when the harness asked the child to stop (or kill) before it ended. */
	readonly asked: boolean;
}

export type ChildLike = Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "once">;

export interface ChildWatch {
	track(name: string, child: ChildLike): void;
	/** The harness is about to stop `name` on purpose: its exit is not a finding. */
	expectExit(name: string): void;
	states(): ChildState[];
}

const processAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

/** Watches the children the harness spawns; one that ends unasked is written to `child-exits.jsonl` of the run folder and reported through `onFinding`. */
export function createChildWatch(options: { readonly folder: RunFolder; readonly onFinding: (line: string) => void; readonly now?: () => Date; readonly isAlive?: (pid: number) => boolean }): ChildWatch {
	const now = options.now ?? (() => new Date());
	const isAlive = options.isAlive ?? processAlive;
	interface Entry { child: ChildLike; asked: boolean; exitedAt: string | null; code: number | null; signal: string | null }
	const entries = new Map<string, Entry>();
	return {
		track(name, child) {
			const entry: Entry = { child, asked: false, exitedAt: null, code: null, signal: null };
			entries.set(name, entry);
			child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
				entry.exitedAt = now().toISOString();
				entry.code = code;
				entry.signal = signal;
				const record = { at: entry.exitedAt, name, pid: child.pid ?? null, exitCode: code, signal, asked: entry.asked };
				try {
					appendFileSync(options.folder.path("child-exits.jsonl"), `${JSON.stringify(record)}\n`);
				} catch { /* the folder is gone: the finding below still goes out */ }
				if (!entry.asked) options.onFinding(`child ${name} pid=${child.pid ?? "?"} exited on its own: exit code ${code ?? "none"}, signal ${signal ?? "none"}, at ${entry.exitedAt}`);
			});
		},
		expectExit(name) {
			const entry = entries.get(name);
			if (entry !== undefined) entry.asked = true;
		},
		states() {
			return [...entries].map(([name, entry]) => {
				const ended = entry.exitedAt !== null || entry.child.exitCode !== null || entry.child.signalCode !== null;
				const pid = entry.child.pid;
				return { name, pid, alive: !ended && pid !== undefined && isAlive(pid), exitCode: entry.code ?? entry.child.exitCode, signal: entry.signal ?? entry.child.signalCode, exitedAt: entry.exitedAt, asked: entry.asked };
			});
		},
	};
}

export type Bounded<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/** Runs `work`, giving up after `ms` of the injected timer; a probe of a hung system must never hang the dump. */
export function bounded<T>(work: () => Promise<T>, ms: number, after: (ms: number, fn: () => void) => () => void): Promise<Bounded<T>> {
	return new Promise((resolve) => {
		const cancel = after(ms, () => resolve({ ok: false, error: `no answer within ${ms / 1000} s` }));
		let started: Promise<T>;
		try {
			started = work();
		} catch (error) {
			cancel();
			resolve({ ok: false, error: error instanceof Error ? error.message : String(error) });
			return;
		}
		started.then(
			(value) => { cancel(); resolve({ ok: true, value }); },
			(error: unknown) => { cancel(); resolve({ ok: false, error: error instanceof Error ? error.message : String(error) }); },
		);
	});
}

export interface InFlightDump {
	readonly firedAt: string;
	/** The case (non-live) or the run id (live) that was going. */
	readonly caseName: string;
	readonly call: string;
	/** The ordinal of the call under the watchdog in this program run. */
	readonly callNumber: number;
	readonly elapsedMs: number;
	readonly limitMs: number;
	/** Workflow and activity ids that were pending, or why they could not be read. */
	readonly pending: Bounded<unknown> | null;
	readonly children: readonly ChildState[];
}

/** Writes what is in flight to `watchdog-dump-<call number>.json` of the run folder; returns the path. */
export function writeInFlightDump(folder: RunFolder, dump: InFlightDump): string {
	const file = folder.path(`watchdog-dump-${dump.callNumber}.json`);
	writeFileSync(file, `${JSON.stringify(dump, null, 1)}\n`);
	return file;
}

/** The minimal Temporal surface the pending-workflow probe uses (the real Connection fits). */
export interface WorkflowServiceLike {
	listOpenWorkflowExecutions(request: { namespace: string; maximumPageSize: number }): Promise<{ executions?: { execution?: { workflowId?: string | null; runId?: string | null } | null; type?: { name?: string | null } | null }[] | null }>;
	describeWorkflowExecution(request: { namespace: string; execution: { workflowId: string; runId: string } }): Promise<{ pendingActivities?: { activityId?: string | null; activityType?: { name?: string | null } | null; state?: unknown; attempt?: number | null }[] | null }>;
}

export interface PendingWorkflow {
	readonly workflowId: string;
	readonly runId: string;
	readonly type: string | null;
	readonly activities: { readonly activityId: string | null; readonly type: string | null; readonly state: string; readonly attempt: number | null }[];
}

/** The open workflows of the namespace with the activities each one waits on (at most `limit` workflows). */
export async function pendingWorkflowsOf(service: WorkflowServiceLike, namespace: string, limit = 20): Promise<PendingWorkflow[]> {
	const listed = await service.listOpenWorkflowExecutions({ namespace, maximumPageSize: limit });
	const result: PendingWorkflow[] = [];
	for (const item of listed.executions ?? []) {
		const workflowId = item.execution?.workflowId;
		const runId = item.execution?.runId;
		if (!workflowId || !runId) continue;
		const described = await service.describeWorkflowExecution({ namespace, execution: { workflowId, runId } });
		result.push({
			workflowId, runId, type: item.type?.name ?? null,
			activities: (described.pendingActivities ?? []).map((activity) => ({ activityId: activity.activityId ?? null, type: activity.activityType?.name ?? null, state: String(activity.state), attempt: activity.attempt ?? null })),
		});
	}
	return result;
}

/** Copies `from` into the run folder as `name` when it exists; the copy is of the run, so no later run replaces it. */
export function keepCopy(folder: RunFolder, from: string, name: string): boolean {
	if (!existsSync(from)) return false;
	try {
		copyFileSync(from, folder.path(name));
		return true;
	} catch {
		return false;
	}
}

/** The number of files below `dir`, for the teardown line (an estimate: a folder that changes while it is counted is counted as seen). */
export async function countFiles(dir: string): Promise<number> {
	let files = 0;
	const stack = [dir];
	for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
		let entries;
		try {
			entries = await readdir(at, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.isDirectory()) stack.push(join(at, entry.name));
			else files += 1;
		}
	}
	return files;
}

export interface TeardownResult {
	readonly removed: boolean;
	readonly files: number;
	readonly seconds: number;
}

/**
 * Removes the scratch folder the harness made. Same ownership rule as OwnedDir (the folder is removed only while the path still names the
 * directory whose identity was recorded at creation), but the content goes in one recursive removal instead of one lstat and one identity
 * check per file: a worktree tree of 150,000 to 370,000 files took 4 to 10 minutes file by file. A line goes out before the removal (with the
 * file count) and after it, so a long delete is visible and is not mistaken for a hang. Links inside are removed as links, never followed.
 */
export async function removeScratchFast(dir: OwnedDir, say: (line: string) => void, clock: () => number = () => performance.now()): Promise<TeardownResult> {
	const mine = await OwnedDir.reclaim(dir.path, dir.token);
	if (mine === undefined) {
		say(`teardown: ${dir.path} is gone or is no longer the folder this run made; left alone`);
		return { removed: false, files: 0, seconds: 0 };
	}
	const files = await countFiles(dir.path);
	say(`teardown: removing ${dir.path} (about ${files} files)`);
	const started = clock();
	await rm(dir.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
	const seconds = (clock() - started) / 1000;
	say(`teardown: removed ${dir.path} in ${seconds.toFixed(1)} s`);
	return { removed: true, files, seconds };
}
