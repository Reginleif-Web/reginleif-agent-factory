// Writes to a repository's shared `.git/config` take Git's own `config.lock`, a lock file that a second writer does not wait for: it
// fails at once with "could not lock config file". Tasks of one repository prepare their worktrees at the same time, and every
// preparation writes the identity and the base of its branch into that one file, so the writes of one repository go one after
// the other through `serializedPerRepository`. The worker is the only writer of this config (the guard in hardening.ts refuses
// any key an agent adds), and one machine has one worker, so the queue lives in the worker's process. It holds no file: nothing
// stays behind when the process dies (a lock file would outlive its holder and block every later write), and a failed write
// releases the queue like a finished one.
const tails = new Map<string, Promise<void>>();

/** Runs `work` after every earlier call with the same `repositoryKey` has settled (finished or failed); the result or the error is the work's own. */
export async function serializedPerRepository<T>(repositoryKey: string, work: () => Promise<T>): Promise<T> {
	const earlier = tails.get(repositoryKey) ?? Promise.resolve();
	const run = earlier.then(work);
	const tail = run.then(() => undefined, () => undefined);
	tails.set(repositoryKey, tail);
	try {
		return await run;
	} finally {
		// The map holds only repositories with a write in flight: the last one to finish removes the entry.
		if (tails.get(repositoryKey) === tail) tails.delete(repositoryKey);
	}
}

/** Repositories with a write queued or running (a test asks: it is empty when nothing is in flight). */
export const repositoriesInFlight = (): number => tails.size;
