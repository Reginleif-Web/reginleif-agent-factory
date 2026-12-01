// The one mechanism for a host port that a container publishes. A port that freePort() returned was free a moment ago, not at
// the instant docker binds it: between the two (a second or so: compose reads its files, creates the network and the volume,
// then binds) another process may take it, for example as the local port of one of its own outgoing connections. Observed in a
// full run: `failed to bind host port for 127.0.0.1:59464 ... address already in use` failed a whole test file. The class is
// "a resource chosen by looking and used later": it cannot be closed by choosing better, only by taking the choice again when
// the use fails for that reason, or by not choosing (ANY_PORT).
//
// Every place that needs a free host port goes through this file; tests/port-scan.test.ts fails on a raw freePort() anywhere
// else. Three ways, by what the place needs:
//  - it never connects to the port: publish ANY_PORT, docker picks a free one itself at the moment it binds (nothing to race);
//  - it connects to the port: claimPort() and upOnFreePort(), which starts again on another port when the bind fails;
//  - it is a process of its own (a server in the test): listen(0) and read the bound port back, never pick one first.
import { freePort, removeOwned } from "./lib.ts";

// A published port of 0 means "any free host port": docker chooses it when it binds.
export const ANY_PORT = 0;

// What docker and compose say when the published port cannot be bound (Docker Desktop on Windows, and the Linux wording).
export const PORT_TAKEN = /failed to bind host port|address already in use|port is already allocated|ports are not available/i;
export const PORT_ATTEMPTS = 5;

export interface PortHolder {
	port: number;
	readonly runId: string;
}

export interface PortRetryDeps {
	pick?: () => Promise<number>;
	/** Removes what the failed attempt created (a created, not started container, its network and volume). */
	clear?: (runId: string) => Promise<void>;
}

/** A port that is free now: the first pick, final only once `up` has bound it (upOnFreePort picks again when it could not). */
export const claimPort = (): Promise<number> => freePort();

/**
 * Runs `up` (which reads the holders' ports). When it fails because a port could not be bound, removes what the attempt left,
 * picks other free ports into the holders and tries again, at most PORT_ATTEMPTS times. Any other failure is thrown at once.
 * All holders belong to one run (one stack), so one removal clears the attempt.
 */
export const upOnFreePort = async <T>(holders: PortHolder | readonly PortHolder[], up: () => Promise<T>, deps: PortRetryDeps = {}): Promise<T> => {
	const list = Array.isArray(holders) ? (holders as readonly PortHolder[]) : [holders as PortHolder];
	const runId = list[0]?.runId;
	if (runId === undefined) throw new Error("upOnFreePort needs at least one port holder");
	const pick = deps.pick ?? freePort;
	const clear = deps.clear ?? ((id: string) => removeOwned(id));
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await up();
		} catch (error) {
			if (attempt >= PORT_ATTEMPTS || !PORT_TAKEN.test(error instanceof Error ? error.message : String(error))) throw error;
			await clear(runId);
			for (const holder of list) holder.port = await pick();
		}
	}
};
