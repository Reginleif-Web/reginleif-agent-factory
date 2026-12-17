// A runtime bound on one call of something a Control Worker loop waits for (temporal.md "Loop steps").
//
// The class: a call with no bound can stall its loop forever. The loops of the Control Worker are single sequential rounds (the block loop asks
// one task after another, the relay delivers one row after another), so one call that never returns holds every later one, and nothing says so:
// the loop is alive, the heartbeat of a relay row even keeps its lease. Temporal bounds an activity by its S and C; a plain function or a client
// call has none, so the bound is made here and applied where the call is made (never left to the callee).
//
// A call that runs out its deadline is abandoned: its promise is let go and its late result or failure is dropped. The call is told to stop
// (an AbortSignal passed to the step, aborted at the deadline) so one that can be cancelled ends; one that cannot stays running, and then it is
// the only call of its key: a later pass at the same key starts no second call (`boundStep` below) until the hung one ends or the window C has
// passed. Every call bounded this way is also idempotent by its key (a repeat never starts a second run, a second workflow or a second row),
// so the loop's next pass calls it again and meets what the abandoned call managed to write.
//
// Time is injected (`DeadlineTimer`, `now`), so a test drives a never-returning call with a fake clock and waits for nothing.

export class StepTimeoutError extends Error {
	readonly what: string;
	readonly seconds: number;
	constructor(what: string, seconds: number) {
		super(`${what} did not return within ${seconds} s`);
		this.name = "StepTimeoutError";
		this.what = what;
		this.seconds = seconds;
	}
}

export const isStepTimeout = (error: unknown): error is StepTimeoutError => error instanceof StepTimeoutError;

/** Resolves after `ms`, or at once when `signal` aborts (the call it was bounding has returned). */
export interface DeadlineTimer {
	readonly after: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** The production timer. Unref'd: a call that never returns does not keep the process alive past its own stop. */
export const realDeadlineTimer: DeadlineTimer = {
	after: (ms, signal) => new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const handle = setTimeout(done, ms);
		handle.unref();
		function done() { clearTimeout(handle); signal.removeEventListener("abort", done); resolve(); }
		signal.addEventListener("abort", done, { once: true });
	}),
};

/** Runs `call` and rejects with a StepTimeoutError when it has not settled within `seconds`. The call's own failure is passed on as it is. */
export const withDeadline = <T>(call: () => Promise<T>, seconds: number, what: string, timer: DeadlineTimer = realDeadlineTimer): Promise<T> =>
	new Promise<T>((resolve, reject) => {
		const finished = new AbortController();
		let settled = false;
		void timer.after(Math.round(seconds * 1000), finished.signal).then(() => {
			if (settled) return;
			settled = true;
			reject(new StepTimeoutError(what, seconds));
		});
		// The call is started inside the promise so a synchronous throw is a rejection, and both outcomes are handled here: an abandoned call that fails later is no unhandled rejection.
		(async () => call())().then(
			(value) => { if (settled) return; settled = true; finished.abort(); resolve(value); },
			(error: unknown) => { if (settled) return; settled = true; finished.abort(); reject(error); },
		);
	});

/**
 * Calls of one key that timed out one after another. A series starts with the first call that timed out (the time that call was started) and ends with
 * any call of the key that returns or fails by itself. It has run out its window when a call times out at least `windowSeconds` after the start of the series.
 */
export const createTimeoutSeries = (windowSeconds: number) => {
	const started = new Map<string, number>();
	return {
		/** A call of `key` that was started at `startedAt` (ms) has just timed out, at `now` (ms): true when the series now spans the whole window. */
		hit: (key: string, startedAt: number, now: number): boolean => {
			const from = started.get(key) ?? startedAt;
			started.set(key, from);
			return now - from >= windowSeconds * 1000;
		},
		/** The call returned or failed by itself, or the series was ended: the next timeout starts a new series. */
		clear: (key: string): void => { started.delete(key); },
		size: (): number => started.size,
	};
};

/** The bound of one step: its S (one call) and C (the window within which repeated timeouts end the work). */
export interface StepBound {
	readonly seconds: number;
	readonly windowSeconds: number;
}

export interface BoundStepOptions<I, R> {
	readonly name: string;
	readonly bound: StepBound;
	/** The key a series of timeouts is counted for: what makes two calls "the same work" (a task, a request); at most one call per key is in flight. */
	readonly keyOf: (input: I) => string;
	/** `signal` is aborted when the call times out or is let go: a step that can stop its work (a request, a spawn) listens to it. */
	readonly step: (input: I, signal: AbortSignal) => Promise<R>;
	/** What the loop sees when a call timed out: a result of the step's own type that says the work waits (never a thrown error). */
	readonly timedOut: () => R;
	/** Ends the work the hung calls were doing the way the step's own failure ends it; called once when the series has run out its window. Bounded by S too. */
	readonly abandon: (input: I) => Promise<void>;
	readonly timer?: DeadlineTimer;
	/** Milliseconds; defaults to the wall clock. */
	readonly now?: () => number;
	readonly log?: (message: string, error: unknown) => void;
}

/**
 * The step with a deadline of S per call. A call that times out returns `timedOut()` and is repeated by the loop's next pass (the step is
 * idempotent by its key). At most one call per key is in flight: a pass at a key whose earlier call has not ended starts no second call and
 * returns `timedOut()` (a call that timed out and still runs counts toward the window like one that times out now), so a call that hangs never
 * piles up concurrent calls for the same work. When calls of one key keep timing out until C has passed since the first one was started, the
 * hung call is let go (its signal aborted), the work is abandoned (`abandon`), the series ends, and the next pass starts it afresh. A failure of
 * the step that is not a timeout passes through unchanged.
 */
export const boundStep = <I, R>(options: BoundStepOptions<I, R>): ((input: I) => Promise<R>) => {
	const series = createTimeoutSeries(options.bound.windowSeconds);
	const now = options.now ?? Date.now;
	const log = options.log ?? ((message: string, error: unknown) => { if (error === null) console.log(message); else console.error(message); });
	// The call of each key that has not ended yet.
	const flights = new Map<string, { readonly controller: AbortController; timedOut: boolean }>();

	// The series has run out its window: the hung call is let go and the work it was doing is ended; a failure of that is logged and never stops the loop.
	const letGo = async (key: string, input: I, flight: { readonly controller: AbortController }): Promise<void> => {
		series.clear(key);
		flight.controller.abort(new StepTimeoutError(options.name, options.bound.seconds));
		if (flights.get(key) === flight) flights.delete(key);
		try {
			await withDeadline(() => options.abandon(input), options.bound.seconds, `${options.name} abandon`, options.timer);
			log(`${options.name} for ${key}: calls kept timing out for ${options.bound.windowSeconds} s; the run was ended as failed and the work starts afresh on the next pass`, null);
		} catch (abandonError) {
			log(`${options.name} for ${key}: calls kept timing out for ${options.bound.windowSeconds} s and the run could not be ended: ${abandonError instanceof Error ? abandonError.message : String(abandonError)}`, abandonError);
		}
	};

	return async (input) => {
		const key = options.keyOf(input);
		const startedAt = now();
		const running = flights.get(key);
		if (running !== undefined) {
			// This pass starts no call. One still within its S is the other caller's; one that timed out and still has not ended is counted.
			if (!running.timedOut) return options.timedOut();
			log(`${options.name} for ${key}: the earlier call is still running, no second call is started`, null);
			if (series.hit(key, startedAt, now())) await letGo(key, input, running);
			return options.timedOut();
		}
		const flight = { controller: new AbortController(), timedOut: false };
		flights.set(key, flight);
		const call = (async () => options.step(input, flight.controller.signal))();
		const over = (): void => { if (flights.get(key) === flight) flights.delete(key); };
		call.then(over, over);
		try {
			const result = await withDeadline(() => call, options.bound.seconds, options.name, options.timer);
			series.clear(key);
			return result;
		} catch (error) {
			if (!isStepTimeout(error)) { series.clear(key); throw error; }
			flight.timedOut = true;
			// A call that can stop does and frees its key; one that cannot stays the key's only call until it ends or C has passed.
			flight.controller.abort(error);
			log(`${options.name} for ${key}: a call did not return within ${options.bound.seconds} s, it is called again on the next pass`, error);
			if (series.hit(key, startedAt, now())) await letGo(key, input, flight);
			return options.timedOut();
		}
	};
};
