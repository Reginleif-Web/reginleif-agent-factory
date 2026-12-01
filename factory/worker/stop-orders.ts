// How the stop orders of the server reach this machine and come back (database.md "Where a right can live": delivered at least
// once, applied once; "a worker executes pending stop orders before anything else when it starts"). The worker holds no database
// access, so the orders ride on the heartbeat it already sends to the API: the answer lists the `stop_run` orders still open for
// the runs of this machine, and the next heartbeat carries the results. An order the server still lists is carried out again (the
// kill is idempotent, stop-run.ts); only a confirmed result closes it on the server's side. Nothing here waits for Temporal.
import type { StopResultView, WorkerApi } from "./client.ts";
import { carryOutStopOrder, type StopRunPorts } from "./stop-run.ts";

export type StopLog = (event: string, fields?: Readonly<Record<string, unknown>>) => void;

export interface StopOrderService {
	/** One heartbeat: reports the live runs and the confirmed results of earlier orders, carries out the orders in the answer. Returns how many it carried out. */
	serve(workerId: string): Promise<number>;
	/** Repeats `serve` until no order is left (bounded), so every pending order is carried out and reported before the worker serves anything else. */
	drain(workerId: string): Promise<void>;
}

/** Orders that arrive while orders are carried out are picked up by the next heartbeat; a drain is bounded so a broken order cannot hold the start forever. */
const DRAIN_ROUNDS = 5;

export function createStopOrderService(deps: { readonly api: WorkerApi; readonly ports: StopRunPorts; readonly aliveRuns: () => Promise<string[]>; readonly onServerTime: (serverTime: Date) => void; readonly log: StopLog }): StopOrderService {
	const results: StopResultView[] = [];
	let serving: Promise<number> | null = null;

	const once = async (workerId: string): Promise<number> => {
		const sent = results.splice(0);
		let answer;
		try {
			answer = await deps.api.heartbeat(workerId, await deps.aliveRuns(), sent);
		} catch (error) {
			results.unshift(...sent);
			throw error;
		}
		deps.onServerTime(answer.serverTime);
		const orders = answer.stopOrders ?? [];
		for (const order of orders) {
			const outcome = await carryOutStopOrder(deps.ports, order);
			deps.log("stop-order", { orderId: order.orderId, runId: order.runId, executionId: order.executionId, confirmed: outcome.confirmed, killed: outcome.killed, reason: outcome.reason });
			if (outcome.confirmed) results.push({ orderId: order.orderId, confirmed: true });
		}
		return orders.length;
	};

	// One serve at a time: two heartbeats working on the same order would only repeat an idempotent kill, but would also report it twice.
	const serve = (workerId: string): Promise<number> => {
		if (serving !== null) return serving;
		const running = once(workerId).finally(() => {
			serving = null;
		});
		serving = running;
		return running;
	};

	return {
		serve,
		async drain(workerId) {
			for (let round = 0; round < DRAIN_ROUNDS; round++) {
				const carried = await serve(workerId);
				// A round that carried nothing out has reported the last results already (they went with its heartbeat).
				if (carried === 0 && results.length === 0) return;
			}
		},
	};
}
