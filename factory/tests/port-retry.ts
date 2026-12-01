// A port that freePort() returned was free a moment ago, not at the instant docker binds it: between the two (a second or
// so: compose reads its files, creates the network and the volume, then binds) another process may take it, for example as
// the local port of one of its own outgoing connections. Observed in a full run: `failed to bind host port for
// 127.0.0.1:59464 ... address already in use` failed a whole test file. The class is "a resource chosen by looking and used
// later": it cannot be closed by choosing better, only by taking the choice again when the use fails for that reason.
import { freePort, removeOwned } from "../deploy/lib.ts";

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

/**
 * Runs `up` (which reads holder.port). When it fails because the port could not be bound, removes what the attempt left,
 * picks another free port into holder.port and tries again, at most PORT_ATTEMPTS times. Any other failure is thrown at once.
 */
export const upOnFreePort = async <T>(holder: PortHolder, up: () => Promise<T>, deps: PortRetryDeps = {}): Promise<T> => {
	const pick = deps.pick ?? freePort;
	const clear = deps.clear ?? ((runId: string) => removeOwned(runId));
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await up();
		} catch (error) {
			if (attempt >= PORT_ATTEMPTS || !PORT_TAKEN.test(error instanceof Error ? error.message : String(error))) throw error;
			await clear(holder.runId);
			holder.port = await pick();
		}
	}
};
