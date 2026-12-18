// The gate sweep (temporal.md "Wake-ups"): the one cause of a wake that is no write of anyone. An agent's usage-limit gate carries a reset time
// (`agents.configuration.gateResetAt`) and clears itself at that time, as far as the router reads it, but nothing changes in PostgreSQL then, so
// a task parked on `gate` (NoEligibleAgent) would wait for a wake that never comes. This loop materialises the end of a gate: it lifts the gates whose
// reset time has passed (af_0023_settle_expired_gates), and that write to `agents` is a cause like any other, so the database writes the wake rows
// of the waiting tasks in the same transaction. No timer lives in a workflow.
import type { AgentRepository } from "../db/repo/agents.ts";
import { realTimers, type RelayTimers } from "./outbox-relay.ts";

/**
 * Seconds between two passes. Chosen, not measured: a task waits for a gate for as long as the limit lasts (minutes to hours, `limit.maxWait`),
 * so a wake that is late by up to this long costs nothing that matters, and a pass is one UPDATE over a handful of agents that touches no row
 * while no gate has run out.
 */
export const GATE_SWEEP_SECONDS = 30;

export interface GateSweepOptions {
	readonly repo: { readonly agents: Pick<AgentRepository, "settleExpiredGates"> };
	readonly intervalSeconds?: number;
	readonly timers?: RelayTimers;
	readonly log?: (message: string, error: unknown) => void;
}

export const createGateSweep = (options: GateSweepOptions) => {
	const timers = options.timers ?? realTimers;
	const seconds = options.intervalSeconds ?? GATE_SWEEP_SECONDS;
	const log = options.log ?? ((message: string, error: unknown) => { if (error === null) console.log(message); else console.error(message); });
	/** One pass: the number of gates lifted. */
	const pressOnce = async (): Promise<number> => {
		const lifted = await options.repo.agents.settleExpiredGates();
		if (lifted > 0) log(`gate sweep: lifted ${lifted} usage-limit gate(s) whose reset time has passed`, null);
		return lifted;
	};
	const run = async (signal: AbortSignal): Promise<void> => {
		while (!signal.aborted) {
			try {
				await pressOnce();
			} catch (error) {
				log(`gate sweep: a pass failed, trying again after the interval: ${error instanceof Error ? error.message : String(error)}`, error);
			}
			await timers.sleep(seconds * 1000, signal);
		}
	};
	return { pressOnce, run };
};
