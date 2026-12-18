// TaskWorkflow (temporal.md "TaskWorkflow"): one workflow per task, queue `control`, id `task-<uuid>`, start arguments
// `[{taskId}]`. It owns the in-memory state, answers the 12 decision Updates by the matrix, deduplicates by decision id across
// Continue-As-New (D23) and calls only local activities itself (D28: no activity task ever reaches the queue `control`).
// The lifecycle driver (task-lifecycle.ts, package 55) runs beside the Update handlers and shares their lock; it calls the
// machine activities on the queue of the chosen machine. `decisionsOnly` runs the matrix without the driver (package 54's bench).
//
// Workflow code: imports only `@temporalio/workflow`, types and other workflow modules; no clock, randomness, network or env
// (ids come from `stableId`, derived from the task id and a dedupe key or run number: `uuid4()` of the SDK is deterministic per replay
// but not stable when a lost workflow task re-runs in another order, so it names no object).
import {
	ActivityFailure, ApplicationFailure, allHandlersFinished, condition, continueAsNew, defineQuery, defineSignal, defineUpdate,
	proxyLocalActivities, setHandler, TemporalFailure, workflowInfo,
	type LocalActivityOptions,
} from "@temporalio/workflow";
import type { ControlActivities } from "../control/activities/index.ts";
import { TASK_CLOSED } from "../control/activities/refusal.ts";
import { allTimeoutKeys, createActivityCatalog, type ActivityName } from "../control/activity-catalog.ts";
import { patchGate } from "./patch-gate.ts";
import { stableId } from "./stable-id.ts";
import { applyCell, memoryRefusal, resolveCell } from "./task-matrix.ts";
import { DATA_CONFLICT_TYPES, DEPENDENCY_CYCLE, LIFECYCLE_SETTING_KEYS, NO_ELIGIBLE_AGENT, createBackoff, failureType, runLifecycle, type LifecycleControl, type LifecycleEvent, type LifecycleHost } from "./task-lifecycle.ts";
import {
	UPDATE_KINDS, isFinal, initialState, normalizeCarried, projectionOf,
	type DecisionUpdateInput, type HandledOutcome, type TaskState, type TaskWorkflowInput, type UpdateKind,
} from "./task-state.ts";

import { HISTORY_MAX_EVENTS_KEY, historyPressed, maxEventsOf } from "./rollover.ts";

/** Global settings key: the history length (events) at which the workflow continues as new; absent means only the server's suggestion counts. */
export { HISTORY_MAX_EVENTS_KEY };

// Failure types that retrying cannot cure (the type is the name the activity's error carries over the wire).
// StaleProjection: the row of `tasks` moved away from what this workflow decided against; a repeat reads the same row (decisions.ts).
// DedupeKeyConflict: the key already names an event with other content; a repeat finds the same stored event.
const NON_RETRYABLE = ["DecisionNotFoundError", TASK_CLOSED, "UnknownTask", DEPENDENCY_CYCLE, NO_ELIGIBLE_AGENT, ...DATA_CONFLICT_TYPES];
const KIND_MISMATCH = "DecisionKindMismatch";
// Patch id of the durable decision handler (memory follows the committed event at once, activities wait out an outage); see patch-gate.ts.
const DECISION_DURABLE_PATCH = "decision-durable-outcome";
// Patch id of the base check at the owner's approval (temporal.md "The base moved"): a history recorded before it made the task ACCEPTED in the Update itself.
const APPROVAL_CHECK_PATCH = "approval-base-check";
// An applied decision whose stored event disagrees with what the memory now gives: the memory moved between the first run and this one.
const DIVERGED = "DecisionReplayDiverged";

export const wakeSignal = defineSignal("wake");
export const stateQuery = defineQuery<TaskState>("state");

type DecisionActivities = Pick<ControlActivities, "ReadDecision" | "RecordDecisionOutcome" | "PersistTaskEvent">;
type Catalog = ReturnType<typeof createActivityCatalog>;

export async function TaskWorkflow(input: TaskWorkflowInput): Promise<TaskState> {
	let state: TaskState = input.carried ? normalizeCarried(input.carried) : initialState(input.taskId);
	const decisionsOnly = input.decisionsOnly === true;
	// Decisions handled by this run: in `decisionsOnly` mode Continue-As-New waits for at least one, so a small bound cannot loop on an empty run.
	let handledHere = 0;
	let acts: DecisionActivities | null = null;
	let control: LifecycleControl | null = null;
	let catalog: Catalog | null = null;
	let maxEvents: number | null = null;
	// What ends the lifecycle driver's waits: wake signals and every handled decision (the driver re-reads the state then).
	let wakes = 0;
	let nudges = 0;
	let parkedFlag = false;

	// Registered before the first await: an Update that arrives with the first workflow task finds its handler.
	setHandler(stateQuery, () => state);
	setHandler(wakeSignal, () => { wakes += 1; nudges += 1; });

	const bootstrap = async (): Promise<void> => {
		let settings = state.settings;
		if (settings === null) {
			// The bound of the loader cannot come from settings it loads: half the workflow task timeout keeps it below the task.
			const { LoadSettings } = proxyLocalActivities<Pick<ControlActivities, "LoadSettings">>({
				startToCloseTimeout: Math.floor(workflowInfo().taskTimeoutMs / 2), retry: { nonRetryableErrorTypes: NON_RETRYABLE },
			});
			settings = await LoadSettings({ keys: [...allTimeoutKeys(), HISTORY_MAX_EVENTS_KEY, ...LIFECYCLE_SETTING_KEYS] });
			state = { ...state, settings };
		}
		const known = createActivityCatalog(settings);
		catalog = known;
		const optionsOf = (name: ActivityName): LocalActivityOptions => {
			const { S, C } = known.timeouts(name);
			return { ...(S === undefined ? {} : { startToCloseTimeout: Math.round(S * 1000) }), ...(C === undefined ? {} : { scheduleToCloseTimeout: Math.round(C * 1000) }), retry: { nonRetryableErrorTypes: NON_RETRYABLE } }; // a kind the catalog omits stays unset: zero would be a schedule-to-close timeout that fires at once
		};
		// Each proxy is read by name: a proxy has no own keys, so spreading one would copy nothing.
		acts = {
			ReadDecision: proxyLocalActivities<Pick<ControlActivities, "ReadDecision">>(optionsOf("ReadDecision")).ReadDecision,
			RecordDecisionOutcome: proxyLocalActivities<Pick<ControlActivities, "RecordDecisionOutcome">>(optionsOf("RecordDecisionOutcome")).RecordDecisionOutcome,
			PersistTaskEvent: proxyLocalActivities<Pick<ControlActivities, "PersistTaskEvent">>(optionsOf("PersistTaskEvent")).PersistTaskEvent,
		};
		control = {
			PrepareTask: proxyLocalActivities<Pick<ControlActivities, "PrepareTask">>(optionsOf("PrepareTask")).PrepareTask,
			ResolveDependencies: proxyLocalActivities<Pick<ControlActivities, "ResolveDependencies">>(optionsOf("ResolveDependencies")).ResolveDependencies,
			SelectAgent: proxyLocalActivities<Pick<ControlActivities, "SelectAgent">>(optionsOf("SelectAgent")).SelectAgent,
			NotifyUser: proxyLocalActivities<Pick<ControlActivities, "NotifyUser">>(optionsOf("NotifyUser")).NotifyUser,
			RequestReview: proxyLocalActivities<Pick<ControlActivities, "RequestReview">>(optionsOf("RequestReview")).RequestReview,
			RecordRun: proxyLocalActivities<Pick<ControlActivities, "RecordRun">>(optionsOf("RecordRun")).RecordRun,
			RecordReview: proxyLocalActivities<Pick<ControlActivities, "RecordReview">>(optionsOf("RecordReview")).RecordReview,
			AskQuestionGate: proxyLocalActivities<Pick<ControlActivities, "AskQuestionGate">>(optionsOf("AskQuestionGate")).AskQuestionGate,
			// Built at the first call, not here: a history recorded before ReadBlockFacts existed carries a settings snapshot without its timeout,
			// and it never makes the call (BLOCK_FACTS_PATCH), so it must replay without that setting.
			ReadBlockFacts: (input) => proxyLocalActivities<Pick<ControlActivities, "ReadBlockFacts">>(optionsOf("ReadBlockFacts")).ReadBlockFacts(input),
			ChooseBlockHandler: proxyLocalActivities<Pick<ControlActivities, "ChooseBlockHandler">>(optionsOf("ChooseBlockHandler")).ChooseBlockHandler,
			CreateChildTasks: proxyLocalActivities<Pick<ControlActivities, "CreateChildTasks">>(optionsOf("CreateChildTasks")).CreateChildTasks,
		};
		maxEvents = maxEventsOf(settings);
	};
	const ready = bootstrap();
	ready.catch(() => { /* the main loop awaits `ready` and surfaces the failure; this keeps the rejection handled meanwhile */ });

	// One change of the state at a time: the matrix and the lifecycle read and change one state, and the activities they await must not interleave.
	let tail: Promise<unknown> = Promise.resolve();
	const exclusive = <T>(body: () => Promise<T>): Promise<T> => {
		const run = tail.then(body, body);
		tail = run.catch(() => undefined);
		return run;
	};

	// An activity of a decision that ran out of its own retries because the database or the worker was unreachable is asked again after one
	// pace, not turned into a failed Update: a failed Update is stored by its id and every redelivery gets the same failure, even when the
	// event behind it committed (temporal.md "Operations"). A failure that retrying cannot cure (NON_RETRYABLE) still surfaces at once.
	const durably = async <T>(work: () => Promise<T>): Promise<T> => {
		const backoff = createBackoff(catalog as Catalog, maxEvents);
		for (let round = 0; ; round += 1) {
			try {
				return await work();
			} catch (error) {
				const infra = error instanceof ActivityFailure || error instanceof ApplicationFailure;
				const type = failureType(error);
				if (!infra || (type !== null && NON_RETRYABLE.includes(type))) throw error;
				await condition(() => false, backoff.wait(round));
			}
		}
	};

	// An activity failure becomes a failure of the Update alone (a plain error would fail the workflow task and loop).
	const asUpdateFailure = (error: unknown): never => {
		if (error instanceof ActivityFailure) {
			const cause = error.cause;
			if (cause instanceof ApplicationFailure) throw ApplicationFailure.nonRetryable(cause.message, cause.type ?? "ActivityFailed");
			throw ApplicationFailure.nonRetryable(error.message, "ActivityFailed");
		}
		throw error;
	};

	const handle = (kind: UpdateKind, { decisionId }: DecisionUpdateInput): Promise<HandledOutcome> => {
		const stored = state.handled[decisionId];
		if (stored !== undefined) return Promise.resolve(stored);
		return exclusive(async (): Promise<HandledOutcome> => {
			// A repeat that waited for the lock finds the first run's outcome (the validator cannot see it yet).
			const again = state.handled[decisionId];
			if (again !== undefined) return again;
			await ready;
			const { ReadDecision, RecordDecisionOutcome, PersistTaskEvent } = acts as DecisionActivities;
			// A history recorded before this change replays the old handler: the memory follows after the outcome write, and an activity that
			// ran out of retries fails the Update (temporal.md "Replay and versions"). New executions use the durable handler.
			const durable = patchGate.isNew(DECISION_DURABLE_PATCH) ? durably : <T>(work: () => Promise<T>): Promise<T> => work();
			const memoryFirst = durable === durably;
			try {
				const read = await durable(() => ReadDecision({ decisionId }));
				if (read.kind !== kind || read.taskId !== state.taskId) throw ApplicationFailure.nonRetryable(`decision ${decisionId} is not a ${kind} of task ${state.taskId}`, KIND_MISMATCH);
				// A decision whose effect a first run already committed (its event is stored): the rows and this memory are not checked against the
				// effect again; the application repeats with the same keys and only the outcome and the memory are completed (D28).
				// Truthiness, not `!== null`: a result recorded by an older history has no such field.
				const replayed = read.applied ? read.applied : null;
				const refusal = replayed !== null ? null : (read.refusal ?? memoryRefusal(state, kind, read));
				const cell = resolveCell(state, kind);
				let outcome: HandledOutcome;
				let next: TaskState = state;
				if (replayed !== null && (cell === "R" || cell === "X")) throw ApplicationFailure.nonRetryable(`decision ${decisionId} is applied (${replayed.from} to ${replayed.to}) but this state refuses it`, DIVERGED);
				if (refusal !== null || cell === "R" || cell === "X") {
					outcome = { outcome: "refused", refusal: refusal ?? "not_allowed_in_state", status: state.status };
					const refusalReason = outcome.refusal as string;
					await durable(() => RecordDecisionOutcome({ decisionId, outcome: "refused", refusalReason }));
				} else {
					// An approval waits for the lifecycle's base check before it makes the task ACCEPTED (final); with no lifecycle (`decisionsOnly`) it takes effect at once.
					const checked = kind === "approve" && !decisionsOnly && patchGate.isNew(APPROVAL_CHECK_PATCH);
					const applied = checked ? { state: { ...state, pendingApproval: decisionId }, effect: "approval_pending" } : applyCell(state, kind, cell, read.payload);
					next = applied.state;
					if (replayed !== null && next.status !== replayed.to) throw ApplicationFailure.nonRetryable(`decision ${decisionId} was applied to ${replayed.to}, this state gives ${next.status}`, DIVERGED);
					outcome = { outcome: "applied", refusal: null, status: next.status };
					const before = state;
					await durable(() => PersistTaskEvent({
						id: stableId("event", before.taskId, `decision:${decisionId}`), taskId: before.taskId, runId: null, eventType: `decision_${kind}`,
						actorType: read.actorId === null ? "system" : "owner", actorId: read.actorId,
						payload: { decisionId, kind, from: before.status, to: next.status, effect: applied.effect, revision: next.revision },
						correlationId: decisionId, dedupeKey: `decision:${decisionId}`,
						// An approval that makes the task ACCEPTED here (no lifecycle, or a history before the base check) writes its acceptance row in the same transaction.
						...(kind === "approve" && next.status === "ACCEPTED" ? { effect: { kind: "approval" as const, decisionId } } : {}),
						projection: projectionOf(next), expect: projectionOf(before),
					}));
					// The event and the row are committed: the memory follows them at once, before the outcome write, so it never lags the row
					// (every later write of this workflow is conditional on the memory, and a lagging memory would turn it into a stale write).
					// The decision row is completed next; a failure there that only a repeat can cure is waited out, not turned into a failed Update.
					if (memoryFirst) {
						state = { ...next, handled: { ...next.handled, [decisionId]: outcome } };
						handledHere += 1;
						nudges += 1;
						await durable(() => RecordDecisionOutcome({ decisionId, outcome: "applied" }));
						return outcome;
					}
					await RecordDecisionOutcome({ decisionId, outcome: "applied" });
				}
				// A refusal changes no row: the memory takes it after the outcome write.
				state = { ...next, handled: { ...next.handled, [decisionId]: outcome } };
				handledHere += 1;
				nudges += 1;
				return outcome;
			} catch (error) {
				return asUpdateFailure(error);
			}
		});
	};

	for (const kind of UPDATE_KINDS) {
		setHandler(defineUpdate<HandledOutcome, [DecisionUpdateInput]>(kind), (args) => handle(kind, args), {
			// Form only: no activity may run in a validator. A closed task is told here only to an id it never handled.
			validator: (args) => {
				if (typeof args?.decisionId !== "string" || args.decisionId === "") throw ApplicationFailure.nonRetryable("an Update carries {decisionId}", "InvalidDecisionUpdate");
				if (isFinal(state.status) && state.handled[args.decisionId] === undefined) throw ApplicationFailure.nonRetryable(`task ${state.taskId} is ${state.status}`, TASK_CLOSED);
			},
		});
	}

	// The lifecycle's change of the state: the guard, the event and the projection of the row are written first, then memory changes
	// (a failure leaves the memory untouched and the key `lifecycle:<n>` is repeated by the retry, so a replay writes nothing twice).
	const commit = (guard: (s: TaskState) => boolean, change: ((s: TaskState) => TaskState) | null, event: LifecycleEvent): Promise<boolean> =>
		exclusive(async (): Promise<boolean> => {
			await ready;
			if (!guard(state)) return false;
			const { PersistTaskEvent } = acts as DecisionActivities;
			const before = state;
			const next = change === null ? before : change(before);
			const input = {
				id: stableId("event", before.taskId, `lifecycle:${before.eventSeq}`), taskId: before.taskId, runId: null, eventType: `lifecycle_${event.type}`,
				actorType: "workflow" as const, actorId: null,
				payload: { ...event.payload, from: before.status, to: next.status },
				correlationId: `lifecycle-${before.taskId}`, dedupeKey: `lifecycle:${before.eventSeq}`,
					...(event.effect === undefined ? {} : { effect: event.effect }),
			};
			await (change === null ? PersistTaskEvent(input) : PersistTaskEvent({ ...input, projection: projectionOf(next), expect: projectionOf(before) }));
			state = { ...next, eventSeq: before.eventSeq + 1 };
			return true;
		});

	await ready;

	// The driver ends when the task is final (after the publish of an ACCEPTED task) or fails. An activity failure never reaches here
	// (the lifecycle settles it into BLOCKED `execution`); what does is a bug in the workflow code, and it must fail the workflow TASK
	// (a plain Error: Temporal retries it after a fix is deployed), never the workflow EXECUTION (a TemporalFailure would end the task for good).
	let driverError: unknown = null;
	let driverDone = decisionsOnly;
	const driver: Promise<void> = decisionsOnly ? Promise.resolve() : (async (): Promise<void> => {
		const host: LifecycleHost = {
			taskId: state.taskId, state: () => state, wakes: () => wakes, nudges: () => nudges, commit,
			parked: (flag) => { parkedFlag = flag; },
			rollingOver: () => historyPressed(maxEvents),
			settings: state.settings as Readonly<Record<string, unknown>>, catalog: catalog as unknown as Catalog, control: control as unknown as LifecycleControl,
		};
		try {
			await runLifecycle(host);
		} catch (error) {
			driverError = error;
		} finally {
			driverDone = true;
		}
	})();

	// Continue-As-New is due on the server's suggestion or at the settings bound, and happens only at a quiet point:
	// no handler running and, with the driver, the driver parked in a wait.
	const due = (): boolean => (!decisionsOnly || handledHere > 0) && historyPressed(maxEvents);
	await condition(() => (decisionsOnly ? isFinal(state.status) : driverDone) || (due() && allHandlersFinished() && (decisionsOnly || parkedFlag)));
	if (driverError !== null) throw driverError instanceof TemporalFailure ? new Error(`the task lifecycle ended in an unsettled activity failure: ${driverError.message}`) : driverError;
	if (isFinal(state.status) || (!decisionsOnly && driverDone)) {
		await driver;
		await condition(allHandlersFinished);
		return state;
	}
	return continueAsNew<typeof TaskWorkflow>({ taskId: state.taskId, carried: state, ...(decisionsOnly ? { decisionsOnly: true } : {}) });
}
