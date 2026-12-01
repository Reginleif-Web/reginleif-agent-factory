// The clock and the timers of the live driver, as one port: every wait, every timeout and every timing of the driver goes through
// it, so a test moves its own virtual time and never waits. The real one is the system clock and `setTimeout`.
// Nothing here is measured: it only reads time and schedules callbacks.

export interface LiveClock {
	/** Milliseconds since the epoch. */
	nowMs(): number;
	/** Resolves after `ms` of this clock's time. */
	sleep(ms: number): Promise<void>;
	/** Runs `fn` once after `ms`; the returned function cancels it (a no-op after it fired). */
	after(ms: number, fn: () => void): () => void;
}

export const systemLiveClock: LiveClock = {
	nowMs: () => Date.now(),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	after: (ms, fn) => {
		const handle = setTimeout(fn, ms);
		return () => clearTimeout(handle);
	},
};

export const isoOf = (ms: number): string => new Date(ms).toISOString();

/** Seconds between two readings of a clock, to millisecond precision. */
export const secondsBetween = (fromMs: number, toMs: number): number => Math.round(toMs - fromMs) / 1000;
