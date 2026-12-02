// Git reads and writes the repository's shared state (`.git/config`, refs, the worktree registry) through lock files and renames,
// and on Windows a process that opens `.git/config` while another renames its lock file over it fails at once with "unable to
// access '.git/config': Permission denied" (a second writer fails the same way on `config.lock`: "could not lock config file").
// Neither Git nor the system waits. Tasks of one repository prepare their worktrees at the same time, so the worker waits for
// them: the Git calls of one repository take a reader-writer lock, in the worker's process.
//   - a call that writes shared state (`git config` set, `worktree add|remove|prune`, `branch`, `update-ref`, ...) is exclusive:
//     it runs alone, so no other Git call of this repository reads or writes while it runs;
//   - every other call is shared: reads run together, but never while an exclusive call is running or waiting ahead of them.
// Which call is which is decided in one place from its arguments (`gitAccess` in hardening.ts) and the lock is taken by `runGit`
// itself, so a caller cannot reach Git without it. A call the table does not know as a read is exclusive.
// The worker is the only writer of this state (the guard in hardening.ts refuses any config key an agent adds), and one machine
// has one worker, so the lock lives in the worker's process. It holds no file: nothing stays behind when the process dies (a lock
// file would outlive its holder and block every later call), and a failed call releases the lock like a finished one.
// What the lock cannot cover is a Git process of someone else (an agent running `git` in its own worktree): it may read the
// config while the worker renames it; that process is not the worker's and its own retry handles it.

export type LockMode = "shared" | "exclusive";

interface Waiter {
	readonly mode: LockMode;
	readonly grant: () => void;
}

interface RepositoryState {
	/** Shared holders running now. */
	readers: number;
	/** An exclusive holder is running. */
	writing: boolean;
	/** Calls that have not started, in the order they came. */
	readonly waiting: Waiter[];
}

const states = new Map<string, RepositoryState>();

/**
 * The point of this module a test can act at (production sets nothing): called with the repository's key, the mode and what the
 * caller names the work (the Git arguments) the moment a call joins the lock, before it waits. Whether two real Git calls overlap
 * depends on how long Git runs, so a test of "every shared-state write of a repository takes the exclusive lock under one key"
 * cannot rest on watching for a collision; it watches the lock instead.
 */
export const queueSeams: {
	onQueued?: (repositoryKey: string, mode: LockMode, label?: readonly string[]) => void;
	/** The call holds the lock and is about to run, and the moment it has finished and is about to let go: a test keeps who holds what and checks no exclusive call ever overlaps another. */
	onGranted?: (repositoryKey: string, mode: LockMode, label?: readonly string[]) => void;
	onReleased?: (repositoryKey: string, mode: LockMode, label?: readonly string[]) => void;
} = {};

/** Grants waiters from the front while they can run: one exclusive alone, or a run of shared ones. Strict order: nothing jumps a waiting writer. */
function pump(state: RepositoryState): void {
	for (;;) {
		const head = state.waiting[0];
		if (head === undefined || state.writing) return;
		if (head.mode === "exclusive") {
			if (state.readers > 0) return;
			state.writing = true;
			state.waiting.shift();
			head.grant();
			return;
		}
		state.readers += 1;
		state.waiting.shift();
		head.grant();
	}
}

function acquire(repositoryKey: string, mode: LockMode): Promise<() => void> {
	let state = states.get(repositoryKey);
	if (state === undefined) {
		state = { readers: 0, writing: false, waiting: [] };
		states.set(repositoryKey, state);
	}
	const held = state;
	return new Promise<() => void>((resolve) => {
		held.waiting.push({
			mode,
			grant: () => resolve(() => {
				if (mode === "exclusive") held.writing = false;
				else held.readers -= 1;
				pump(held);
				// The map holds only repositories with a call running or waiting: the last one to finish removes the entry.
				if (!held.writing && held.readers === 0 && held.waiting.length === 0 && states.get(repositoryKey) === held) states.delete(repositoryKey);
			}),
		});
		pump(held);
	});
}

/** Runs `work` under the repository's lock in `mode`; the result or the error is the work's own, and the lock is released either way. */
export async function withRepository<T>(repositoryKey: string, mode: LockMode, work: () => Promise<T>, label?: readonly string[]): Promise<T> {
	queueSeams.onQueued?.(repositoryKey, mode, label);
	const release = await acquire(repositoryKey, mode);
	try {
		queueSeams.onGranted?.(repositoryKey, mode, label);
		return await work();
	} finally {
		queueSeams.onReleased?.(repositoryKey, mode, label);
		release();
	}
}

/** Runs `work` alone: after every earlier call of the repository has settled (finished or failed), and before any later one starts. */
export const serializedPerRepository = <T>(repositoryKey: string, work: () => Promise<T>): Promise<T> => withRepository(repositoryKey, "exclusive", work);

/** Repositories with a call queued or running (a test asks: it is empty when nothing is in flight). */
export const repositoriesInFlight = (): number => states.size;

/** What holds and what waits on one repository (a test asks, to see a call is queued behind another without waiting for time). */
export const lockState = (repositoryKey: string): { readers: number; writing: boolean; waiting: number } => {
	const state = states.get(repositoryKey);
	return { readers: state?.readers ?? 0, writing: state?.writing ?? false, waiting: state?.waiting.length ?? 0 };
};
