// A call over the network ends. A peer that accepted the connection and never answers (a server that hangs, a proxy that lost its
// upstream, a half-open connection after a network change) holds an `await fetch(...)` for ever, with nothing to say what is wrong:
// the activity that made the call outlasts its own timeouts and the run stands still. Every outbound HTTP call of the factory
// (worker, API client, join, proxy, embedder) runs inside `withDeadline`: the call gets a signal that aborts it, the body of the
// answer is read under the same signal, and an abort ends in a `CallTimeout`, an ordinary error that each caller maps to the
// transport failure it already has (the worker's `NetworkError`, the join's "server could not be reached", the proxy's 504).
//
// The deadline is a function, so a test hands one it aborts itself and no test waits on a clock; production uses the platform timer.

/** Makes the signal that aborts one call after `ms` milliseconds. */
export type CallDeadline = (ms: number) => AbortSignal;

/** The production deadline: the platform's timer. */
export const platformDeadline: CallDeadline = (ms) => AbortSignal.timeout(ms);

/** A call that was given `ms` milliseconds and had no complete answer by then. A transport failure: the peer may or may not have acted. */
export class CallTimeout extends Error {
	readonly ms: number;
	constructor(what: string, ms: number, cause?: unknown) {
		super(`${what} had no complete answer within ${ms} ms`, { cause });
		this.name = "CallTimeout";
		this.ms = ms;
	}
}

/**
 * Runs `run` with the signal of a call limited to `ms` (the whole exchange: connecting, sending, the answer's head and its body, so
 * `run` reads the body inside). An abort, from this deadline or from whatever else is wired to the signal, comes out as `CallTimeout`;
 * any other failure comes out as it is.
 */
export async function withDeadline<T>(deadline: CallDeadline | undefined, ms: number, what: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
	if (!Number.isFinite(ms) || ms <= 0) throw new RangeError(`the deadline of ${what} must be a positive number of milliseconds`);
	const signal = (deadline ?? platformDeadline)(ms);
	try {
		return await run(signal);
	} catch (error) {
		if (signal.aborted) throw new CallTimeout(what, ms, error);
		throw error;
	}
}
