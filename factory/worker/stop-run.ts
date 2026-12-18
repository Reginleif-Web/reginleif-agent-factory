// Carrying out a `stop_run` order (database.md "Where a right can live", the live worker session row; personnel.md "Critical
// events"): the run's process tree is killed by its identity (pid plus creation time), the end is verified, and the order is
// answered. It is the same kill-and-verify the Git gate and the recovery already use (`endUnit`, recovery.ts: the containment
// unit's leader killed by identity, the leader then checked gone by identity, a recycled pid never touched); nothing here kills
// or verifies on its own.
//
// What this module adds is the order's own rule:
//   - the run's stop request is written first, so a runner that has not released its agent yet never does, and one that has
//     ends it on its next poll even if the kill below were lost;
//   - the end is confirmed only when the unit is verified dead AND the folder shows the run over (an exit file, or a runner
//     that is gone). A runner that is still alive after the kill, or an unreadable folder, is "not confirmed": the answer says so
//     and the order is delivered again;
//   - the order is idempotent: a repeat finds the unit gone and the run over, kills nothing and confirms again.
import type { Provider } from "../contracts/providers.ts";
import { decide, endUnit, type RecoveryPorts, type Waiter, unitIsLive } from "./recovery.ts";

export interface StopOrder {
	/** The outbox row of the order. */
	readonly orderId: string;
	readonly runId: string;
	readonly executionId: string;
}

export interface StopOutcome {
	readonly confirmed: boolean;
	/** Plain facts for the log; never a secret. */
	readonly reason: string;
	/** True when this call ended a live unit (false: it was gone already, a repeat). */
	readonly killed: boolean;
}

export interface StopRunPorts {
	readonly recovery: RecoveryPorts;
	/** The provider of the run as the ledger holds it; null when this machine never prepared the execution. */
	readonly providerOf: (executionId: string) => Promise<Provider | null>;
	readonly wait: Waiter;
}

/** A runner whose agent was just killed writes its end within a moment; the look repeats this many times at this spacing. */
const SETTLE_POLLS = 25;
const SETTLE_POLL_MS = 200;
/** A unit recorded after the first look (a runner that was between its stop check and its unit file) is ended in another round. */
const ROUNDS = 3;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// An order reaches this machine two ways (the StopExecution activity and the heartbeat's order list, database.md "Where a right can
// live"), so two stops of one execution can run at the same moment. They run one after the other: the second finds the unit gone
// and kills nothing, so one order is one kill however it was delivered.
const inFlight = new Map<string, Promise<unknown>>();

export async function stopRun(ports: StopRunPorts, executionId: string): Promise<StopOutcome> {
	const previous = inFlight.get(executionId) ?? Promise.resolve();
	const run = previous.then(() => undefined, () => undefined).then(() => stopOnce(ports, executionId));
	inFlight.set(executionId, run);
	try {
		return await run;
	} finally {
		if (inFlight.get(executionId) === run) inFlight.delete(executionId);
	}
}

async function stopOnce(ports: StopRunPorts, executionId: string): Promise<StopOutcome> {
	const provider = (await ports.providerOf(executionId)) ?? "claude";
	// `killed` is judged at the order, before the stop request is written: once it is on file the runner may end its agent on its own
	// poll while the kill is still looking the unit up (a slow process table under load), and the order would wrongly report no kill.
	let killed = provider === "claude" ? await unitIsLive(ports.recovery, executionId, ports.wait).catch(() => false) : false;
	for (let round = 0; round < ROUNDS; round++) {
		if (provider === "claude") {
			// The request file is for a runner that has not started the agent yet; a folder that does not exist is no run to stop.
			await ports.recovery.open(executionId).requestStop("stop_run").catch(() => undefined);
		}
		const end = await endUnit(ports.recovery, executionId, provider, ports.wait);
		if (!end.dead) return { confirmed: false, reason: end.reason, killed };
		killed ||= end.killed;
		for (let poll = 0; poll <= SETTLE_POLLS; poll++) {
			const verdict = await decide(ports.recovery, executionId, provider);
			// collect: the run's exit is written; died: its runner is gone with no exit; start: it never ran (the request file stops a later start).
			if (verdict.action === "collect" || verdict.action === "died" || verdict.action === "start") return { confirmed: true, reason: verdict.action, killed };
			if (verdict.action === "unclear") return { confirmed: false, reason: `unclear: ${verdict.evidence.join("; ")}`, killed };
			if (poll < SETTLE_POLLS) await ports.wait(SETTLE_POLL_MS);
		}
	}
	return { confirmed: false, reason: "the runner is still alive after the kill of its unit", killed };
}

/** One order, never throwing: a failure of the look is "not confirmed", so the order stays and comes again. */
export async function carryOutStopOrder(ports: StopRunPorts, order: StopOrder): Promise<StopOutcome> {
	try {
		return await stopRun(ports, order.executionId);
	} catch (error) {
		return { confirmed: false, reason: errorText(error), killed: false };
	}
}
