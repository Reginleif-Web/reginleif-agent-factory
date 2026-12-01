// Stacks that a test process left behind because it was killed (a runner or a test file process that ended without
// running its cleanup: SIGKILL, TaskStop, a crash, process.exit). No cleanup code runs in such a process, so the NEXT run
// of the same worktree removes what the dead one left.
//
// How a stack is tied to its maker. Every stack the test harness creates carries, next to af.run, two labels (compose.run.yml):
//   af.owner   = "<worktree key>:<pid of the process that made it>:<its creation time, ms since the epoch>"
//   af.secrets = "<identity of its secrets directory>@<the directory's path>"
// The worktree key is a hash of the absolute path of this package, so it names this checkout; it only tells a human which
// checkout made the stack (the sweep does not filter by it, see below).
//
// Why the sweep runs on EVERY start of a run, in every worktree, and still cannot remove anything that is not abandoned:
//  - A run whose process dies leaves its stack running (no hook runs on SIGKILL, TaskStop, a crash). If only the next run
//    of the same worktree swept it, a worktree that is never run again (an agent that finished) would keep its stack for
//    ever, and the stack's bind mounts would keep that worktree's folder locked. So every run, wherever it starts, removes
//    the stacks of dead owners of all worktrees.
//  - It looks only at objects that carry an af.owner label. Objects without our labels (the real project, anything another
//    tool made) never match.
//  - It removes a stack only when its owner process is gone: the pid is not a live process, OR the pid is live but was
//    created at another time than the label records (the pid was reused by an unrelated process, which is why the label
//    carries the creation time: ownerAlive). A live owner means a run still using the stack, and it is kept. When the
//    creation time of a live pid cannot be read, or the label has none (an older label), the stack stays (a leak, never a
//    wrong removal).
//  - Removal goes through removeOwned(runId): exactly the objects that carry that run's label, nothing selected by a
//    name pattern or a project name. The secrets directory is removed by the identity recorded at creation
//    (OwnedDir.reclaim), so a path that now names another directory is left alone.
//  - A run whose objects disagree about their owner is skipped (fail closed).
//  - An anonymous volume (`-v /data`) cannot carry a label, so it is found through its container: the volumes of the run's
//    containers are recorded before the containers are removed, and then removed (removeRecordedVolumes refuses a volume
//    that is not anonymous).
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { ownedResources, recordVolumes, removeOwned, removeRecordedVolumes, run, runChecked } from "../deploy/lib.ts";
import { OwnedDir } from "../deploy/owned.ts";

export const OWNER_LABEL = "af.owner";
export const SECRETS_LABEL = "af.secrets";

const PACKAGE_ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

export const worktreeKey = (root: string): string => createHash("sha256").update(resolve(root).toLowerCase()).digest("hex").slice(0, 12);

export const ownerLabel = (key: string, pid: number, startMs?: number): string => (startMs === undefined ? `${key}:${pid}` : `${key}:${pid}:${startMs}`);

/**
 * The owner label of stacks made by this process. Its creation time is the one Node recorded at process start
 * (performance.timeOrigin), which the operating system's creation time of the same process equals within about 15 ms
 * (measured on Windows 11, Node 24.16: 11-13 ms; a probe of both clocks, nothing is spawned here).
 */
export const currentOwner = (): string => ownerLabel(worktreeKey(PACKAGE_ROOT), process.pid, Math.round(performance.timeOrigin));

/**
 * How far the creation time read from the operating system may differ from the one in a label for the same process: the
 * measured gap above is ~15 ms and `ps` on a non-Windows system truncates to 1 s. A reused pid belongs to a process created
 * after the owner died, so a stack is never made by a process that started this close to the pid's next owner.
 */
export const START_TOLERANCE_MS = 2_000;

/** One labelled docker object (a container, volume or network) of a stack made by the harness. */
export interface Listed {
	readonly runId: string;
	readonly owner: string;
	readonly secrets: string;
}

export interface SweepDeps {
	readonly ownPid: number;
	/** The creation time of this process (what its own labels carry); a label with this pid and another time is a reused pid. */
	readonly ownStartMs: number;
	/** Whether the owner process of a label is still the process that made the stack (see ownerAlive). */
	alive(pid: number, startMs: number | undefined): Promise<boolean>;
	list(): Promise<Listed[]>;
	removeRun(runId: string): Promise<void>;
	/** Returns a problem text, or undefined when the directory is removed or is not the recorded one any more. */
	removeSecrets(path: string, token: string): Promise<string | undefined>;
}

export interface SweepResult {
	readonly swept: string[];
	readonly kept: string[];
}

const parseOwner = (owner: string): { pid: number; startMs: number | undefined } | undefined => {
	const match = /^[0-9a-f]{12}:(\d+)(?::(\d+))?$/.exec(owner);
	return match === null ? undefined : { pid: Number(match[1]), startMs: match[2] === undefined ? undefined : Number(match[2]) };
};

export const sweepDeadOwners = async (deps: SweepDeps): Promise<SweepResult> => {
	const byRun = new Map<string, Listed[]>();
	for (const item of await deps.list()) byRun.set(item.runId, [...(byRun.get(item.runId) ?? []), item]);
	const result: { swept: string[]; kept: string[] } = { swept: [], kept: [] };
	const errors: string[] = [];
	for (const [runId, items] of byRun) {
		const owners = new Set(items.map((item) => item.owner));
		const parsed = owners.size === 1 ? parseOwner([...owners][0] as string) : undefined;
		if (parsed === undefined) continue; // not ours (no owner, malformed or ambiguous): never touched
		const own = parsed.pid === deps.ownPid && (parsed.startMs === undefined || Math.abs(parsed.startMs - deps.ownStartMs) <= START_TOLERANCE_MS);
		if (own || (parsed.pid !== deps.ownPid && (await deps.alive(parsed.pid, parsed.startMs)))) {
			result.kept.push(runId);
			continue;
		}
		try {
			await deps.removeRun(runId);
			result.swept.push(runId);
		} catch (error) {
			// Another process sweeping at the same moment (every run starts with a sweep) may have removed the run between
			// our listing and our removal; the run being gone is the goal, not a failure.
			if ((await deps.list()).some((listed) => listed.runId === runId)) {
				errors.push(`run ${runId}: ${error instanceof Error ? error.message : String(error)}`);
				continue;
			}
			result.swept.push(runId);
		}
		for (const secrets of new Set(items.map((item) => item.secrets).filter((text) => text !== ""))) {
			const at = secrets.indexOf("@");
			if (at < 0) continue;
			const problem = await deps.removeSecrets(secrets.slice(at + 1), secrets.slice(0, at));
			if (problem !== undefined) errors.push(`run ${runId}: ${problem}`);
		}
	}
	if (errors.length > 0) throw new Error(`sweep of dead owners failed: ${errors.join("; ")}`);
	return result;
};

const processAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0); // signal 0 only checks that the process exists
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

/**
 * The creation time (ms since the epoch) of a live process, from the operating system; undefined when it cannot be read.
 * Windows: Get-Process (a PowerShell start costs ~180 ms, paid only for an owner whose pid is alive). Elsewhere: `ps`
 * gives the seconds since the start, which is turned into a time.
 */
const processStartMs = async (pid: number): Promise<number | undefined> => {
	if (process.platform === "win32") {
		const script = `[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`;
		const result = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
		const value = Number(result.stdout.trim());
		return result.code === 0 && Number.isFinite(value) ? value : undefined;
	}
	const result = await run("ps", ["-o", "etimes=", "-p", String(pid)]);
	const seconds = Number(result.stdout.trim());
	return result.code === 0 && Number.isFinite(seconds) ? Date.now() - seconds * 1000 : undefined;
};

export interface OwnerProbes {
	exists(pid: number): boolean;
	startOf(pid: number): Promise<number | undefined>;
}

const realProbes: OwnerProbes = { exists: processAlive, startOf: processStartMs };

/**
 * Whether the process named by an owner label is still the one that made the stack: its pid is a live process AND, when
 * the label records a creation time, the process now holding the pid was created at that time (within START_TOLERANCE_MS).
 * A live pid with another creation time is a pid reused after the owner died: not alive. Unknown (the creation time
 * cannot be read, or the label has none) counts as alive, so the stack stays.
 */
export const ownerAlive = async (pid: number, startMs: number | undefined, probes: OwnerProbes = realProbes): Promise<boolean> => {
	if (!probes.exists(pid)) return false;
	if (startMs === undefined) return true;
	const actual = await probes.startOf(pid);
	if (actual === undefined) return true;
	return Math.abs(actual - startMs) <= START_TOLERANCE_MS;
};

const FORMAT = `{{.Label "af.run"}}\t{{.Label "${OWNER_LABEL}"}}\t{{.Label "${SECRETS_LABEL}"}}`;

const listKind = async (args: string[]): Promise<Listed[]> => {
	const text = await runChecked("docker", [...args, "--filter", `label=${OWNER_LABEL}`, "--format", FORMAT]);
	const items: Listed[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (line.trim() === "") continue;
		const [runId = "", owner = "", secrets = ""] = line.split("\t");
		if (/^[0-9a-f]{12}$/.test(runId)) items.push({ runId, owner, secrets });
	}
	return items;
};

// The run's objects by label, then the anonymous volumes of its containers (recorded before the containers go, since a
// container's mounts are unreadable afterwards).
const removeRunWithAnonymousVolumes = async (runId: string): Promise<void> => {
	const recorded: string[] = [];
	for (const container of (await ownedResources(runId)).containers) {
		try {
			recorded.push(...(await recordVolumes(container)));
		} catch (error) {
			if (!/no such/i.test(String(error))) throw error; // the container vanished meanwhile
		}
	}
	await removeOwned(runId);
	await removeRecordedVolumes([...new Set(recorded)]);
};

export const realSweepDeps = (): SweepDeps => ({
	ownPid: process.pid,
	ownStartMs: Math.round(performance.timeOrigin),
	alive: (pid, startMs) => ownerAlive(pid, startMs),
	list: async () => [
		...(await listKind(["ps", "-a"])),
		...(await listKind(["network", "ls"])),
		...(await listKind(["volume", "ls"])),
	],
	removeRun: removeRunWithAnonymousVolumes,
	removeSecrets: async (path, token) => {
		const dir = await OwnedDir.reclaim(path, token);
		if (dir === undefined) return undefined;
		await dir.adoptChildren().catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		const problems = await dir.remove();
		return problems.length > 0 ? `secrets directory ${path} not fully removed: ${problems.join("; ")}` : undefined;
	},
});

/** Removes the stacks that dead test processes left, in any worktree, see the header. */
export const sweepStale = (): Promise<SweepResult> => sweepDeadOwners(realSweepDeps());

let reapedOnce: Promise<void> | undefined;

/**
 * The sweep a test process runs before it makes its first stack, once per process: the class "a stack outlives the run that
 * made it" is closed at the next start of any run, not only at the next start of the same worktree. A failure does not block
 * the run that is starting, but it is never silent.
 */
export const reapDeadOwnersOnce = (): Promise<void> => {
	reapedOnce ??= sweepStale().then(
		(result) => {
			if (result.swept.length > 0) console.error(`removed stacks left by dead test processes: ${result.swept.join(", ")}`);
		},
		(error: unknown) => console.error(error instanceof Error ? error.message : error),
	);
	return reapedOnce;
};
