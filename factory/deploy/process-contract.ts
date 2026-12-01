// What Rig (`raf factory start|stop`, src/factory-processes.ts) and the three host processes agree on: the files under the factory root
// and how a stop request arrives. One module names them, so the executor (worker/), the API and the Control Worker stop the same way
// (modules.md "Executor start contract"): Rig removes `<root>/<name>.stop` before a start, writes it to ask for a stop, and the process
// ends by itself within the stop limit; only then does Rig fall back to killing the process tree by pid and creation time.
// Dependency-free on purpose: Rig's tests import it to prove the two sides name the same files.
import { access } from "node:fs/promises";
import { join } from "node:path";

/** The host processes of a machine, by the name that prefixes their files: `executor` is the worker (`worker/main.ts`). */
export const HOST_PROCESSES = ["executor", "api", "control"] as const;
export type HostProcess = (typeof HOST_PROCESSES)[number];

export const stopFileOf = (root: string, name: HostProcess): string => join(root, `${name}.stop`);
/** Pid plus creation time, written by Rig (`pid`, `pidCreated`, `commit`, `startedAt`). */
export const identityFileOf = (root: string, name: HostProcess): string => join(root, `${name}.json`);
/** The last bytes of the process's stderr, kept by Rig while it watches the start. */
export const stderrFileOf = (root: string, name: HostProcess): string => join(root, `${name}.stderr`);

/**
 * The marker that an owner token is waiting in the credential store: written by `deploy/provision.ts` before it stores the token, removed by
 * Rig (`raf factory status`) once it showed the token. It holds no secret; Rig looks for it instead of asking the store at every status.
 */
export const OWNER_TOKEN_FLAG_FILE = "owner-token.pending";
export const ownerTokenFlagOf = (root: string): string => join(root, OWNER_TOKEN_FLAG_FILE);

/** How often a process looks for its stop file. The stop contract allows 10 s; a look every second is a tenth of it and costs one stat. */
export const STOP_FILE_POLL_MS = 1000;

export interface StopFilePorts {
	readonly exists: (path: string) => Promise<boolean>;
	/** Calls `tick` every `ms` until the returned function is called. The timer never keeps the process alive. */
	readonly every: (tick: () => void, ms: number) => () => void;
}

export const realStopFilePorts: StopFilePorts = {
	exists: (path) => access(path).then(() => true, () => false),
	every: (tick, ms) => {
		const handle = setInterval(tick, ms);
		handle.unref();
		return () => clearInterval(handle);
	},
};

/**
 * Calls `onStop` once when the file appears, then stops looking. Returns a function that stops looking without calling it.
 * A look that fails to read is a look that found nothing: the next one tries again.
 */
export const watchStopFile = (path: string, onStop: () => void, ports: StopFilePorts = realStopFilePorts, everyMs: number = STOP_FILE_POLL_MS): (() => void) => {
	let done = false;
	let looking = false;
	const cancel = ports.every(() => {
		if (done || looking) return;
		looking = true;
		ports.exists(path).then((found) => {
			if (found && !done) { done = true; cancel(); onStop(); }
		}, () => undefined).finally(() => { looking = false; });
	}, everyMs);
	return () => { done = true; cancel(); };
};
