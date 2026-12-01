// Waits for work that only moves when the fake clock does (a workflow's own timers), with a bound in virtual time. A wait without
// a bound turns a defect that stops the work (a queue nobody serves, a signal that never comes) into a hang instead of a failure;
// the bound is the longest the operation itself can take, named by the caller from the operation's own timers (never a wall-clock wait).
import type { TestWorkflowEnvironment } from "@temporalio/testing";

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

export interface SettleOptions {
	/** The longest the operation takes in virtual time: derived from its timers (a pace, a backoff series, an outage length). */
	readonly budgetMs: number;
	/** Virtual time passed per round. */
	readonly stepMs: number;
	/** Names the operation in the failure. */
	readonly label: string;
	/** Runs before each round (a look at the workflow while it waits). */
	readonly onRound?: () => Promise<void>;
}

/** Awaits `work` while the fake clock moves; a failing `work` is returned, not thrown; fails with `label` when the budget runs out first. */
export const settleWithin = async <T>(env: Pick<TestWorkflowEnvironment, "sleep">, work: Promise<T>, options: SettleOptions): Promise<Settled<T>> => {
	let done = false;
	const watched = work.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error })).finally(() => { done = true; });
	for (let waited = 0; !done; waited += options.stepMs) {
		if (waited > options.budgetMs) throw new Error(`${options.label}: not settled within ${options.budgetMs} ms of virtual time`);
		await options.onRound?.();
		await env.sleep(options.stepMs);
	}
	return watched;
};
