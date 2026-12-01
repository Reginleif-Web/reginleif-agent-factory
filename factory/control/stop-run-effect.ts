// The relay's effect for a `stop_run` order (database.md "Where a right can live", the live worker session row; temporal.md
// "Orders of the outbox"). The order reaches the machine that runs the agent two ways, and either one is enough:
//   - at once, as the activity StopExecution on the machine's queue (control/machine-orders.ts): the worker kills the run's process
//     tree by identity and answers; the control component records the answer as the order's confirmation;
//   - on the worker's next heartbeat (worker/stop-orders.ts), which lists the open orders and returns its confirmation: the fallback
//     when Temporal cannot be reached.
// Both end in the same audit row `worker.stop_run` of the order, written once (workers.confirmStop), and the worker's kill is
// idempotent, so an order delivered by both ways is one kill and one confirmation.
//
// The reaction never waits for Temporal: this effect only starts the Temporal way, and a failure of it is logged and leaves the
// heartbeat way. The effect closes the order when the confirmation appears. A worker that has not answered within `stop.orderSeconds`
// of the order is bypassed on the same machine: the control component writes the runner's stop-request file itself, and the runner
// ends the run. The wait is counted from the order's creation, so a relay that starts late, or a worker that was down for long,
// bypasses at once.
import { randomUUID } from "node:crypto";
import type { SettingsReader } from "../db/repo/settings.ts";
import type { Repo } from "../db/repo/index.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import type { MachineOrders } from "./machine-orders.ts";
import type { RelayEffects } from "./outbox-relay.ts";

export const STOP_SETTING_KEYS = ["stop.orderSeconds"] as const;

/** The order as the worker and the audit row know it. */
export interface StopOrderRef {
	readonly orderId: string;
	readonly runId: string;
	readonly executionId: string;
}

export interface StopRunEffectDeps {
	readonly settings: SettingsReader;
	/** True once the worker's confirmation of the order is on record (the audit row `worker.stop_run` of the order). */
	readonly confirmed: (orderId: string) => Promise<boolean>;
	/** Asks the runner of the execution to stop, on this machine, without the worker. Throws when it cannot (the order is then tried again). */
	readonly bypass: (executionId: string) => Promise<void>;
	/**
	 * The Temporal way: runs StopExecution on the machine of the run and returns its answer; undefined when no machine is known for the
	 * run (nothing to send). Never awaited by the reaction; a rejection only leaves the heartbeat way.
	 */
	readonly dispatch?: (order: StopOrderRef) => Promise<{ readonly confirmed: boolean } | undefined>;
	/** Records the confirmation the activity returned (workers.confirmStop; a repeat writes nothing). */
	readonly confirm?: (order: StopOrderRef) => Promise<void>;
	/** Where a failed Temporal way is reported; the order itself carries on by the heartbeat. */
	readonly onDispatchError?: (error: unknown, order: StopOrderRef) => void;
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

	// The Temporal way, started once per delivery and never awaited: it cannot delay the confirmation look, the bypass or the row.
	const viaTemporal = (order: StopOrderRef): void => {
		const { dispatch, confirm } = deps;
		if (dispatch === undefined || confirm === undefined) return;
		void (async () => {
			const answer = await dispatch(order);
			if (answer?.confirmed === true) await confirm(order);
		})().catch((error: unknown) => deps.onDispatchError?.(error, order));
	};

	return async (payload, row) => {
		const executionId = payload.execution_id;
		if (typeof executionId !== "string" || executionId === "") throw new Error("a stop_run order without an execution id");
		const runId = typeof payload.run_id === "string" ? payload.run_id : "";
		const seconds = await loadStopOrderSeconds(deps.settings);
		const deadline = (row.createdAt?.getTime() ?? now()) + seconds * 1000;
		let sent = false;
		for (;;) {
			if (await deps.confirmed(row.id)) return;
			if (!sent) { sent = true; viaTemporal({ orderId: row.id, runId, executionId }); }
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

/**
 * The Temporal way of production: the worker of the run is read from PostgreSQL, StopExecution goes to its queue (contracts/machine-queue.ts), and a confirmed answer is written as the order's one audit row (the same row the worker's heartbeat result writes).
 */
export const temporalStop = (repo: Pick<Repo, "workers">, orders: MachineOrders): Pick<StopRunEffectDeps, "dispatch" | "confirm"> => ({
	dispatch: async (order) => {
		const workerId = await repo.workers.workerOfExecution(order.executionId);
		return workerId === undefined ? undefined : orders.stopExecution(workerId, order.orderId, order.executionId);
	},
	confirm: async (order) => {
		await repo.workers.confirmStop(order, { path: "temporal", workerId: null, actor: { id: randomUUID(), actorId: null, requestId: null, principal: null } });
	},
});
