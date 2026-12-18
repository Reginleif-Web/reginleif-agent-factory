// The watchdog of the live driver: every adapter call goes through `guard`, and a call that has not answered after
// WATCHDOG_MS is abandoned (the wrapper rejects with a WatchdogTimeout naming the call; the abandoned promise is left to run out).
// The driver stops at the first watchdog. The timer is the injected clock's, so a test needs no real wait.
import type { LiveClock } from "./clock.ts";

/** A call older than 6 minutes is abandoned: the measurement-runs rule ("watchdog at 6 minutes", measurement plan section 5). */
export const WATCHDOG_MS = 6 * 60 * 1000;

/** The wait for a best-effort cancel after a watchdog: shorter, because the run is already lost. Chosen, not measured. */
export const CANCEL_WATCHDOG_MS = 60 * 1000;

export class WatchdogTimeout extends Error {
	readonly call: string;
	readonly limitMs: number;
	constructor(call: string, limitMs: number) {
		super(`the call ${call} did not answer within ${limitMs / 1000} s and was abandoned`);
		this.name = "WatchdogTimeout";
		this.call = call;
		this.limitMs = limitMs;
	}
}

export interface Watchdog {
	/** Runs `fn`; rejects with WatchdogTimeout when it has not settled after `limitMs` (default WATCHDOG_MS) of the clock. */
	guard<T>(call: string, fn: () => Promise<T>, limitMs?: number): Promise<T>;
}

/** What the watchdog knows when it fires; the dump of what is in flight is written from it (evidence.ts). */
export interface WatchdogFired {
	readonly call: string;
	/** The ordinal of the guarded call in this program run, from 1. */
	readonly callNumber: number;
	readonly elapsedMs: number;
	readonly limitMs: number;
}

/** `onFire` runs (and is waited for) before the guard rejects, so the evidence is on disk before the driver stops; its failure never changes the outcome. */
export function createWatchdog(clock: LiveClock, onFire?: (fired: WatchdogFired) => Promise<void> | void): Watchdog {
	let calls = 0;
	return {
		guard<T>(call: string, fn: () => Promise<T>, limitMs: number = WATCHDOG_MS): Promise<T> {
			return new Promise<T>((resolve, reject) => {
				let settled = false;
				const callNumber = ++calls;
				const startedMs = clock.nowMs();
				const cancel = clock.after(limitMs, () => {
					if (settled) return;
					settled = true;
					const fired: WatchdogFired = { call, callNumber, elapsedMs: clock.nowMs() - startedMs, limitMs };
					void Promise.resolve()
						.then(() => onFire?.(fired))
						.catch(() => undefined)
						.then(() => reject(new WatchdogTimeout(call, limitMs)));
				});
				let pending: Promise<T>;
				try {
					pending = fn();
				} catch (error) {
					settled = true;
					cancel();
					reject(error);
					return;
				}
				pending.then(
					(value) => {
						if (settled) return;
						settled = true;
						cancel();
						resolve(value);
					},
					(error: unknown) => {
						// An abandoned call that fails later is ignored: nobody waits for it any more.
						if (settled) return;
						settled = true;
						cancel();
						reject(error);
					},
				);
			});
		},
	};
}
