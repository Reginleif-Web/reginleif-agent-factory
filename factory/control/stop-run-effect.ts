// The relay's effect for a `stop_run` order (database.md "Where a right can live", the live worker session row; temporal.md
// "Assessment, terms of limits and replacement"): the order is carried out by the worker of the machine that runs the agent, which
// receives it with its heartbeat and answers on the next one (worker/stop-orders.ts); the answer is an audit row of the API.
// This effect closes the order when that row appears. A worker that does not answer within `stop.orderSeconds` of the order is
// bypassed on the same machine: the control component writes the runner's stop-request file itself, and the runner ends the run.
// The wait is counted from the order's creation, so a relay that starts late, or a worker that was down for long, bypasses at once.
// It needs no workflow and no Temporal server.
import type { SettingsReader } from "../db/repo/settings.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import type { RelayEffects } from "./outbox-relay.ts";

export const STOP_SETTING_KEYS = ["stop.orderSeconds"] as const;

export interface StopRunEffectDeps {
	readonly settings: SettingsReader;
	/** True once the worker's confirmation of the order is on record (the audit row `worker.stop_run` of the order). */
	readonly confirmed: (orderId: string) => Promise<boolean>;
	/** Asks the runner of the execution to stop, on this machine, without the worker. Throws when it cannot (the order is then tried again). */
	readonly bypass: (executionId: string) => Promise<void>;
	readonly now?: () => number;
	readonly sleep?: (ms: number) => Promise<void>;
	/** How often the confirmation is looked for while the worker has time; the order's wait is counted in `now`, never by this. */
	readonly pollMs?: number;
}

const DEFAULT_POLL_MS = 1000;

/** `stop.orderSeconds` has no default: an unset or invalid value refuses the effect, so a missing setting is seen and never guessed. */
export const loadStopOrderSeconds = async (settings: SettingsReader): Promise<number> => {
	const value = (await settings.snapshot(STOP_SETTING_KEYS))["stop.orderSeconds"];
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error("setting stop.orderSeconds must be a positive number of seconds");
	return value;
};

export const createStopRunEffect = (deps: StopRunEffectDeps): RelayEffects["stopRun"] => {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
	return async (payload, row) => {
		const executionId = payload.execution_id;
		if (typeof executionId !== "string" || executionId === "") throw new Error("a stop_run order without an execution id");
		const seconds = await loadStopOrderSeconds(deps.settings);
		const deadline = (row.createdAt?.getTime() ?? now()) + seconds * 1000;
		for (;;) {
			if (await deps.confirmed(row.id)) return;
			if (now() >= deadline) break;
			await sleep(Math.min(pollMs, Math.max(1, deadline - now())));
		}
		await deps.bypass(executionId);
	};
};

/** The bypass of production: the stop-request file of the execution in the executions folder of this machine. */
export const folderBypass = (executionsRoot: string): StopRunEffectDeps["bypass"] => async (executionId) => {
	await new ExecutionFolder(executionsRoot, executionId).requestStop("stop_run_bypass");
};
