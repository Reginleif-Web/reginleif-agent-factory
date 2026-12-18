// The main lifecycle path of TaskWorkflow (temporal.md "Main path", "Verification", "Retry classes", "Run end"): CREATED to a
// final state through the control activities and the machine activities of the machine that holds the run. Workflow code: only
// `@temporalio/workflow`, types and other workflow modules; no clock, randomness or I/O.
//
// The driver runs beside the decision Updates. Both change the one in-memory state, and every change the driver makes goes through
// `host.commit`, which holds the Update lock, checks that the state is still the one the step started from (a decision may have moved
// it meanwhile), writes the event and the `tasks` projection with PersistTaskEvent and only then changes the memory. A step whose
// commit lost the race simply reports progress: the loop reads the new state and decides again.
import {
	ActivityFailure, ApplicationFailure, CancellationScope, condition, isCancellation, proxyActivities,
	type ActivityOptions,
} from "@temporalio/workflow";
import type { ControlActivities } from "../control/activities/index.ts";
import type { TransitionEffect } from "../db/repo/decisions.ts";
import type { ActivityCatalog, ActivityName } from "../control/activity-catalog.ts";
import { ATTEMPT_MAX_KEY, AUTO_FIX_MAX_KEY, REWORK_MAX_ROUNDS_KEY } from "../control/lifecycle-settings.ts";
import { taskBranch } from "../contracts/branches.ts";
import { runCrossed, type BudgetLimits, type RunBudgetState, type UsageFigures } from "../contracts/run-budget.ts";
import { patchGate } from "./patch-gate.ts";
import { historyPressed, INFRA_STRETCH_PATCH, maxEventsOf, STRETCH_MAX_DOUBLINGS } from "./rollover.ts";
import { stableId } from "./stable-id.ts";
import { blockTask, FORWARD_EXITS, moveTo } from "./task-matrix.ts";
import type { BlockCause } from "../rights/blocks.ts";
import { CONTRACT_VERSION, hasLiveRun, isFinal, type BlockHandler, type BlockKind, type RunRole, type TaskState, type TaskStatus } from "./task-state.ts";

/** Settings of the lifecycle (database.md policy columns, read as settings): absent means 0, so a missing limit fails closed; the Control Worker start check requires them (control/lifecycle-settings.ts). */
export { ATTEMPT_MAX_KEY, REWORK_MAX_ROUNDS_KEY, AUTO_FIX_MAX_KEY };
/** Optional bound of Temporal's retries of one infra failure (temporal.md retry classes); absent means only schedule-to-close bounds them. */
export const RETRY_INFRA_MAX_ATTEMPTS_KEY = "retry.infra.maxAttempts";
/** The longest the workflow sleeps to a known usage-limit reset (seconds, temporal.md retry class `usageLimit`); absent means it does not sleep. */
export const LIMIT_MAX_WAIT_KEY = "limit.maxWait";
export const LIFECYCLE_SETTING_KEYS = [ATTEMPT_MAX_KEY, REWORK_MAX_ROUNDS_KEY, RETRY_INFRA_MAX_ATTEMPTS_KEY, AUTO_FIX_MAX_KEY, LIMIT_MAX_WAIT_KEY];

/** Failure types of the machine activities that retrying cannot cure (temporal.md retry classes `invalid` and `external`). */
const INVALID_TYPES = ["ValidationError", "PermissionDenied", "BudgetExceeded", "BadInput"];
export const MACHINE_NON_RETRYABLE = [...INVALID_TYPES, "PublishFailed"];

export const NO_ELIGIBLE_AGENT = "NoEligibleAgent";
/** The failure type of a selection that only the task's spent token or cost budget refused (control/activities/select-agent.ts); the task is paused for the owner. */
export const RUN_BUDGET_EXHAUSTED = "RunBudgetExhausted";
export const DEPENDENCY_CYCLE = "DependencyCycle";

const CHECK_ID = "unit";

/** A finding of a review run (D25); the mirror of `ReviewFinding` in the machine contract. */
interface ReviewFindingOut { readonly key: string; readonly kind: "defect" | "requirement_change" | "suggestion"; readonly text: string }
/** The typed outcome of a run (temporal.md "Run outcomes"); the mirror of `CollectOutcome` in the machine contract (contract version 3). */
type CollectOutcome = ({ status: "collected"; report: { finalStatus: "done" | "partial" | "failed"; findingAnswers?: { key: string; answer: "accepted" | "disputed"; scope: "technical" | "requirements"; reason: string }[]; proposals?: { id: string; title: string; requirements: string; covers: string[]; dependsOn?: string[] }[] } }
	| { status: "schemaFinding"; findings: string[] }
	| { status: "died"; reason: string }
	| { status: "limit"; waitSeconds: number | null }
	| { status: "question"; question: string; inquiryId: string; tokenId: string; sessionRef: string | null }
	| { status: "unclear"; reason: string }
	| { status: "review"; verdict: "pass" | "fail" | "inconclusive"; findings: ReviewFindingOut[] }
	| { status: "settled"; outcomes: { key: string; outcome: "confirmed" | "dismissed"; reason: string }[] })
	/** What the adapter measured of the run, as the run record keeps it (contract `RunUsage`); absent for a run that never started. */
	& { usage?: UsageFigures };

// The machine contracts as the workflow sees them (the zod contracts live with the fakes and the machine worker, not in workflow code).
interface MachineIO {
	PrepareWorkspace: { in: { executionId: string; repo: string; baseRef: string }; out: { worktreePath: string; baseCommit: string } };
	StartAgentExecution: { in: { executionId: string; worktreePath: string; role: RunRole; agentId: string }; out: { launchId: string } };
	MonitorExecution: {
		in: { executionId: string; logOffset: number; budget?: BudgetLimits };
		out: { state: "starting" | "running" | "exited" | "lost"; logOffset: number } | { state: "over_budget"; logOffset: number; usage: UsageFigures };
	};
	StopExecution: { in: { executionId: string }; out: { confirmed: boolean } };
	CollectResults: { in: { executionId: string }; out: CollectOutcome };
	UploadResults: { in: { executionId: string; fileHash: string }; out: { uploadedHash: string } };
	RunAutomatedChecks: { in: { executionId: string; checkId: string }; out: { checkId: string; status: "passed" | "failed" | "not_run"; exitCode: number | null; logRef: string } };
	PublishArtifacts: { in: { branch: string; target: string }; out: { url: string; created: boolean } };
	CheckBaseMerge: { in: { branch: string; target: string }; out: { status: "clean"; tip: string } | { status: "conflict"; tip: string; paths: string[] } };
	InspectWorkspace: { in: { worktreePath: string }; out: { clean: boolean; head: string } };
}
type MachineName = keyof MachineIO;
/** A run watched on its allowance (temporal.md "Run budgets"): the watch sets `usage` when the machine answers `over_budget`. */
interface RunCut { readonly allowance: BudgetLimits; usage: UsageFigures | null }

export type LifecycleControl = Pick<ControlActivities,
	"PrepareTask" | "ResolveDependencies" | "SelectAgent" | "NotifyUser" | "RequestReview" | "RecordRun" | "RecordReview" | "AskQuestionGate" | "ReadBlockFacts" | "ChooseBlockHandler" | "CreateChildTasks">;

export interface LifecycleEvent {
	readonly type: string;
	readonly payload: Record<string, unknown>;
	/** A side row the transition writes in its own transaction (see TransitionEffect). */
	readonly effect?: TransitionEffect;
}

/** What the lifecycle needs of TaskWorkflow. */
export interface LifecycleHost {
	readonly taskId: string;
	readonly state: () => TaskState;
	/** Count of `wake` signals received (the wake that ends the no-agent wait). */
	readonly wakes: () => number;
	/** Count of everything that may end a wait: wake signals and every handled decision. */
	readonly nudges: () => number;
	/**
	 * Applies `change` (null: an event only) if `guard` still holds of the current state; true when it was applied. Writes the event
	 * and the projection first, so a failure leaves the memory untouched.
	 */
	readonly commit: (guard: (s: TaskState) => boolean, change: ((s: TaskState) => TaskState) | null, event: LifecycleEvent) => Promise<boolean>;
	/** The driver waits for a nudge (true) or is working (false): Continue-As-New is taken only at a wait. */
	readonly parked: (flag: boolean) => void;
	/** The history is long enough that TaskWorkflow continues as new at the next quiet point (the driver parked, no handler running). */
	readonly rollingOver: () => boolean;
	readonly settings: Readonly<Record<string, unknown>>;
	readonly catalog: ActivityCatalog;
	readonly control: LifecycleControl;
}

// A remote activity failure arrives wrapped in an ActivityFailure; a local activity's arrives as the ApplicationFailure itself.
export const failureType = (error: unknown): string | null =>
	error instanceof ApplicationFailure ? (error.type ?? null)
		: error instanceof ActivityFailure && error.cause instanceof ApplicationFailure ? (error.cause.type ?? null) : null;

/** The budget a `RunBudgetExhausted` failure carries as its first detail (control/activities/select-agent.ts), or null. */
const budgetOfFailure = (error: unknown): RunBudgetState | null => {
	const failure = error instanceof ActivityFailure ? error.cause : error;
	const detail = failure instanceof ApplicationFailure ? failure.details?.[0] : undefined;
	return detail !== null && typeof detail === "object" ? (detail as RunBudgetState) : null;
};

/**
 * How long a writer waits before it asks the control activities again after their retries ran out (lifecycle steps and decisions alike). It
 * follows the budget the operator gave the database writer: the schedule-to-close of PersistTaskEvent (else its start-to-close), at least one
 * second, so a database that is down costs one failed round per budget and not a busy loop.
 */
export const infraPaceOf = (catalog: ActivityCatalog): number => {
	const t = catalog.timeouts("PersistTaskEvent" as ActivityName);
	return Math.max(1000, Math.round((t.C ?? t.S ?? 0) * 1000));
};

/** Failure types of a write whose cause is the data, not the infrastructure: the same call asks the same question of the same rows, so a repeat cannot cure it. */
export const DATA_CONFLICT_TYPES = ["StaleProjection", "DedupeKeyConflict", "ApprovalEvidenceMissing"];

/** Patch id of the backoff and of the data-conflict notice (patch-gate.ts): a history recorded before waited a fixed pace and sent no notice. */
export const INFRA_BACKOFF_PATCH = "infra-backoff";
/** The `workspaces` row recorded from the PrepareWorkspace result (an added step on a live path: histories recorded before it replay without it). */
export const RECORD_WORKSPACE_PATCH = "record-workspace";
/** A review or a settling run gets its own detached worktree at the implementer's commit (an added step on a live path: histories recorded before it replay without it). */
export const REVIEW_WORKSPACE_PATCH = "review-workspace";
/**
 * The settling run of a dispute takes its place (RequestReview with `settle`) before it starts, and waits for one that is full (an added step on a live
 * path: histories recorded before it replay without it). The review's own RequestReview call is not gated: it keeps its place in the history, and its
 * answer `wait` exists only in new histories.
 */
export const REVIEW_CAPACITY_PATCH = "review-capacity";
/**
 * The wait for a reviewer's or settler's place is a parked point of the driver, so the run continues as new while it waits (a history recorded before
 * waited unparked: a roll-over there would add a command the recording does not have).
 */
export const REVIEW_WAIT_PARKED_PATCH = "review-wait-parked";
/** The block handler choice is pure and takes its facts from ReadBlockFacts; a history recorded before has the one impure ChooseBlockHandler call and no read. */
export const BLOCK_FACTS_PATCH = "block-facts-read";
/** The base check between a passed review and AWAITING_APPROVAL (temporal.md "The base moved"; an added step on a live path: histories recorded before it replay without it). */
export const BASE_CHECK_PATCH = "base-check";
/**
 * The wake count a no-agent wait compares against is read before the SelectAgent check begins, not after it answers (temporal.md "Wake-ups",
 * "A wake during the check"): a history recorded before read it after the answer, so a wake that arrived during the check was swallowed.
 */
export const WAKE_BEFORE_CHECK_PATCH = "wake-before-check";
/**
 * The planner's run is watched on the allowance its selection granted and is stopped, the task paused, when it reaches it (temporal.md "Run budgets"; an
 * added branch on a live path: a history recorded before kept only the chosen agent of the selection and watched the planner on no allowance).
 */
export const PLAN_BUDGET_PATCH = "plan-budget";
/**
 * The wait doubles from one pace up to this many paces. Source: a measured failed PersistTaskEvent round writes 6 history events (workflow
 * task, timer start and fire, local activity markers; tests/task-infra-outage-unbounded.test.ts), on a baseline of 41, so a fixed pace spends
 * the 51,200 events of the server's limit in 8,526 rounds, about 2.4 hours at the 1 s minimum pace. A cap of 16 paces cuts the growth to 6
 * events per 16 paces once the ramp (1, 2, 4, 8 paces) is spent: 37.9 hours at the 1 s pace, and bounds the delay between the database coming
 * back and the workflow noticing at 16 paces. A cap alone is a bound of days; the stretch below (`createBackoff`) removes it.
 */
export const BACKOFF_CAP_FACTOR = 16;
/** The round (0-based) from which a data conflict is announced: after the ramp 1 + 2 + 4 + 8 paces, so a conflict that a decision resolves in the meantime stays quiet. */
export const CONFLICT_NOTICE_ROUND = Math.log2(BACKOFF_CAP_FACTOR);

export interface InfraBackoff {
	/** The wait before round `round` (0-based) of asking again after an exhausted activity. */
	readonly wait: (round: number) => number;
	/** The database answered: the stretch starts over if the history is pressed again. */
	readonly reset: () => void;
}

/**
 * The wait of an infrastructure outage: one pace, doubling up to BACKOFF_CAP_FACTOR paces (the old fixed pace for a history recorded before
 * the patch `infra-backoff`). A wait that no Continue-As-New can follow (a decision Update, the notice of a block, the publish tail) cannot
 * start a new run, so once the history is pressed (`historyPressed`, the one predicate of Continue-As-New) each further wait doubles beyond
 * the cap, at most STRETCH_MAX_DOUBLINGS times: the history then grows by about 6 events per round at ever longer intervals, and an outage
 * of any length stays inside the server's limit. The price is the delay between the database coming back and the workflow noticing, which
 * under pressure is about as long as the outage so far. The marker `infra-stretch` is recorded only when the pressure is met; a history
 * without it replays the capped pace.
 */
export const createBackoff = (catalog: ActivityCatalog, maxEvents: number | null): InfraBackoff => {
	let stretched = 0;
	return {
		wait: (round) => {
			const pace = infraPaceOf(catalog);
			if (!patchGate.isNew(INFRA_BACKOFF_PATCH)) return pace;
			const capped = pace * Math.min(2 ** Math.min(round, 30), BACKOFF_CAP_FACTOR);
			if (!historyPressed(maxEvents) || !patchGate.isNew(INFRA_STRETCH_PATCH)) return capped;
			stretched = Math.min(stretched + 1, STRETCH_MAX_DOUBLINGS);
			return capped * 2 ** stretched;
		},
		reset: () => { stretched = 0; },
	};
};

const limitOf = (settings: Readonly<Record<string, unknown>>, key: string): number => {
	const value = settings[key];
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
};

// The run has ended and the flag asked for a pause: the task goes to PAUSED holding the move it would have made (temporal.md "Run end").
const landing = (state: TaskState, to: TaskStatus): TaskState =>
	state.pauseRequested && !isFinal(to) ? { ...moveTo(state, "PAUSED"), resumeTo: to } : moveTo(state, to);

// A block raised while a pause is pending: the task goes to PAUSED that will resume into BLOCKED, holding the block (the flag is not left set).
// The handler is the one ChooseBlockHandler returned for this entry; no other code decides it (temporal.md block rule).
const blocking = (state: TaskState, kind: BlockKind, reason: string, handler: BlockHandler): TaskState =>
	state.pauseRequested ? { ...moveTo(blockTask(state, kind, reason, handler), "PAUSED"), resumeTo: "BLOCKED" } : blockTask(state, kind, reason, handler);

const runEnded = (state: TaskState): TaskState => ({ ...state, executionId: null, stopping: false, afterStop: null, runAllowance: null });

type RunRowEnd = { status: Parameters<LifecycleControl["RecordRun"]>[0]["status"]; errorCode?: string; errorMessage?: string; limitWaitSeconds?: number; usage?: UsageFigures };

// What a task_runs row ends as for each typed outcome (temporal.md "Run outcomes"), with the usage the adapter measured (the budgets read it, "Run budgets").
const endRow = (outcome: CollectOutcome, unknownLimitWait: number): RunRowEnd =>
	({ ...endStatus(outcome, unknownLimitWait), ...(outcome.usage === undefined ? {} : { usage: outcome.usage }) });

// The review outcomes are runs that finished.
const endStatus = (outcome: CollectOutcome, unknownLimitWait: number): RunRowEnd => {
	switch (outcome.status) {
		case "collected": return outcome.report.finalStatus === "failed" ? { status: "failed", errorCode: "agent_failed" } : { status: "finished" };
		case "schemaFinding": return { status: "failed", errorCode: "schemaFinding", errorMessage: outcome.findings.join("; ") };
		case "died": return { status: "died", errorMessage: outcome.reason };
		case "limit": return { status: "failed", errorCode: "usage_limit", limitWaitSeconds: outcome.waitSeconds ?? unknownLimitWait };
		case "unclear": return { status: "unclear", errorMessage: outcome.reason };
		default: return { status: "finished" };
	}
};

/** How a reviewer run (or the settling run of a dispute) ended, after any usage-limit wait. */
type ReviewerEnd = { kind: "stopped" } | { kind: "limit" } | { kind: "outcome"; outcome: CollectOutcome; executionId: string };

export const runLifecycle = async (host: LifecycleHost): Promise<void> => {
	const { control, catalog, settings, taskId } = host;
	const attemptMax = limitOf(settings, ATTEMPT_MAX_KEY);
	const reworkMax = limitOf(settings, REWORK_MAX_ROUNDS_KEY);
	const infraMax = limitOf(settings, RETRY_INFRA_MAX_ATTEMPTS_KEY);
	const autoFixMax = limitOf(settings, AUTO_FIX_MAX_KEY);
	// Driver-local, rebuilt by replay: where the `no_eligible_agent` wait of this selection started, and the Monitor's log offset.
	let noAgentWakes: number | null = null;
	// The same wait for the planner's selection (PLANNING has its own key space, see `TaskState.planSelectionSeq`).
	let planWakes: number | null = null;

	const call = <N extends MachineName>(name: N, machineId: string, input: MachineIO[N]["in"]): Promise<MachineIO[N]["out"]> => {
		const t = catalog.timeouts(name as ActivityName);
		const ms = (seconds: number): number => Math.round(seconds * 1000);
		const options: ActivityOptions = {
			taskQueue: catalog.queue(name as ActivityName, machineId) as string,
			startToCloseTimeout: ms(t.S ?? 0),
			...(t.Q === undefined ? {} : { scheduleToStartTimeout: ms(t.Q) }),
			...(t.H === undefined ? {} : { heartbeatTimeout: ms(t.H) }),
			...(t.C === undefined ? {} : { scheduleToCloseTimeout: ms(t.C) }),
			retry: { nonRetryableErrorTypes: MACHINE_NON_RETRYABLE, ...(infraMax > 0 ? { maximumAttempts: infraMax } : {}) },
		};
		const proxy = proxyActivities<Record<string, (input: unknown) => Promise<unknown>>>(options);
		return proxy[name]!({ contractVersion: CONTRACT_VERSION, ...input }) as Promise<MachineIO[N]["out"]>;
	};

	const note = (type: string, payload: Record<string, unknown> = {}): LifecycleEvent => ({ type, payload });
	const sameRun = (executionId: string) => (s: TaskState): boolean => s.executionId === executionId && !s.stopping;
	// The run is still the one the task is running: not stopped, cancelled or ended meanwhile.
	const runAlive = (executionId: string) => (s: TaskState): boolean => s.status === "RUNNING" && s.executionId === executionId && !s.stopping;

	/**
	 * Runs `work` until it ends or a stop of the run is asked (a stop, a cancel, or any change of the run): the activity is
	 * abandoned at once on the workflow side (TRY_CANCEL), so a hung machine call cannot hold the stop.
	 */
	const raceStop = async <T>(alive: (s: TaskState) => boolean, work: () => Promise<T>): Promise<{ stopped: true } | { stopped: false; value: T }> => {
		const workScope = new CancellationScope();
		const watchScope = new CancellationScope();
		const worked = workScope.run(work).then((value) => ({ stopped: false as const, value }));
		const watched = watchScope.run(() => condition(() => !alive(host.state()))).then(() => ({ stopped: true as const }));
		worked.catch(() => undefined);
		watched.catch(() => undefined);
		try {
			const first = await Promise.race([worked, watched]);
			if (first.stopped) {
				workScope.cancel();
				await worked.catch(() => undefined);
			}
			return first;
		} catch (error) {
			if (isCancellation(error)) return { stopped: true };
			throw error;
		} finally {
			watchScope.cancel();
		}
	};

	/**
	 * An activity failure that outlived Temporal's retries (temporal.md retry class `infra`): a remote activity's arrives wrapped in an
	 * ActivityFailure, a local one's as the ApplicationFailure itself. Either one escaping the workflow function would fail the whole
	 * execution (both are TemporalFailures), so the lifecycle settles every one of them (`settleInfraFailure`) and never lets one out.
	 */
	const isInfra = (error: unknown): boolean => error instanceof ActivityFailure || error instanceof ApplicationFailure;

	/**
	 * How long the workflow waits before it asks the control activities again after their retries ran out. It follows the budget the
	 * operator gave the database writer: the schedule-to-close of PersistTaskEvent (else its start-to-close), at least one second,
	 * so a database that is down costs one failed round per budget and not a busy loop. The wait is a workflow timer (durable).
	 */
	const backoff = createBackoff(catalog, maxEventsOf(settings));

	/**
	 * A data conflict (StaleProjection, DedupeKeyConflict) cannot cure itself: the memory never re-reads the row, so the same write is refused
	 * every round and BLOCKED, whose commit carries the same stale `expect`, is refused too. The task cannot be moved by the workflow, so the
	 * owner is told once (`infrastructure_unavailable`, database.md notices) and the workflow keeps asking at the capped pace: it converges when
	 * the row returns to what the workflow expects (an operator repair) or a decision moves the task. Nothing stalls silently.
	 */
	let conflictNoticed = false;
	const noticeConflict = async (error: unknown): Promise<void> => {
		if (conflictNoticed) return;
		const dedupKey = `data_conflict:${taskId}:${failureType(error) ?? "conflict"}:${host.state().eventSeq}`;
		try {
			await control.NotifyUser({ id: stableId("notice", taskId, dedupKey), eventType: "infrastructure_unavailable", dedupKey, taskId });
			conflictNoticed = true;
		} catch (again) {
			if (!isInfra(again)) throw again; // the database is down too: the next round asks again
		}
	};

	/** One wait of round `round` after `error`: backs off, and announces a data conflict once the ramp is spent. `until` ends the wait early. */
	const waitOut = async (round: number, error: unknown, until: () => boolean = () => false): Promise<void> => {
		if (round >= CONFLICT_NOTICE_ROUND && DATA_CONFLICT_TYPES.includes(failureType(error) ?? "") && patchGate.isNew(INFRA_BACKOFF_PATCH)) await noticeConflict(error);
		await condition(until, backoff.wait(round));
	};

	/** Runs `work` again after each exhausted infra failure until it answers; a failure that retrying cannot cure (`invalid`) is not waited out. */
	const durably = async <T>(work: () => Promise<T>): Promise<T> => {
		for (let round = 0; ; round += 1) {
			try {
				const answer = await work();
				backoff.reset();
				return answer;
			} catch (error) {
				if (!isInfra(error) || INVALID_TYPES.includes(failureType(error) ?? "")) throw error;
				await waitOut(round, error);
			}
		}
	};

	/** A machine failure after Temporal's retries: `invalid` fails the task, anything else blocks it `execution` (migration 0011 gave ASSIGNED both exits). */
	const onMachineFailure = async (s: TaskState, error: unknown, where: string): Promise<boolean> => {
		if (!isInfra(error)) throw error;
		const type = failureType(error) ?? "ActivityFailure";
		const reason = `${where}: ${error instanceof ActivityFailure ? (error.cause?.message ?? error.message) : (error as ApplicationFailure).message}`;
		const event = note("machine_failure", { where, type, message: reason });
		const stillHere = (cur: TaskState): boolean => cur.status === s.status && cur.executionId === s.executionId;
		if (INVALID_TYPES.includes(type) && FORWARD_EXITS[s.status].includes("FAILED")) await host.commit(stillHere, (cur) => moveTo({ ...runEnded(cur) }, "FAILED"), event);
		else await raiseBlock(stillHere, (cur) => cur, "execution", reason, event);
		return true;
	};

	/**
	 * A step ended in an activity failure (a control activity out of retries, typically PersistTaskEvent while the database is down;
	 * temporal.md retry class `infra`). The task ends in BLOCKED `execution` with its handler's notice, the state the spec names, and
	 * the workflow stays alive for decisions. The commit that moves it needs the same database that just failed, so each failure of it
	 * waits one pace (durable timer) and tries again until the database answers; a decision that moves the task meanwhile ends the wait.
	 * A state with no BLOCKED exit (CREATED, READY, REWORK_REQUIRED, CANCELLING, or a stop in flight, whose landing must not be
	 * interrupted) cannot be blocked: the step is simply asked again after a pace.
	 */
	// Failed rounds in a row across the steps of the driver: a state with no BLOCKED exit returns to the driver after one wait, which asks the
	// step again, so the backoff must outlive one call of `settleInfraFailure`. A step that answers ends the streak.
	let infraStreak = 0;
	const settleInfraFailure = async (s: TaskState, error: unknown): Promise<void> => {
		const stillHere = (cur: TaskState): boolean => cur.status === s.status && cur.executionId === s.executionId;
		const blockable = (cur: TaskState): boolean => !cur.stopping && cur.status !== "CANCELLING" && FORWARD_EXITS[cur.status].includes("BLOCKED");
		let last = error;
		for (;;) {
			const round = infraStreak;
			infraStreak += 1;
			const cur = host.state();
			if (isFinal(cur.status) || !stillHere(cur)) return;
			if (blockable(cur)) {
				try {
					await onMachineFailure(s, error, `control (${s.status})`);
					return;
				} catch (again) {
					if (!isInfra(again)) throw again;
					last = again;
				}
			}
			host.parked(true);
			try {
				await waitOut(round, last, () => !stillHere(host.state()));
			} finally {
				host.parked(false);
			}
			if (!blockable(host.state())) return;
		}
	};

	/** Asks the machine to stop one run; whether it confirmed (a failed call after Temporal's retries is an unconfirmed stop). */
	const stopOnMachine = async (machineId: string, executionId: string): Promise<boolean> => {
		try {
			return (await call("StopExecution", machineId, { executionId })).confirmed;
		} catch (error) {
			if (!(error instanceof ActivityFailure)) throw error;
			return false;
		}
	};

	const withoutSideRun = (cur: TaskState, executionId: string): TaskState =>
		({ ...cur, sideRuns: Object.fromEntries(Object.entries(cur.sideRuns).filter(([id]) => id !== executionId)) });

	const stopRun = async (s: TaskState): Promise<boolean> => {
		const target = s.afterStop ?? "CANCELLED";
		// Every live run is stopped, the reviewer's and the settler's as well as the implementer's; the task lands only when each stop was confirmed.
		let unconfirmed = 0;
		for (const [executionId, side] of Object.entries(s.sideRuns)) {
			if (await stopOnMachine(side.machineId, executionId)) {
				await host.commit(() => true, (cur) => withoutSideRun(cur, executionId), note("side_run_stopped", { executionId, role: side.role }));
			} else {
				unconfirmed += 1;
			}
		}
		if (s.executionId !== null && s.machineId !== null && !(await stopOnMachine(s.machineId, s.executionId))) unconfirmed += 1;
		if (unconfirmed > 0) {
			await host.commit((cur) => cur.executionId === s.executionId, null, note("stop_unconfirmed", { executionId: s.executionId, unconfirmed }));
			return false;
		}
		await host.commit(
			(cur) => cur.executionId === s.executionId && cur.status === s.status && Object.keys(cur.sideRuns).length === 0,
			(cur) => landing(runEnded(cur), cur.afterStop ?? target), note("stopped", { target }),
		);
		return true;
	};

	/**
	 * Raises a BLOCKED kind through its handler (temporal.md block rule): ChooseBlockHandler decides who is told first, the commit
	 * moves the task (the handler stored on the row is the one ChooseBlockHandler returned, the only source of it), and an owner-handled
	 * block gets one notice.
	 * The notice goes after the commit, keyed by the attempt and rework round, so a replayed step repeats the same key.
	 */
	const raiseBlock = async (
		guard: (s: TaskState) => boolean, change: (s: TaskState) => TaskState, kind: BlockKind, reason: string, event: LifecycleEvent,
		extra: { cause?: BlockCause; raisedByQuestion?: boolean } = {},
	): Promise<boolean> => {
		// The decision is pure over its input (temporal.md): the data it needs is read first, by an activity that decides nothing.
		// A history recorded before this change has only the ChooseBlockHandler call: it replays that call (its result comes from the history, its input is not compared).
		const facts = patchGate.isNew(BLOCK_FACTS_PATCH) ? await control.ReadBlockFacts({ kind, ...(extra.cause === undefined ? {} : { cause: extra.cause }) }) : { engineerAvailable: true, noEnabledAgentCanRun: undefined as boolean | undefined };
		const cause = facts.noEnabledAgentCanRun === undefined ? extra.cause : { ...extra.cause, noEnabledAgentCanRun: facts.noEnabledAgentCanRun };
		const decision = await control.ChooseBlockHandler({
			kind, engineerAvailable: facts.engineerAvailable, ...(cause === undefined ? {} : { cause }),
			...(extra.raisedByQuestion === undefined ? {} : { raisedByQuestion: extra.raisedByQuestion }),
		});
		const before = host.state();
		const committed = await host.commit(guard, (cur) => blocking(change(cur), kind, reason, decision.handler), event);
		if (committed && decision.notifyOwner) {
			const dedupKey = `task_blocked:${taskId}:${kind}:${before.attempt}:${before.rework}:${before.runSeq}`;
			// The block is already committed, so a failed notice cannot be left to the caller's retry (its guard would no longer match):
			// it is repeated until it is written; the id is stable, so a repeat is the same notice.
			await durably(() => control.NotifyUser({ id: stableId("notice", taskId, dedupKey), eventType: "task_blocked", dedupKey, taskId }));
		}
		return committed;
	};

	const lostRun = async (s: TaskState, why: string): Promise<boolean> => {
		if (s.executionId !== null && s.machineId !== null) {
			try { await call("StopExecution", s.machineId, { executionId: s.executionId }); } catch (error) { if (!(error instanceof ActivityFailure)) throw error; }
		}
		const here = sameRun(s.executionId as string);
		if (s.attemptsInRound >= attemptMax) {
			// The budget of attempts is spent: the dead run is let go and a resolved block starts a fresh round.
			await raiseBlock(here, (cur) => ({ ...runEnded(cur), attemptsInRound: 0 }), "execution", `${why}; attempt.max reached`, note("attempts_exhausted", { why }));
		} else {
			await host.commit(here, (cur) => landing(runEnded(cur), "ASSIGNED"), note("run_lost", { why }));
		}
		return true;
	};

	// A usage limit whose reset is known and not above `limit.maxWait` seconds is waited out; any other one blocks (temporal.md retry class `usageLimit`).
	const canWait = (waitSeconds: number | null): waitSeconds is number => {
		const cap = limitOf(settings, LIMIT_MAX_WAIT_KEY);
		return cap > 0 && waitSeconds !== null && waitSeconds <= cap;
	};

	/**
	 * Tells the owner the wait began, then sleeps to the reset on a durable timer (the Update lock is free meanwhile, so decisions still
	 * land). True when the run was stopped or changed before the timer fired; false when the reset time has come.
	 */
	const sleepToReset = async (who: string, waitSeconds: number, alive: (s: TaskState) => boolean): Promise<boolean> => {
		const dedupKey = `usage_limit_wait:${taskId}:${who}`;
		await control.NotifyUser({ id: stableId("notice", taskId, dedupKey), eventType: "usage_limit_wait", dedupKey, taskId });
		return condition(() => !alive(host.state()), Math.max(1, Math.round(waitSeconds * 1000)));
	};

	/**
	 * One run of an agent on the machine that holds the task's worktree: start, watch to the end, collect the typed outcome. A stop of
	 * the run (`alive` turning false) abandons the activity at once and asks the machine to stop it. Machine failures propagate.
	 */
	const runOnMachine = async (
		machineId: string, executionId: string, worktreePath: string, role: RunRole, agentId: string, alive: (s: TaskState) => boolean, cut?: RunCut,
	): Promise<{ stopped: true; confirmed: boolean } | { stopped: false; value: CollectOutcome }> => {
		const raced = await raceStop(alive, async (): Promise<CollectOutcome> => {
			await call("StartAgentExecution", machineId, { executionId, worktreePath, role, agentId });
			let logOffset = 0;
			for (;;) {
				const monitored = await call("MonitorExecution", machineId, { executionId, logOffset, ...(cut === undefined ? {} : { budget: cut.allowance }) });
				logOffset = monitored.logOffset;
				// The run reached its allowance: the caller reads `cut.usage` and stops the run and pauses the task (`cutForBudget`); the outcome returned here is not read.
				if (monitored.state === "over_budget" && cut !== undefined) { cut.usage = monitored.usage; return { status: "died", reason: "over budget" }; }
				if (monitored.state === "lost") return { status: "died", reason: "execution lost" };
				if (monitored.state === "exited") return call("CollectResults", machineId, { executionId });
			}
		});
		if (raced.stopped) return { stopped: true, confirmed: await stopOnMachine(machineId, executionId) };
		return raced;
	};

	/**
	 * The reviewer of a round, or the settler of a dispute, with its place taken (RequestReview claims it in the transaction that reads the limits,
	 * like a routing). When every eligible reviewer is at a limit the task is told once and waits here, in VERIFYING (RUNNING for a settler), with no
	 * run started and no activity retried: it ends when a wake or a decision arrives (the `capacity_waits` row of the task makes the capacity trigger
	 * of migration 0023 reach it) and asks again, or when `still` fails (a stop, a cancel, a pause, a move of the task), which is "stopped".
	 * The count of nudges is taken before each check, so a wake that comes during it is never lost (temporal.md "Wake-ups").
	 */
	const reviewerWithPlace = async (
		input: Parameters<LifecycleControl["RequestReview"]>[0], still: (cur: TaskState) => boolean,
	): Promise<Exclude<Awaited<ReturnType<LifecycleControl["RequestReview"]>>, { kind: "wait" }> | { kind: "stopped" }> => {
		let told = false;
		for (;;) {
			const seen = host.nudges();
			const review = await control.RequestReview(input);
			if (review.kind !== "wait") return review;
			if (!told) {
				told = true;
				const dedupKey = `no_eligible_agent:${taskId}:${input.settle === undefined ? "review" : "settle"}`;
				await control.NotifyUser({ id: stableId("notice", taskId, dedupKey), eventType: "no_eligible_agent", dedupKey, taskId });
			}
			// Parked, so the run may continue as new while it waits: every wake costs history, and a wait with no timeout has no bound on the
			// wakes (task.ts rolls over only when the driver is parked). The step is asked again from the state after a roll-over (the checks
			// run again, the notice has a stable key, the settler's run is collected again), and the count above is taken afresh for it.
			const parked = patchGate.isNew(REVIEW_WAIT_PARKED_PATCH);
			if (parked) host.parked(true);
			try {
				await condition(() => host.nudges() !== seen || !still(host.state()));
				// A wake that finds the roll-over due (it may be what the server's refusal of a roll-over, with this very wake pending, delivered) must not
				// start a RequestReview call: the roll-over is taken with no activity in flight. The wait goes on until the roll-over happens or the stop.
				if (parked && still(host.state()) && host.rollingOver()) await condition(() => !still(host.state()));
			} finally {
				if (parked) host.parked(false);
			}
			if (!still(host.state())) return { kind: "stopped" };
		}
	};

	/**
	 * A reviewer run (D20), or the settling run of a dispute (D25): a fresh run row with no attempt number (the attempts are the
	 * implementer's), a usage limit waited out as for an implementer. The reviewer works in its own detached worktree at the implementer's result (`worktreePath` names the implementer's, where that commit is read).
	 */
	const reviewerRun = async (
		machineId: string, agentId: string, worktreePath: string, alive: (s: TaskState) => boolean, round: number, role: "review" | "settle",
	): Promise<ReviewerEnd> => {
		for (;;) {
			// The run is registered in the workflow state before it starts, under an id made of the task, the role and the run number: a
			// repeat of this step gives the same id, and the stop of the task reaches the run through `sideRuns`.
			const runSeq = host.state().runSeq + 1;
			const executionId = stableId("run", taskId, role, runSeq);
			const registered = await host.commit(
				alive, (cur) => ({ ...cur, runSeq, sideRuns: { ...cur.sideRuns, [executionId]: { role, agentId, machineId } } }),
				note("side_run_started", { executionId, role, agentId, machineId }),
			);
			if (!registered) return { kind: "stopped" };
			const row = { taskId, executionId, role: "reviewer" as const, agentId, workerId: machineId, attemptNumber: null };
			const release = (): Promise<boolean> => host.commit(() => true, (cur) => withoutSideRun(cur, executionId), note("side_run_ended", { executionId, role }));
			let raced;
			try {
				await control.RecordRun({ ...row, status: "starting" });
				let reviewIn = worktreePath;
					let stoppedBefore = false;
					if (patchGate.isNew(REVIEW_WORKSPACE_PATCH)) {
						// The reviewer's own worktree (temporal.md "Runs, their roles and their ids"): detached at the commit that holds the implementer's
						// result, so it shares neither the implementer's worktree nor its branch. The record a cleanup order reads is written before the agent starts.
						const own = await raceStop(alive, async (): Promise<string> => {
							const task = await control.PrepareTask({ taskId, revision: host.state().revision });
							if (task.repositoryUrl === null) throw ApplicationFailure.nonRetryable("the task has no repository to review in", "ValidationError");
							const inspected = await call("InspectWorkspace", machineId, { worktreePath });
							const prepared = await call("PrepareWorkspace", machineId, { executionId, repo: task.repositoryUrl, baseRef: inspected.head });
							await control.RecordRun({ ...row, status: "starting", workspace: { repository: task.repositoryUrl, baseCommit: prepared.baseCommit, worktreePath: prepared.worktreePath } });
							return prepared.worktreePath;
						});
						if (own.stopped) stoppedBefore = true;
						else reviewIn = own.value;
					}
					raced = stoppedBefore
						? { stopped: true as const, confirmed: await stopOnMachine(machineId, executionId) }
						: await runOnMachine(machineId, executionId, reviewIn, role, agentId, alive);
			} catch (error) {
				await control.RecordRun({ ...row, status: "failed", errorCode: "machine_failure" });
				await release();
				throw error;
			}
			if (raced.stopped) {
				await control.RecordRun({ ...row, status: "cancelled" });
				// A stop the machine did not confirm stays in the state: the stop of the task asks it again. Without a stop asked, nobody would.
				if (raced.confirmed || !host.state().stopping) await release();
				return { kind: "stopped" };
			}
			const outcome = raced.value;
			await control.RecordRun({ ...row, ...endRow(outcome, limitOf(settings, LIMIT_MAX_WAIT_KEY)) });
			await release();
			if (outcome.status !== "limit") return { kind: "outcome", outcome, executionId };
			if (!canWait(outcome.waitSeconds)) return { kind: "limit" };
			if (await sleepToReset(`reviewer:${round}`, outcome.waitSeconds, alive)) return { kind: "stopped" };
		}
	};

	/**
	 * The base check (temporal.md "The base moved", governance.md G20): does the result that passed its review still merge onto the current tip of
	 * the target? A conflict is a rework round with the reason "base changed" (it counts against `rework.maxRounds` like a failed review, and at the
	 * limit the task is BLOCKED `rework_limit`); the implementer merges the tip in its own worktree. True when the task left VERIFYING (or the step
	 * was overtaken), false when it may go on to the owner. A target that cannot be read is a failure of the activity, retried by Temporal and, when
	 * exhausted, handled by the caller like any machine failure: never a conflict.
	 */
	const baseMoved = async (s: TaskState, still: (cur: TaskState) => boolean, round: number, approval?: string): Promise<boolean> => {
		if (!patchGate.isNew(BASE_CHECK_PATCH) || s.machineId === null) return false;
		const task = await control.PrepareTask({ taskId, revision: host.state().revision });
		if (task.repositoryUrl === null) return false;
		const target = task.defaultBranch ?? "main";
		const checked = await call("CheckBaseMerge", s.machineId, { branch: taskBranch(taskId), target });
		if (checked.status === "clean") return false;
		const detail = { round, target, tip: checked.tip, paths: checked.paths };
		// The owner's approval met the conflict: it does not take effect, and the owner is told once (the notice of a refused decision, one per decision).
		const superseded = async (): Promise<void> => {
			if (approval === undefined) return;
			const dedupKey = `decision-refused:${approval}`;
			await durably(() => control.NotifyUser({ id: stableId("notice", taskId, dedupKey), eventType: "decision_refused", dedupKey, taskId }));
		};
		if (s.rework >= reworkMax) {
			const blocked = await raiseBlock(still, (cur) => ({ ...cur, autoFix: 0 }), "rework_limit", `rework.maxRounds ${reworkMax} reached: the base ${target} changed (conflicts: ${checked.paths.join(", ")})`, note("base_changed", { ...detail, limit: true }));
			if (blocked) await superseded();
			return true;
		}
		const moved = await host.commit(still, (cur) => ({ ...landing(cur, "REWORK_REQUIRED"), rework: cur.rework + 1, autoFix: 0 }), note("base_changed", { ...detail, limit: false }));
		if (moved) await superseded();
		return true;
	};

	/**
	 * The owner approved: the base is checked again, because the target may have moved since the check before the owner was asked, and ACCEPTED is
	 * final (temporal.md "The base moved", "At the approval"). Clean (or nothing to check) accepts; a conflict is the same rework round as before the
	 * owner, with the notice that the approval did not take effect; a target that stays unreadable ends in BLOCKED `execution` like any machine
	 * failure, which spends the approval (the owner approves again after the block is resolved).
	 */
	const confirmApproval = async (s: TaskState): Promise<boolean> => {
		const decisionId = s.pendingApproval as string;
		const still = (cur: TaskState): boolean => cur.status === "AWAITING_APPROVAL" && cur.pendingApproval === decisionId;
		try {
			if (await baseMoved(s, still, s.rework + 1, decisionId)) return true;
		} catch (error) {
			if (!(error instanceof ActivityFailure)) throw error;
			return onMachineFailure(s, error, "approval base check");
		}
		await host.commit(still, (cur) => moveTo(cur, "ACCEPTED"), { ...note("approval_confirmed", { decisionId }), effect: { kind: "approval", decisionId } });
		return true;
	};

	/**
	 * The review of VERIFYING (D20, D25): the picked reviewer runs, its verdict is recorded and the task goes on. `pass` to
	 * AWAITING_APPROVAL; `fail` to REWORK_REQUIRED (or BLOCKED `rework_limit` at `rework.maxRounds`) with the defects to answer; a
	 * reviewer that gave no verdict blocks `check_environment`, a usage limit it cannot wait out blocks `usage_limit`.
	 */
	const runReview = async (s: TaskState, reviewerId: string, round: number, still: (cur: TaskState) => boolean): Promise<void> => {
		if (!(await host.commit(still, null, note("review_started", { round, agentId: reviewerId })))) return;
		const alive = (cur: TaskState): boolean => still(cur) && !cur.stopping;
		const blockHere = (kind: BlockKind, reason: string, event: LifecycleEvent, change: (cur: TaskState) => TaskState = (cur) => ({ ...cur, autoFix: 0 })) =>
			raiseBlock(still, change, kind, reason, event);
		if (s.machineId === null || s.worktree === null) {
			await blockHere("check_environment", "no workspace to review in", note("review_unavailable", { reason: "no workspace" }));
			return;
		}
		const ended = await reviewerRun(s.machineId, reviewerId, s.worktree, alive, round, "review");
		if (ended.kind === "stopped") return;
		if (ended.kind === "limit") {
			await blockHere("usage_limit", "the reviewer hit a usage limit", note("usage_limit", { round, role: "reviewer" }));
			return;
		}
		const outcome = ended.outcome;
		if (outcome.status !== "review") {
			await blockHere("check_environment", `the reviewer run ended as ${outcome.status}`, note("review_unavailable", { reason: outcome.status }));
			return;
		}
		const reviewId = stableId("review", ended.executionId);
		await control.RecordReview({ step: "review", taskId, reviewId, executionId: ended.executionId, reviewerId, round, verdict: outcome.verdict, findings: outcome.findings });
		if (outcome.verdict === "pass") {
			if (await baseMoved(s, still, round)) return;
			await host.commit(still, (cur) => landing({ ...cur, autoFix: 0 }, "AWAITING_APPROVAL"), note("review_passed", { round, reviewId }));
			return;
		}
		if (outcome.verdict === "inconclusive") {
			await blockHere("check_environment", "the reviewer could not reach a verdict", note("review_unavailable", { reason: "inconclusive" }));
			return;
		}
		const defects = outcome.findings.filter((finding) => finding.kind === "defect").map((finding) => finding.key);
		const openReview = defects.length > 0 ? { reviewId, keys: defects, reviewerId } : null;
		if (s.rework >= reworkMax) {
			await blockHere("rework_limit", `rework.maxRounds ${reworkMax} reached: the review found defects`, note("rework_limit", { round }), (cur) => ({ ...cur, autoFix: 0, openReview }));
			return;
		}
		await host.commit(still, (cur) => ({ ...landing(cur, "REWORK_REQUIRED"), rework: cur.rework + 1, autoFix: 0, openReview }), note("rework_required", { round, reviewId, defects }));
	};

	/**
	 * What the run's typed outcome (temporal.md "Run outcomes") does to the task. The run row ends first. `collected` goes on to the
	 * answers to the open review and to VERIFYING; `died` and a report the schema refused are a lost run (retry class `attempt`);
	 * `unclear` blocks at once; `limit` waits or blocks; `question` goes through the question gate.
	 */
	const finishOutcome = async (s: TaskState, outcome: CollectOutcome): Promise<boolean> => {
		const executionId = s.executionId as string;
		const machineId = s.machineId as string;
		const here = sameRun(executionId);
		await control.RecordRun({ taskId, executionId, role: "implementer", agentId: s.agentId, workerId: machineId, attemptNumber: s.attempt, ...endRow(outcome, limitOf(settings, LIMIT_MAX_WAIT_KEY)) });
		switch (outcome.status) {
			case "schemaFinding":
				return lostRun(s, `report does not match the schema: ${outcome.findings.join("; ")}`);
			case "died":
				return lostRun(s, `the agent died: ${outcome.reason}`);
			case "review":
			case "settled":
				return lostRun(s, "an implementer run returned the outcome of a review");
			case "unclear": {
				// D16: never a second run. A read-only inspection of the workspace; if it settles the state the matching row applies, else
				// BLOCKED `execution` (handled first by the chief engineer). A failed inspection is the same block.
				let inspected: { clean: boolean; head: string } | null = null;
				if (s.worktree !== null) {
					try {
						inspected = await call("InspectWorkspace", machineId, { worktreePath: s.worktree });
					} catch (error) {
						if (!(error instanceof ActivityFailure)) throw error;
					}
				}
				// Settled: the work was committed (a clean tree whose head moved past the commit the run started from).
				const settled = inspected !== null && inspected.clean && s.baseCommit !== null && inspected.head !== s.baseCommit;
				const seen = { executionId, reason: outcome.reason, inspected: inspected !== null, clean: inspected?.clean ?? null, head: inspected?.head ?? null };
				if (settled) {
					await host.commit(here, (cur) => landing({ ...runEnded(cur), openReview: null }, "VERIFYING"), note("run_unclear_settled", seen));
					return true;
				}
				const why = inspected === null ? "the workspace could not be inspected" : inspected.clean ? "the workspace holds no new commit" : "the workspace has uncommitted changes";
				return raiseBlock(here, (cur) => ({ ...runEnded(cur), runOutcome: outcome.reason, attemptsInRound: 0 }), "execution", `run outcome unclear: ${outcome.reason} (${why})`, note("run_unclear", seen));
			}
			case "limit": {
				if (!canWait(outcome.waitSeconds)) {
					return raiseBlock(here, (cur) => ({ ...runEnded(cur), runOutcome: "usage limit", attemptsInRound: 0 }), "usage_limit", "the agent hit a usage limit", note("usage_limit", { executionId, waitSeconds: outcome.waitSeconds }));
				}
				if (await sleepToReset(`implementer:${s.attempt}`, outcome.waitSeconds, runAlive(executionId))) return true;
				// The wait is not an attempt: the run that hit the limit is given back to the budget and the task is assigned again.
				await host.commit(here, (cur) => ({ ...landing(runEnded(cur), "ASSIGNED"), attemptsInRound: Math.max(0, cur.attemptsInRound - 1), runOutcome: null }), note("usage_limit_elapsed", { executionId, waitSeconds: outcome.waitSeconds }));
				return true;
			}
			case "question": {
				const gate = await control.AskQuestionGate({
					taskId, executionId, kind: "agent_question", inquiryId: outcome.inquiryId, tokenId: outcome.tokenId, sessionRef: outcome.sessionRef, question: outcome.question,
				});
				const sentBack = gate.gated && !gate.pass;
				if (sentBack && s.attemptsInRound < attemptMax) {
					// The registry holds an answer the agent did not use: a new run of the same attempt budget gets the records (temporal.md, G9).
					await host.commit(here, (cur) => landing(runEnded(cur), "ASSIGNED"), note("question_returned", { executionId, records: gate.records }));
					return true;
				}
				const reason = sentBack ? `${outcome.question} (the registry records were returned to the agent; attempt.max reached)` : outcome.question;
				return raiseBlock(here, (cur) => ({ ...runEnded(cur), runOutcome: outcome.question, attemptsInRound: 0 }), "agent_question", reason, note("agent_question", { executionId, question: outcome.question, ...(sentBack ? { records: gate.records } : {}) }));
			}
			case "collected": {
				if (outcome.report.finalStatus === "failed") return lostRun(s, "the agent reported a failed run");
				// The hash of the report file is the machine's to compute; the run's own id stands in for it until the machine returns one.
				await call("UploadResults", machineId, { executionId, fileHash: executionId });
				// D25: the findings the agent answers are not sent in the contract (StartAgentExecution carries no findings): the machine reads
				// the open review's defects from the registry (`review_finding_outcomes`) and the report answers them by key. The workflow
				// holds only the keys (`openReview.keys`) and checks that every one was answered.
				const open = s.openReview;
				if (open !== null && open.keys.length > 0) {
					const answers = outcome.report.findingAnswers ?? [];
					const missing = open.keys.filter((key) => !answers.some((answer) => answer.key === key));
					if (missing.length > 0) return lostRun(s, `report lacks answers for findings: ${missing.join(", ")}`);
					const given = open.keys.map((key) => answers.find((answer) => answer.key === key)!);
					await control.RecordReview({
						step: "answers", reviewId: open.reviewId, executionId,
						answers: given.map((answer) => ({ key: answer.key, outcome: answer.answer === "accepted" ? "accepted" as const : answer.scope === "requirements" ? "owner" as const : "disputed" as const, reason: answer.reason })),
					});
					const toOwner = given.filter((answer) => answer.answer === "disputed" && answer.scope === "requirements").map((answer) => answer.key);
					if (toOwner.length > 0) {
						return raiseBlock(here, (cur) => ({ ...runEnded(cur), openReview: null, attemptsInRound: 0 }), "scope", `the implementer disputes the requirements behind: ${toOwner.join(", ")}`, note("finding_disputed", { executionId, keys: toOwner, scope: "requirements" }));
					}
					const disputed = given.filter((answer) => answer.answer === "disputed").map((answer) => answer.key);
					if (disputed.length > 0) {
						// D25: a technical dispute goes to one fresh run of the reviewer; its word is final.
						if (s.worktree === null) return lostRun(s, "no workspace for the settling review");
						// The settler takes its place like a reviewer does; a full one is waited for here, the run being collected and the task RUNNING.
						if (patchGate.isNew(REVIEW_CAPACITY_PATCH)) {
							const place = await reviewerWithPlace({ taskId, round: s.rework, checks: [], repairAttempted: false, machineId, settle: { reviewerId: open.reviewerId } }, runAlive(executionId));
							if (place.kind === "stopped") return true;
						}
						const ended = await reviewerRun(machineId, open.reviewerId, s.worktree, runAlive(executionId), s.rework, "settle");
						if (ended.kind === "stopped") return true;
						if (ended.kind === "limit") {
							return raiseBlock(here, (cur) => ({ ...runEnded(cur), openReview: null, attemptsInRound: 0 }), "usage_limit", "the reviewer hit a usage limit settling a dispute", note("usage_limit", { executionId, role: "reviewer" }));
						}
						if (ended.outcome.status !== "settled") {
							return raiseBlock(here, (cur) => ({ ...runEnded(cur), openReview: null, attemptsInRound: 0 }), "check_environment", `the settling run ended as ${ended.outcome.status}`, note("review_unavailable", { reason: ended.outcome.status }));
						}
						const settledOutcomes = ended.outcome.outcomes;
						await control.RecordReview({ step: "settled", taskId, reviewId: stableId("review", ended.executionId), disputesReviewId: open.reviewId, executionId: ended.executionId, reviewerId: open.reviewerId, round: s.rework, outcomes: settledOutcomes });
						const confirmed = settledOutcomes.filter((item) => item.outcome === "confirmed").map((item) => item.key);
						if (confirmed.length > 0) {
							if (s.rework >= reworkMax) {
								return raiseBlock(here, (cur) => ({ ...runEnded(cur), openReview: null, attemptsInRound: 0 }), "rework_limit", `rework.maxRounds ${reworkMax} reached: the reviewer confirmed ${confirmed.join(", ")}`, note("rework_limit", { executionId, confirmed }));
							}
							// The run is RUNNING: REWORK_REQUIRED is reachable only from VERIFYING, so the run ends into VERIFYING first.
							await host.commit(here, (cur) => moveTo(runEnded(cur), "VERIFYING"), note("run_finished", { executionId }));
							await host.commit((cur) => cur.status === "VERIFYING" && cur.executionId === null, (cur) => ({ ...landing(cur, "REWORK_REQUIRED"), rework: cur.rework + 1, openReview: null }), note("rework_required", { executionId, confirmed }));
							return true;
						}
					}
				}
				await host.commit(here, (cur) => landing({ ...runEnded(cur), openReview: null }, "VERIFYING"), note("run_finished", { executionId }));
				return true;
			}
		}
	};

	/**
	 * The one notice of a budget crossing (temporal.md "Run budgets"). Its id is made of the task and the dedupe key (the task and the policy
	 * version the crossing was under), so a retried activity, a replayed workflow task, a second pause by a resume that raised no budget and a
	 * restart of the Control Worker are all the same notice; a raised budget is a new policy and so a new notice. The pause is already committed,
	 * so the notice is repeated until it is written, like the notice of a block.
	 */
	const noticeBudget = (policyId: string | null): Promise<unknown> => {
		const dedupKey = `budget_exceeded:${taskId}:${policyId ?? "no-policy"}`;
		return durably(() => control.NotifyUser({ id: stableId("notice", taskId, dedupKey), eventType: "budget_exceeded", dedupKey, taskId }));
	};

	/**
	 * A start refused because the task's budget is spent (`RunBudgetExhausted` of SelectAgent): the task is paused where it stands, with the
	 * counter of its selection moved on so that the owner's resume selects afresh (and is refused again at once when no budget was added).
	 */
	const pauseForBudget = async (guard: (cur: TaskState) => boolean, change: (cur: TaskState) => TaskState, error: unknown, where: string): Promise<boolean> => {
		const budget = budgetOfFailure(error);
		const committed = await host.commit(guard, (cur) => moveTo(change(cur), "PAUSED"), note("run_budget_exhausted", { where, ...(budget === null ? {} : { budget }) }));
		if (committed) await noticeBudget(budget?.policyId ?? null);
		return true;
	};

	/**
	 * A run that reached its allowance (MonitorExecution answered `over_budget` with the usage it had): the run record keeps that usage, the
	 * task is told to stop the run and then pause (`stopping`, `afterStop` ASSIGNED, `pauseRequested`: the ordinary stop path lands it in PAUSED with
	 * `resumeTo` ASSIGNED), the owner gets the notice, and the stop is carried out. The run row ends `cancelled` once the machine confirms the end.
	 */
	const cutForBudget = async (
		cut: { row: Omit<Parameters<LifecycleControl["RecordRun"]>[0], "status" | "errorCode" | "usage">; guard: (cur: TaskState) => boolean; afterStop: TaskStatus; where: string; allowance: BudgetLimits; policyId: string | null },
		usage: UsageFigures,
	): Promise<boolean> => {
		const { row, allowance } = cut;
		await control.RecordRun({ ...row, status: "cancelling", errorCode: "budget_exceeded", usage });
		const stopping = await host.commit(
			cut.guard, (cur) => ({ ...cur, pauseRequested: true, stopping: true, afterStop: cut.afterStop }),
			note("run_budget_exhausted", { where: cut.where, executionId: row.executionId, allowance, crossed: runCrossed(allowance, usage), usage: { tokensIn: usage.tokensIn ?? null, tokensOut: usage.tokensOut ?? null, costEstimate: usage.costEstimate ?? null } }),
		);
		if (!stopping) return true;
		await noticeBudget(cut.policyId);
		if (await stopRun(host.state())) await control.RecordRun({ ...row, status: "cancelled", errorCode: "budget_exceeded" });
		return true;
	};

	const stopForBudget = async (s: TaskState, usage: UsageFigures): Promise<boolean> => {
		const executionId = s.executionId as string;
		return cutForBudget({
			row: { taskId, executionId, role: "implementer" as const, agentId: s.agentId, workerId: s.machineId as string, attemptNumber: s.attempt },
			guard: sameRun(executionId), afterStop: "ASSIGNED", where: "run",
			allowance: { tokens: s.runAllowance?.tokens ?? null, cost: s.runAllowance?.cost ?? null }, policyId: s.runAllowance?.policyId ?? null,
		}, usage);
	};

	const monitorRun = async (s: TaskState): Promise<boolean> => {
		const executionId = s.executionId as string;
		const machineId = s.machineId as string;
		let logOffset = 0;
		// What the run may still spend, when a budget applies to it (the machine answers `over_budget` at the look that reaches it).
		const budget = s.runAllowance !== null && (s.runAllowance.tokens !== null || s.runAllowance.cost !== null)
			? { budget: { tokens: s.runAllowance.tokens, cost: s.runAllowance.cost } } : {};
		for (;;) {
			let raced;
			try {
				raced = await raceStop(runAlive(executionId), () => call("MonitorExecution", machineId, { executionId, logOffset, ...budget }));
			} catch (error) {
				return onMachineFailure(host.state(), error, "MonitorExecution");
			}
			if (raced.stopped) return true;
			const monitored = raced.value;
			logOffset = monitored.logOffset;
			if (monitored.state === "over_budget") return stopForBudget(host.state(), monitored.usage);
			if (monitored.state === "lost") return lostRun(host.state(), "execution lost");
			if (monitored.state !== "exited") continue;
			let outcome: CollectOutcome;
			try {
				outcome = await call("CollectResults", machineId, { executionId });
			} catch (error) {
				return onMachineFailure(host.state(), error, "results");
			}
			try {
				return await finishOutcome(host.state(), outcome);
			} catch (error) {
				return onMachineFailure(host.state(), error, "results");
			}
		}
	};

	const assign = async (s: TaskState): Promise<boolean> => {
		if (s.reselectAgent) {
			await host.commit((cur) => cur.reselectAgent && cur.selectionSeq === s.selectionSeq, (cur) => ({ ...cur, selectionSeq: cur.selectionSeq + 1, reselectAgent: false }), note("agent_reselect", { reason: "allow_agent" }));
			noAgentWakes = null;
			return true;
		}
		if (s.executionId === null) {
			if (noAgentWakes !== null) {
				if (host.wakes() === noAgentWakes) return false;
				noAgentWakes = null;
				await host.commit((cur) => cur.executionId === null && cur.selectionSeq === s.selectionSeq, (cur) => ({ ...cur, selectionSeq: cur.selectionSeq + 1 }), note("agent_reselect", { reason: "wake" }));
				return true;
			}
			let chosen;
			// A wake counts for this wait when it arrived after the check began: the check reads PostgreSQL once, and a cause that committed after
			// that read is in no answer of it. The count is taken before the call, so such a wake is already in the count when the answer says "wait".
			const wakesAtCheck = host.wakes();
			let allowance: BudgetLimits | undefined;
			let policyId: string | null = null;
			try {
				const selected = await control.SelectAgent({ taskId, attempt: s.selectionSeq });
				chosen = selected.chosen;
				allowance = selected.allowance;
				policyId = selected.budget?.policyId ?? null;
			} catch (error) {
				// The only thing that refused the agents is the task's spent budget: the owner decides (temporal.md "Run budgets").
				if (failureType(error) === RUN_BUDGET_EXHAUSTED) {
					return pauseForBudget(
						(cur) => cur.status === "ASSIGNED" && cur.executionId === null && cur.selectionSeq === s.selectionSeq,
						(cur) => ({ ...cur, selectionSeq: cur.selectionSeq + 1 }), error, "assign",
					);
				}
				if (failureType(error) !== NO_ELIGIBLE_AGENT) throw error;
				noAgentWakes = patchGate.isNew(WAKE_BEFORE_CHECK_PATCH) ? wakesAtCheck : host.wakes();
				if (s.noAgentNoticeAttempt !== s.attempt) {
					const dedupKey = `no_eligible_agent:${taskId}`;
						await control.NotifyUser({ id: stableId("notice", taskId, dedupKey), eventType: "no_eligible_agent", dedupKey, taskId });
					await host.commit((cur) => cur.status === "ASSIGNED", (cur) => ({ ...cur, noAgentNoticeAttempt: s.attempt }), note("no_eligible_agent", { attempt: s.attempt }));
				}
				return true;
			}
			// The id follows the run's number, so a re-run of the same start after a lost workflow task gives the same id.
			const executionId = stableId("run", taskId, "implement", s.runSeq + 1);
			await host.commit(
				(cur) => cur.status === "ASSIGNED" && cur.executionId === null && cur.selectionSeq === s.selectionSeq,
				(cur) => ({
					...cur, executionId, lastExecutionId: executionId, agentId: chosen.agentId, machineId: chosen.workerId, attempt: cur.attempt + 1, runSeq: cur.runSeq + 1,
					attemptsInRound: cur.attemptsInRound + 1, selectionSeq: cur.selectionSeq + 1, reselectAgent: false,
					// What this run may still spend under the task's budget (a priced agent only; none when no limit applies): MonitorExecution cuts the run on it.
					runAllowance: allowance === undefined || (allowance.tokens === null && allowance.cost === null) ? null : { policyId, tokens: allowance.tokens, cost: allowance.cost },
				}),
				note("agent_assigned", { executionId, agentId: chosen.agentId, machineId: chosen.workerId }),
			);
			// The run row the reviewer pick (D20) reads its implementers from; idempotent by execution id.
			await control.RecordRun({ taskId, executionId, role: "implementer", agentId: chosen.agentId, workerId: chosen.workerId, attemptNumber: host.state().attempt, status: "starting" });
			return true;
		}
		const executionId = s.executionId;
		const machineId = s.machineId as string;
		try {
			const task = await control.PrepareTask({ taskId, revision: s.revision });
			if (task.repositoryUrl === null) {
				await host.commit((cur) => cur.executionId === executionId, null, note("no_repository", { projectId: task.projectId }));
				return false;
			}
			const workspace = await call("PrepareWorkspace", machineId, { executionId, repo: task.repositoryUrl, baseRef: task.defaultBranch ?? "main" });
			// The worktree exists from here: the record a cleanup order reads is written before the agent starts, never after.
			if (patchGate.isNew(RECORD_WORKSPACE_PATCH)) {
				await control.RecordRun({
					taskId, executionId, role: "implementer", agentId: s.agentId, workerId: machineId, attemptNumber: s.attempt, status: "starting",
					workspace: { repository: task.repositoryUrl, baseCommit: workspace.baseCommit, worktreePath: workspace.worktreePath },
				});
			}
			await call("StartAgentExecution", machineId, { executionId, worktreePath: workspace.worktreePath, role: "implement", agentId: s.agentId as string });
			await host.commit(
				(cur) => cur.status === "ASSIGNED" && cur.executionId === executionId,
				(cur) => moveTo({ ...cur, worktree: workspace.worktreePath, baseCommit: workspace.baseCommit }, "RUNNING"),
				note("run_started", { executionId, machineId }),
			);
			return true;
		} catch (error) {
			return onMachineFailure(s, error, "start");
		}
	};

	// A planner run that did not produce a plan (temporal.md "Planning", retry class `attempt`): input no attempt can make valid fails the
	// task; any other failure is counted, and the planner's own `attempt.max` budget spent blocks `execution`.
	const planning = (cur: TaskState): boolean => cur.status === "PLANNING" && !cur.stopping;
	const planFailed = async (why: string, type: string | null): Promise<boolean> => {
		if (type !== null && INVALID_TYPES.includes(type)) {
			await host.commit(planning, (cur) => moveTo({ ...cur, planAttempts: 0 }, "FAILED"), note("plan_invalid", { why, type }));
			return true;
		}
		const failures = host.state().planAttempts + 1;
		if (failures >= attemptMax) {
			await raiseBlock(planning, (cur) => ({ ...cur, planAttempts: 0 }), "execution", `${why}; attempt.max reached`, note("plan_attempts_exhausted", { why }));
		} else {
			await host.commit(planning, (cur) => ({ ...cur, planAttempts: failures }), note("plan_retry", { why, failures }));
		}
		return true;
	};

	/**
	 * PLANNING (temporal.md "Planning"): one planner run (role `plan`, a side run of the task like a reviewer's), then its decomposition
	 * proposals go through CreateChildTasks (D19). Proposals outside the requirements block `scope`; otherwise the task goes to READY.
	 * The run is registered in `sideRuns` before it starts, so a stop of the task reaches it, and its id comes from the run number.
	 */
	const plan = async (s: TaskState): Promise<boolean> => {
		if (planWakes !== null) {
			if (host.wakes() === planWakes) return false;
			planWakes = null;
			await host.commit(
				(cur) => cur.status === "PLANNING" && cur.planSelectionSeq === s.planSelectionSeq,
				(cur) => ({ ...cur, planSelectionSeq: cur.planSelectionSeq + 1 }), note("agent_reselect", { reason: "wake", role: "plan" }),
			);
			return true;
		}
		const task = await control.PrepareTask({ taskId, revision: s.revision });
		if (task.repositoryUrl === null) {
			await host.commit(planning, null, note("no_repository", { projectId: task.projectId, role: "plan" }));
			return false;
		}
		const repo = task.repositoryUrl;
		let chosen;
		let allowance: BudgetLimits | undefined;
		let policyId: string | null = null;
		const wakesAtCheck = host.wakes(); // before the check, as in `assign`: a wake during SelectAgent must still end the wait it parks
		try {
			const selected = await control.SelectAgent({ taskId, attempt: -(s.planSelectionSeq + 1) });
			chosen = selected.chosen;
			allowance = selected.allowance;
			policyId = selected.budget?.policyId ?? null;
		} catch (error) {
			// The task's budget is spent: the planner does not start either (a revision of the requirements sends a task back to PLANNING).
			if (failureType(error) === RUN_BUDGET_EXHAUSTED) {
				return pauseForBudget(
					(cur) => planning(cur) && cur.planSelectionSeq === s.planSelectionSeq,
					(cur) => ({ ...cur, planSelectionSeq: cur.planSelectionSeq + 1 }), error, "plan",
				);
			}
			if (failureType(error) !== NO_ELIGIBLE_AGENT) throw error;
			planWakes = patchGate.isNew(WAKE_BEFORE_CHECK_PATCH) ? wakesAtCheck : host.wakes();
			const dedupKey = `no_eligible_agent:${taskId}:plan`;
			await control.NotifyUser({ id: stableId("notice", taskId, dedupKey), eventType: "no_eligible_agent", dedupKey, taskId });
			await host.commit(planning, null, note("no_eligible_agent", { role: "plan" }));
			return true;
		}
		const runSeq = s.runSeq + 1;
		const executionId = stableId("run", taskId, "plan", runSeq);
		const machineId = chosen.workerId;
		const agentId = chosen.agentId;
		const registered = await host.commit(
			(cur) => planning(cur) && cur.runSeq === s.runSeq && cur.planSelectionSeq === s.planSelectionSeq,
			(cur) => ({ ...cur, runSeq, planSelectionSeq: cur.planSelectionSeq + 1, sideRuns: { ...cur.sideRuns, [executionId]: { role: "plan", agentId, machineId } } }),
			note("side_run_started", { executionId, role: "plan", agentId, machineId }),
		);
		if (!registered) return true;
		const row = { taskId, executionId, role: "planner" as const, agentId, workerId: machineId, attemptNumber: null };
		const release = (): Promise<boolean> => host.commit(() => true, (cur) => withoutSideRun(cur, executionId), note("side_run_ended", { executionId, role: "plan" }));
		// A priced planner run is watched on the allowance its selection granted (what is left of the tree's budget, less what the live runs of the tree reserve).
		const cut: RunCut | undefined = allowance !== undefined && (allowance.tokens !== null || allowance.cost !== null) && patchGate.isNew(PLAN_BUDGET_PATCH)
			? { allowance: { tokens: allowance.tokens, cost: allowance.cost }, usage: null } : undefined;
		let raced;
		try {
			await control.RecordRun({ ...row, status: "starting" });
			const prepared = await raceStop(planning, () => call("PrepareWorkspace", machineId, { executionId, repo, baseRef: task.defaultBranch ?? "main" }));
			if (!prepared.stopped && patchGate.isNew(RECORD_WORKSPACE_PATCH)) {
				await control.RecordRun({ ...row, status: "starting", workspace: { repository: repo, baseCommit: prepared.value.baseCommit, worktreePath: prepared.value.worktreePath } });
			}
			raced = prepared.stopped
				? { stopped: true as const, confirmed: await stopOnMachine(machineId, executionId) }
				: await runOnMachine(machineId, executionId, prepared.value.worktreePath, "plan", agentId, planning, cut);
		} catch (error) {
			await control.RecordRun({ ...row, status: "failed", errorCode: "machine_failure" });
			await release();
			if (!(error instanceof ActivityFailure || error instanceof ApplicationFailure)) throw error;
			return planFailed(`planner: ${error instanceof ActivityFailure ? (error.cause?.message ?? error.message) : error.message}`, failureType(error));
		}
		if (raced.stopped) {
			await control.RecordRun({ ...row, status: "cancelled" });
			// A stop the machine did not confirm stays in the state: the stop of the task asks it again.
			if (raced.confirmed || !host.state().stopping) await release();
			return true;
		}
		// The run reached its allowance: it is stopped by the ordinary stop path (a side run of the task) and the task pauses in PLANNING, like an implementer's.
		if (cut !== undefined && cut.usage !== null) {
			return cutForBudget({ row, guard: planning, afterStop: "PLANNING", where: "plan-run", allowance: cut.allowance, policyId }, cut.usage);
		}
		const outcome = raced.value;
		await control.RecordRun({ ...row, ...endRow(outcome, limitOf(settings, LIMIT_MAX_WAIT_KEY)) });
		await release();
		if (outcome.status === "limit") {
			// Not a failure of the planner: the wait (or the block) spends none of its attempts.
			if (!canWait(outcome.waitSeconds)) {
				await raiseBlock(planning, (cur) => ({ ...cur, planAttempts: 0 }), "usage_limit", "the planner hit a usage limit", note("usage_limit", { role: "plan" }));
			} else {
				await sleepToReset(`planner:${runSeq}`, outcome.waitSeconds, planning);
			}
			return true;
		}
		if (outcome.status !== "collected") return planFailed(`the planner run ended as ${outcome.status}`, null);
		if (outcome.report.finalStatus === "failed") return planFailed("the planner reported failure", null);
		const proposals = outcome.report.proposals ?? [];
		let outcomes: Awaited<ReturnType<LifecycleControl["CreateChildTasks"]>> = [];
		if (proposals.length > 0) outcomes = await control.CreateChildTasks({ parentTaskId: taskId, executionId, proposals });
		const created = outcomes.flatMap((item) => (item.childTaskId !== null && item.state === "auto_created" ? [item.childTaskId] : []));
		const open = outcomes.filter((item) => item.state === "open").map((item) => ({ proposalId: item.proposalId, reason: item.reason }));
		const outOfScope = open.filter((item) => item.reason === "covers_empty" || item.reason === "covers_unknown");
		const withChildren = (cur: TaskState): TaskState =>
			({ ...cur, planAttempts: 0, childIds: [...cur.childIds, ...created.filter((id) => !cur.childIds.includes(id))] });
		const detail = { executionId, created, open };
		if (outOfScope.length > 0) {
			const reason = `the plan has proposals outside the requirements: ${outOfScope.map((item) => `${item.proposalId} (${item.reason})`).join(", ")}`;
			await raiseBlock(planning, withChildren, "scope", reason, note("plan_out_of_scope", detail));
			return true;
		}
		await host.commit(planning, (cur) => landing(withChildren(cur), "READY"), note("planned", detail));
		return true;
	};

	const verify = async (s: TaskState): Promise<boolean> => {
		const executionId = s.lastExecutionId as string;
		const machineId = s.machineId as string;
		const round = s.rework + 1;
		try {
			const first = await call("RunAutomatedChecks", machineId, { executionId, checkId: CHECK_ID });
			// D26: a mandatory check that did not run first gets an agent run to repair its cause (autoFix.max of them); only then it blocks.
			const repairAttempted = first.status === "not_run" && s.autoFix >= autoFixMax;
			// A stop asked while the checks or the review run (`stopping`) ends this verification: the step then goes to `stopRun`, which stops every live run.
			const still = (cur: TaskState): boolean => cur.status === "VERIFYING" && cur.rework === s.rework && !cur.stopping;
			const review = await reviewerWithPlace({ taskId, round, repairAttempted, machineId: s.machineId, checks: [{ name: CHECK_ID, mandatory: true, status: first.status }] }, still);
			switch (review.kind) {
				case "stopped":
					break;
				case "reviewer":
					await runReview(s, review.agentId, round, still);
					break;
				case "repair":
					await host.commit(still, (cur) => ({ ...landing(cur, "REWORK_REQUIRED"), autoFix: cur.autoFix + 1 }), note("check_repair", { round, names: review.names, autoFix: s.autoFix + 1 }));
					break;
				case "failed":
					if (s.rework >= reworkMax) await raiseBlock(still, (cur) => ({ ...cur, autoFix: 0 }), "rework_limit", `rework.maxRounds ${reworkMax} reached: ${review.names.join(", ")}`, note("rework_limit", { round }));
					else await host.commit(still, (cur) => ({ ...landing(cur, "REWORK_REQUIRED"), rework: cur.rework + 1, autoFix: 0 }), note("rework_required", { round, names: review.names }));
					break;
				case "none":
					await raiseBlock(still, (cur) => cur, "check_environment", review.reason, note("review_unavailable", { reason: review.reason }));
					break;
				case "blocked":
					await raiseBlock(still, (cur) => ({ ...cur, autoFix: 0 }), "check_environment", `checks not run: ${review.names.join(", ")}`, note("checks_not_run", { names: review.names }));
					break;
			}
			return true;
		} catch (error) {
			return onMachineFailure(s, error, "verification");
		}
	};

	const waitForDependencies = async (s: TaskState, parkOnOpen: boolean): Promise<boolean> => {
		let open: readonly string[] = [];
		let failed: readonly string[] = [];
		try {
			({ open, failed } = await control.ResolveDependencies({ taskId }));
		} catch (error) {
			if (failureType(error) !== DEPENDENCY_CYCLE) throw error;
			if (s.status === "READY") await host.commit((cur) => cur.status === s.status, (cur) => moveTo(cur, "WAITING_DEPENDENCIES"), note("dependency_cycle"));
			else await raiseBlock((cur) => cur.status === s.status, (cur) => cur, "dependency", "dependency cycle", note("dependency_cycle"));
			return true;
		}
		const here = (cur: TaskState): boolean => cur.status === s.status;
		if (s.status === "READY") {
			await host.commit(here, (cur) => moveTo(cur, open.length === 0 && failed.length === 0 ? "ASSIGNED" : "WAITING_DEPENDENCIES"), note("dependencies_resolved", { open: open.length, failed: failed.length }));
			return true;
		}
		if (failed.length > 0) {
			await raiseBlock(here, (cur) => cur, "dependency", `failed dependencies: ${failed.join(", ")}`, note("dependency_failed", { failed }));
			return true;
		}
		if (open.length === 0) {
			await host.commit(here, (cur) => moveTo(cur, "ASSIGNED"), note("dependencies_satisfied"));
			return true;
		}
		return !parkOnOpen;
	};

	const step = async (s: TaskState): Promise<boolean> => {
		if (s.status !== "PLANNING") planWakes = null;
		switch (s.status) {
			case "CREATED":
				await control.PrepareTask({ taskId, revision: s.revision });
				await host.commit((cur) => cur.status === "CREATED", (cur) => moveTo(cur, "PLANNING"), note("prepared"));
				return true;
			case "PLANNING":
				// A stop of the task (stopping is set, the planner is a side run) lands through stopRun, back in PLANNING or where afterStop says.
				return s.stopping ? stopRun(s) : plan(s);
			case "READY":
				return waitForDependencies(s, false);
			case "WAITING_DEPENDENCIES":
				return waitForDependencies(s, true);
			case "ASSIGNED":
				return assign(s);
			case "RUNNING":
				return s.stopping ? stopRun(s) : monitorRun(s);
			case "CANCELLING":
				return stopRun(s);
			case "VERIFYING":
				return s.stopping ? stopRun(s) : verify(s);
			case "REWORK_REQUIRED":
				await host.commit((cur) => cur.status === "REWORK_REQUIRED", (cur) => ({ ...moveTo(cur, "ASSIGNED"), attemptsInRound: 0 }), note("rework_assigned", { rework: s.rework }));
				return true;
			case "AWAITING_APPROVAL":
				// An approval waits for its base check; with none, the owner's decision moves the task on.
				return s.pendingApproval !== null && !s.stopping ? confirmApproval(s) : false;
			default:
				// BLOCKED, PAUSED: the owner or a decision moves the task on.
				return false;
		}
	};

	for (;;) {
		const s = host.state();
		if (isFinal(s.status)) break;
		const seen = host.nudges();
		try {
			const more = await step(s);
			infraStreak = 0;
			backoff.reset();
			if (more) continue;
		} catch (error) {
			// A control activity out of retries (temporal.md class `infra`) ends the step, never the workflow: the task blocks `execution`.
			if (!isInfra(error)) throw error;
			await settleInfraFailure(s, error);
			continue;
		}
		host.parked(true);
		try {
			await condition(() => host.nudges() !== seen || isFinal(host.state().status));
		} finally {
			host.parked(false);
		}
	}

	// The accepted work leaves through the machine that ran it (temporal.md, PublishArtifacts after ACCEPTED).
	const done = host.state();
	if (done.status === "ACCEPTED" && done.machineId !== null && done.lastExecutionId !== null) {
		const branch = taskBranch(taskId);
		try {
			// The task is final here: nothing can park the driver or move the state, so a control activity out of retries is waited out
			// (`durably`) instead of failing the workflow. The commits carry per-event dedupe keys, so a repeat writes the same event.
			const task = await durably(() => control.PrepareTask({ taskId, revision: done.revision }));
			const published = await call("PublishArtifacts", done.machineId, { branch, target: task.defaultBranch ?? "main" });
			await durably(() => host.commit(() => true, null, { ...note("published", { branch, url: published.url, created: published.created }), effect: { kind: "pullRequest", branch, url: published.url } }));
		} catch (error) {
			if (!(error instanceof ActivityFailure)) throw error;
			const message = error.cause?.message ?? error.message;
			// A failed publish is a run row of its own (temporal.md: external class), not only an event.
			await durably(() => control.RecordRun({ taskId, executionId: stableId("run", taskId, "publish", done.attempt), role: "implementer", agentId: done.agentId, workerId: done.machineId, attemptNumber: done.attempt + 1, status: "failed", errorCode: failureType(error) ?? undefined, errorMessage: message }));
			await durably(() => host.commit(() => true, null, note("publish_failed", { branch, type: failureType(error), message })));
		}
	}
};
