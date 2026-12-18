// The Control Worker's loop over the BLOCKED tasks of the chief engineer (temporal.md, the `AnswerBlock` row: "one bounded step per
// call, repeated by a Control Worker loop over the BLOCKED tasks of the chief engineer"; governance.md "Blocks and questions").
// Like the outbox relay it is a loop in the Control Worker process, not a workflow: it lists the tasks whose block waits for the
// engineer and calls the loop step `AnswerBlock` (catalog place `loop`, not a Temporal activity) for each, round after round, until the engineer's `resolve_block` decision
// is on its way and the workflow applies it (the task then leaves BLOCKED, or the owner is called and the handler changes).
//
// The loop decides nothing. What the engineer may answer, what goes to the owner and that a repeat writes nothing twice are
// the activity's (control/activities/answer-block.ts: routing in code, the run by an execution id of the task and the ledger step,
// one transaction for the ledger row, the decision and the notice), so a loop that calls too often, two Control Workers calling
// at once and a crash in the middle of a round change nothing: the second call finds the answer and returns `in_flight`.
// A task whose engineer cannot answer (`waiting`, G13) or whose run is still going (`pending`) is simply asked again next round.
import type { TaskRepository } from "../db/repo/tasks.ts";
import type { AnswerBlockResult } from "./activities/answer-block.ts";
import { realTimers, type RelayTimers } from "./outbox-relay.ts";

/** Chosen, not measured: tasks asked per round; a round that finds more continues after the last id, so none is starved. */
export const DEFAULT_BLOCK_BATCH = 20;
/** Chosen, not measured: the wait after a round that found no task to ask. A block is answered within seconds, not milliseconds; the activity is cheap while the engineer is away. */
export const DEFAULT_BLOCK_IDLE_MS = 5000;

export interface BlockLoopOptions {
	readonly repo: { readonly tasks: Pick<TaskRepository, "blockedForEngineer"> };
	/** The loop step `AnswerBlock`, bound to its repo, database and the engineer's wiring (`createEngineerSteps`, control/activities/index.ts). */
	readonly answer: (input: { taskId: string }) => Promise<AnswerBlockResult>;
	readonly timers?: RelayTimers;
	readonly batch?: number;
	/** Where a task whose step failed is reported (the error is never silent); defaults to the console. */
	readonly log?: (message: string, error: unknown) => void;
}

export interface BlockRoundResult {
	/** The tasks asked in this round, in id order, each with what the activity answered or the error it threw. */
	readonly asked: readonly { readonly taskId: string; readonly result: AnswerBlockResult | { readonly outcome: "failed"; readonly error: string } }[];
	/** True when the batch was full: more blocked tasks may be waiting after the last id. */
	readonly more: boolean;
}

const errorText = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 1000);

export const createBlockAnswerLoop = (options: BlockLoopOptions) => {
	const { repo, answer } = options;
	const timers = options.timers ?? realTimers;
	const batch = options.batch ?? DEFAULT_BLOCK_BATCH;
	const log = options.log ?? ((message: string, error: unknown) => { if (error === null) console.log(message); else console.error(message); });
	// The id the next round continues after: a full batch moves it on, so a task that never answers (an engineer's unusable output)
	// cannot keep the same first tasks in front of every round.
	let after: string | null = null;

	/** One round: asks the next batch of BLOCKED tasks of the engineer, one after the other; one task's failure never stops the rest. */
	const pressOnce = async (): Promise<BlockRoundResult> => {
		const tasks = await repo.tasks.blockedForEngineer(after, batch);
		const asked: { taskId: string; result: BlockRoundResult["asked"][number]["result"] }[] = [];
		for (const { id } of tasks) {
			try {
				asked.push({ taskId: id, result: await answer({ taskId: id }) });
			} catch (error) {
				log(`block answer loop: the step of task ${id} failed, it is asked again in a later round: ${errorText(error)}`, error);
				asked.push({ taskId: id, result: { outcome: "failed", error: errorText(error) } });
			}
		}
		const more = tasks.length === batch;
		after = more ? tasks[tasks.length - 1]!.id : null;
		return { asked, more };
	};

	/** Rounds until `signal` aborts; waits `idleMs` after a round that did not fill the batch. A round that fails (the database is away) is logged once per distinct message. */
	const run = async (signal: AbortSignal, idleMs: number = DEFAULT_BLOCK_IDLE_MS): Promise<void> => {
		let lastProblem: string | null = null;
		while (!signal.aborted) {
			let more = false;
			try {
				more = (await pressOnce()).more;
				if (lastProblem !== null) { log("block answer loop: asking again", null); lastProblem = null; }
			} catch (error) {
				const problem = errorText(error);
				if (problem !== lastProblem) { log(`block answer loop: a round failed, trying again after the idle wait: ${problem}`, error); lastProblem = problem; }
			}
			if (!more) await timers.sleep(idleMs, signal);
		}
	};

	return { pressOnce, run };
};

export type BlockAnswerLoop = ReturnType<typeof createBlockAnswerLoop>;
