// The Control Worker's loop over the right requests that wait for the chief engineer (temporal.md "Loop steps", the `AskChiefEngineer` row:
// "one bounded step per call, repeated by its caller with the same request id"; governance.md "Rights", "Ordinary sessions"; api.md
// `POST /rights/requests`: "the rest becomes a chief engineer run on the handling task").
// Like the block loop and the outbox relay it is a loop in the Control Worker process, not a workflow: it lists the requests that have no
// answer row yet and calls the loop step `AskChiefEngineer` (catalog place `loop`, not a Temporal activity) for each, round after round,
// until the request has its row. Without it nothing in production calls the step and every request of an agent waits for ever.
//
// The loop decides nothing. What the engineer may grant, what goes to the owner (the owner's list, G15), that a refused request is refused again,
// that an empty regulation grants nothing (G6) and that a repeat writes nothing twice are the step's (control/activities/chief-engineer.ts: routing in
// code, the run by an execution id of the request, one immutable `right_answers` row, the grant row in the same transaction), so a loop that calls
// too often, two Control Workers calling at once and a crash in the middle of a round change nothing: the row is unique per request, and the run of
// a request that was started before the crash is continued by its key, not started again.
//
// A request has no deadline of its own. The permission hook gives up before its tool's limit and answers "deny, request still waiting"; the agent asks
// again by the request number and a grant of the participant stands for the next call and the next attempt (governance.md). An unavailable engineer
// leaves the request waiting, nobody is told, and "each is answered once when it is back" (G13, G14), so a request the hook has already left is still
// answered, and a request that is answered is never listed again. The one exception is a request whose handling task was deleted: nobody can use the answer.
// Each call is bounded by the `S` of the step (control/step-deadline.ts, made by `createEngineerSteps`), so one request whose call hangs cannot hold
// the later ones; it returns `waiting` with the reason `step_timeout` and is asked again in the next round.
import type { RightRequestRepo } from "../db/repo/rights.ts";
import type { AskChiefEngineerInput, AskChiefEngineerResult } from "./activities/chief-engineer.ts";
import { realTimers, type RelayTimers } from "./outbox-relay.ts";

/** Chosen, not measured: requests asked per round; a round that finds more continues after the last id, so none is starved. */
export const DEFAULT_RIGHTS_BATCH = 20;
/**
 * Chosen, not measured: the wait after a round that found no request to ask. An agent is waiting for the answer: the permission hook polls the request
 * once a second (features/factory/hooks/permission.ts POLL_INTERVAL_MS) for about 50 s, so a longer idle wait would make the loop the slow part of
 * every answer, and a round with nothing to ask is one indexed query.
 */
export const DEFAULT_RIGHTS_IDLE_MS = 1000;

export interface RightsLoopOptions {
	readonly repo: { readonly rightRequests: Pick<RightRequestRepo, "waitingForEngineer"> };
	/** The loop step `AskChiefEngineer`, bound to its repo, database and the engineer's wiring and to its deadlines (`createEngineerSteps`, control/activities/index.ts). */
	readonly ask: (input: AskChiefEngineerInput) => Promise<AskChiefEngineerResult>;
	readonly timers?: RelayTimers;
	readonly batch?: number;
	/** Where a request whose step failed is reported (the error is never silent); defaults to the console. */
	readonly log?: (message: string, error: unknown) => void;
}

export interface RightsRoundResult {
	/** The requests asked in this round, in id order, each with what the step answered or the error it threw. */
	readonly asked: readonly { readonly requestId: string; readonly result: AskChiefEngineerResult | { readonly outcome: "failed"; readonly error: string } }[];
	/** True when the batch was full: more waiting requests may follow the last id. */
	readonly more: boolean;
}

const errorText = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 1000);

export const createRightsRequestLoop = (options: RightsLoopOptions) => {
	const { repo, ask } = options;
	const timers = options.timers ?? realTimers;
	const batch = options.batch ?? DEFAULT_RIGHTS_BATCH;
	const log = options.log ?? ((message: string, error: unknown) => { if (error === null) console.log(message); else console.error(message); });
	// The id the next round continues after: a full batch moves it on, so a request that never answers (an engineer's unusable output)
	// cannot keep the same first requests in front of every round.
	let after: string | null = null;

	/** One round: asks the next batch of waiting requests, one after the other; one request's failure never stops the rest. */
	const pressOnce = async (): Promise<RightsRoundResult> => {
		const requests = await repo.rightRequests.waitingForEngineer(after, batch);
		const asked: { requestId: string; result: RightsRoundResult["asked"][number]["result"] }[] = [];
		for (const { id } of requests) {
			try {
				asked.push({ requestId: id, result: await ask({ requestId: id }) });
			} catch (error) {
				log(`rights request loop: the step of request ${id} failed, it is asked again in a later round: ${errorText(error)}`, error);
				asked.push({ requestId: id, result: { outcome: "failed", error: errorText(error) } });
			}
		}
		const more = requests.length === batch;
		after = more ? requests[requests.length - 1]!.id : null;
		return { asked, more };
	};

	/** Rounds until `signal` aborts; waits `idleMs` after a round that did not fill the batch. A round that fails (the database is away) is logged once per distinct message. */
	const run = async (signal: AbortSignal, idleMs: number = DEFAULT_RIGHTS_IDLE_MS): Promise<void> => {
		let lastProblem: string | null = null;
		while (!signal.aborted) {
			let more = false;
			try {
				more = (await pressOnce()).more;
				if (lastProblem !== null) { log("rights request loop: asking again", null); lastProblem = null; }
			} catch (error) {
				const problem = errorText(error);
				if (problem !== lastProblem) { log(`rights request loop: a round failed, trying again after the idle wait: ${problem}`, error); lastProblem = problem; }
			}
			if (!more) await timers.sleep(idleMs, signal);
		}
	};

	return { pressOnce, run };
};

export type RightsRequestLoop = ReturnType<typeof createRightsRequestLoop>;
