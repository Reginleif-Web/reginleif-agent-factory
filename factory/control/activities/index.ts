import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Repo } from "../../db/repo/index.ts";
import { routingReadRepo } from "../../db/repo/routing-reads.ts";
import { taskRuns } from "../../db/schema/runs.ts";
import { createRegistryService } from "../../registry/service.ts";
import type { SettingsReader } from "../../db/repo/settings.ts";
import { loadActivityCatalog } from "../activity-catalog.ts";
import { boundStep, type DeadlineTimer, type StepBound } from "../step-deadline.ts";
import { abandonAnswerBlockRun, AnswerBlock, type AnswerBlockInput, type AnswerBlockResult } from "./answer-block.ts";
import { abandonAskChiefEngineerRun, AskChiefEngineer, type AskChiefEngineerInput, type AskChiefEngineerResult, type AskChiefEngineerWiring } from "./chief-engineer.ts";
import { MachineLiveness, type MachineLivenessInput } from "./machine-liveness.ts";
import { LoadSettings } from "./load-settings.ts";
import { NotifyUser, type NotifyUserInput } from "./notify-user.ts";
import { PersistTaskEvent, type PersistTaskEventInput } from "./persist-task-event.ts";
import { PrepareTask, type PrepareTaskInput } from "./prepare-task.ts";
import { ReadDecision, type ReadDecisionInput } from "./read-decision.ts";
import { RecordDecisionOutcome, type RecordDecisionOutcomeInput } from "./record-decision-outcome.ts";
import { RecordRun, type RecordRunInput } from "./record-run.ts";
import { CreateChildTasks, type CreateChildTasksInput } from "./create-child-tasks.ts";
import { RequestReview, type RequestReviewInput } from "./request-review.ts";
import { ChooseBlockHandler, type ChooseBlockHandlerInput } from "./block-handler.ts";
import { createCaptureRegulationVersion } from "./capture-regulation.ts";
import { jsonPlainActivities } from "./json-plain.ts";
import { createRecordPrecedent, type RecordPrecedentInput } from "./record-precedent.ts";
import { ResolveDependencies } from "./resolve-dependencies.ts";
import { AskQuestionGate, ReadBlockFacts, RecordReview, type AskQuestionGateInput, type RecordReviewInput } from "./run-outcomes.ts";
import { SelectAgent, type SelectAgentInput } from "./select-agent.ts";

export { MachineLiveness, type MachineLivenessInput, type MachineLivenessResult } from "./machine-liveness.ts";
export { LoadSettings } from "./load-settings.ts";
export { PersistTaskEvent, type PersistTaskEventInput } from "./persist-task-event.ts";
export { ReadDecision, type ReadDecisionInput, type ReadDecisionResult } from "./read-decision.ts";
export { RecordDecisionOutcome, type RecordDecisionOutcomeInput, type RecordDecisionOutcomeResult } from "./record-decision-outcome.ts";
export { DecisionNotFoundError, isRefusalCode, refusalCodes, TASK_CLOSED, type RefusalCode } from "./refusal.ts";

// The local activities bound to a repo and a database (connected as af_control), keyed by their ActivityCatalog names. Each
// takes one argument, as Temporal passes it. Timeouts come from the settings `act.<Name>.*` through the ActivityCatalog.
// NotifyUser takes the time here, outside the workflow: the workflow code has no clock it may pass on.
// Every catalog `local` activity is registered here and nothing else (a test holds the two lists together; the chief engineer's `loop` steps
// are `createEngineerSteps` below), and every result leaves through `jsonPlainActivities`: the JSON payload converter of a local activity holds
// no bigint or Date, so one mapping at this boundary maps them.
export const createControlActivities = (repo: Repo, db: PostgresJsDatabase<any>, chiefEngineer?: AskChiefEngineerWiring) => {
	const recordPrecedent = createRecordPrecedent({ service: createRegistryService(repo), records: repo.registry.records });
	const captureRegulationVersion = createCaptureRegulationVersion({
		repo, db,
		getRun: async (id) => (await db.select({ regulationVersionId: taskRuns.regulationVersionId }).from(taskRuns).where(eq(taskRuns.id, id)).limit(1))[0],
	});
	return jsonPlainActivities({
		ReadDecision: (input: ReadDecisionInput) => ReadDecision(repo, input),
		RecordDecisionOutcome: (input: RecordDecisionOutcomeInput) => RecordDecisionOutcome(repo, input),
		PersistTaskEvent: (event: PersistTaskEventInput) => PersistTaskEvent(repo.taskEvents, event),
		LoadSettings: (input: { keys: readonly string[] }) => LoadSettings(repo.settings, input.keys),
		// Package 57: one liveness pass; it needs the database handle for its per-worker transactions.
		MachineLiveness: (input: MachineLivenessInput) => MachineLiveness(db, input),
		PrepareTask: (input: PrepareTaskInput) => PrepareTask(repo, input),
		ResolveDependencies: (input: { taskId: string }) => ResolveDependencies(repo, input),
		SelectAgent: (input: SelectAgentInput) => SelectAgent({ ...repo, reads: routingReadRepo(db) }, input),
		// Only the id and the flag leave the activity: the stored row carries a bigint `seq` and an xid8.
		NotifyUser: async (input: Omit<NotifyUserInput, "now">) => {
			const { notification, created } = await NotifyUser(db, { ...input, now: new Date() });
			return { id: notification.id, created };
		},
		RequestReview: (input: RequestReviewInput) => RequestReview(db, input),
		RecordRun: (input: RecordRunInput) => RecordRun(db, input, new Date()),
		// The typed run outcomes (temporal.md "Run outcomes"): the question gate, the block handler choice and the review record.
		AskQuestionGate: (input: AskQuestionGateInput) => AskQuestionGate(repo, db, input),
		// The block handler choice is pure over its input (temporal.md): the facts of the data it needs come from ReadBlockFacts, which the workflow calls first.
		ReadBlockFacts: (input: Pick<ChooseBlockHandlerInput, "kind" | "cause">) => ReadBlockFacts(repo, input, chiefEngineer),
		ChooseBlockHandler: async (input: ChooseBlockHandlerInput) => ChooseBlockHandler(input),
		RecordReview: (input: RecordReviewInput) => RecordReview(db, input),
		// The planner run's decomposition proposals (temporal.md "Planning"): children inside the limits, the rest left open.
		CreateChildTasks: (input: CreateChildTasksInput) => CreateChildTasks(db, input),
		// Advice from a settled case, written through RegistryService as a draft (registry-authority); the result is the stored row.
		RecordPrecedent: (input: RecordPrecedentInput) => recordPrecedent(input),
		// The regulation version active at a run's start, captured once into the run row (registry-capture).
		CaptureRegulationVersion: (input: { readonly runId: string }) => captureRegulationVersion(input),
	});
};

export type ControlActivities = ReturnType<typeof createControlActivities>;

// The chief engineer's two steps (catalog place `loop`): plain functions the Control Worker's loops call (control/main.ts), never registered with
// the Temporal worker, so no workflow can schedule them as local activities and no workflow task bounds them. Each does one bounded piece of an
// engineer run and is repeated by its caller with the same key; without the wiring (no adapter in this process) the engineer is unavailable: the
// work waits and nobody is told. Their results are plain data and never cross a payload converter, so they need no boundary mapping.
//
// No Temporal timeout bounds them either, so the steps are made with their bound (control/step-deadline.ts): one call is cut off after its `S`, the loop
// calls it again on its next pass, and calls that keep timing out for the whole `C` end the engineer's run as failed, the way a failure of the engineer ends
// it (the work stays open, the next call makes a new attempt). There is no way to make a step without its bound.
export type EngineerStepName = "AskChiefEngineer" | "AnswerBlock";

export interface EngineerStepGuard {
	readonly bounds: Readonly<Record<EngineerStepName, StepBound>>;
	/** Tests inject a fake timer and clock; production uses the real ones. */
	readonly timer?: DeadlineTimer;
	readonly now?: () => number;
	readonly log?: (message: string, error: unknown) => void;
}

/** `act.AskChiefEngineer.S|C` and `act.AnswerBlock.S|C` of the settings: the deadline of one call and the window of repeated timeouts (3 x S, R-C). Throws, like the start check, when one is unset or invalid. */
export const loadEngineerStepBounds = async (settings: SettingsReader): Promise<Record<EngineerStepName, StepBound>> => {
	const catalog = await loadActivityCatalog(settings);
	const boundOf = (name: EngineerStepName): StepBound => {
		const { S, C } = catalog.timeouts(name);
		return { seconds: S!, windowSeconds: C! };
	};
	return { AskChiefEngineer: boundOf("AskChiefEngineer"), AnswerBlock: boundOf("AnswerBlock") };
};

export const createEngineerSteps = (repo: Repo, db: PostgresJsDatabase<any>, chiefEngineer: AskChiefEngineerWiring | undefined, guard: EngineerStepGuard) => {
	const common = { ...(guard.timer === undefined ? {} : { timer: guard.timer }), ...(guard.now === undefined ? {} : { now: guard.now }), ...(guard.log === undefined ? {} : { log: guard.log }) };
	return {
		AskChiefEngineer: boundStep<AskChiefEngineerInput, AskChiefEngineerResult>({
			...common, name: "AskChiefEngineer", bound: guard.bounds.AskChiefEngineer,
			keyOf: (input) => input.requestId,
			step: (input, signal) => AskChiefEngineer(repo, db, chiefEngineer, input, new Date(), signal),
			timedOut: () => ({ outcome: "waiting", reason: "step_timeout" }),
			abandon: (input) => abandonAskChiefEngineerRun(db, chiefEngineer, input, new Date()),
		}),
		AnswerBlock: boundStep<AnswerBlockInput, AnswerBlockResult>({
			...common, name: "AnswerBlock", bound: guard.bounds.AnswerBlock,
			keyOf: (input) => input.taskId,
			step: (input, signal) => AnswerBlock(repo, db, chiefEngineer, input, new Date(), signal),
			timedOut: () => ({ outcome: "waiting", reason: "step_timeout" }),
			abandon: (input) => abandonAnswerBlockRun(repo, db, chiefEngineer, input, new Date()),
		}),
	};
};

export type EngineerSteps = ReturnType<typeof createEngineerSteps>;
