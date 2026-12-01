// The recorders of the measuring phase (package 11): what is timed, and where. Nothing here decides a value (rules.ts does).
//  - the activity interceptor: S of every real execution of an activity, local or machine, as the worker sees it from the call of
//    the activity function to its result (the SDK's own start-to-close, minus the transport); Q is only observed (the Temporal server
//    runs in a container, its clock is not this host's, so Q is never a rule's input: R-Q uses the restart-to-first-poll time);
//  - the heartbeat recorder: the gap between two heartbeats of one activity attempt, taken at the activity's own `runtime` port;
//  - the stopwatches for an order and its confirmation, and for a worker's restart to its first poll.
import { Context } from "@temporalio/activity";
import type { ActivityInboundCallsInterceptor, ActivityInterceptorsFactory } from "@temporalio/worker";
import { readFileSync } from "node:fs";
import type { ActivityRuntime } from "../worker/activities/deps.ts";
import type { Regime, SampleSink } from "./samples.ts";

/** The regime of the moment. A child process (the executor) cannot share a variable with the driver, so it reads a one-word file. */
export type RegimeSource = () => Regime;
export const regimeFromFile = (file: string): RegimeSource => () => {
	try {
		return readFileSync(file, "utf8").trim() === "busy" ? "busy" : "idle";
	} catch {
		return "idle";
	}
};

/** A monotonic clock in seconds: durations never come from the wall clock, which may step. */
export type Now = () => number;
export const monotonicSeconds: Now = () => performance.now() / 1000;

/**
 * S of every activity the worker runs. `onlyMachine` limits Q observation to non-local activities (a local activity has no queue).
 * The sample is written after the activity ended, also when it failed (a failed call is a real call that took time; its attempt number is kept).
 */
export const activityRecorder = (sink: SampleSink, regime: RegimeSource, now: Now = monotonicSeconds): ActivityInterceptorsFactory => (ctx: Context) => {
	const inbound: ActivityInboundCallsInterceptor = {
		execute: async (input, next) => {
			const info = ctx.info;
			const queued = info.isLocal ? undefined : Math.max(0, (Date.now() - info.currentAttemptScheduledTimestampMs) / 1000);
			const started = now();
			try {
				return await next(input);
			} finally {
				const seconds = now() - started;
				sink.add({ key: info.activityType, kind: "S", seconds, regime: regime(), attempt: info.attempt });
				if (queued !== undefined) sink.add({ key: info.activityType, kind: "Q", seconds: queued, regime: regime(), attempt: info.attempt, tag: "observed" });
			}
		},
	};
	return { inbound };
};

/**
 * The activity runtime of a machine (worker/machine.ts MachinePorts.runtime) that records the gap between two heartbeats of one
 * attempt. `runtime()` is called once per activity execution, so each execution has its own last-beat time. The first beat has no gap.
 */
export const recordingRuntime = (base: () => ActivityRuntime, sink: SampleSink, regime: RegimeSource, now: Now = monotonicSeconds): (() => ActivityRuntime) => () => {
	const inner = base();
	const key = Context.current().info.activityType;
	let last: number | undefined;
	return {
		signal: inner.signal,
		previousDetails: () => inner.previousDetails(),
		heartbeat: (details) => {
			const at = now();
			if (last !== undefined) sink.add({ key, kind: "gap", seconds: at - last, regime: regime() });
			last = at;
			inner.heartbeat(details);
		},
	};
};

/** Times an order to its confirmation: `done` resolves when the confirmation is seen; the sample is the seconds from `start` to it. */
export const stopwatch = (now: Now = monotonicSeconds): { readonly start: () => () => number } => ({
	start: () => {
		const began = now();
		return () => now() - began;
	},
});

/** Arrival gaps of a periodic message, minus its nominal period: the jitter of a heartbeat that arrives at the API. */
export const jitterOf = (arrivalsSeconds: readonly number[], nominalSeconds: number): number[] =>
	arrivalsSeconds.slice(1).map((at, index) => at - (arrivalsSeconds[index] as number) - nominalSeconds);
