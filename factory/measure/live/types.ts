// Shared shapes of the live driver: what a run is, what one timed step and one saved result look like, and the three ports the
// driver stands on besides the adapter (workspace, stop injector, chief engineer). Types only; no behaviour.
import type { RunRole, StartInput } from "../../adapters/api.ts";

/** The activity families the live runs feed (measurement plan section 4); a step of a run is a sample of one of them. */
export const ACTIVITY_FAMILIES = ["StartAgentExecution", "MonitorExecution", "CollectResults", "StopExecution", "AskChiefEngineer", "AnswerBlock"] as const;
export type ActivityFamily = (typeof ACTIVITY_FAMILIES)[number];

export type LiveRole = RunRole | "chief_engineer";
/** Which model argument a run takes: the cheap one for every role but the chief engineer, whose model the owner names. */
export type ModelSource = "haiku" | "engineer";
/** What the run's worktree holds before the agent starts: the first commit, or a first commit plus the finished `add` change (for a review). */
export type WorkspaceSeed = "base" | "implemented";

export interface RunSpec {
	readonly id: string;
	readonly role: LiveRole;
	readonly title: string;
	/** A short invented task text; never private data. */
	readonly prompt: string;
	readonly modelFrom: ModelSource;
	/** The activity families the run feeds, for the report. */
	readonly families: readonly ActivityFamily[];
	/** Set: the driver calls the stop injector this many seconds of clock time after the start returned (run I4). */
	readonly stopAfterSeconds: number | null;
	readonly seed: WorkspaceSeed;
	/** `StartInput.maxSeconds`: the runner stops the run at it. */
	readonly maxSeconds: number;
	readonly rights: StartInput["rights"];
	/** Chief engineer runs only: which bounded engineer step the run exercises. */
	readonly engineerStep: "rightRequest" | "blockAnswer" | null;
}

/** One kind of timed step. `validate` and `cleanup` and `cancel` belong to no measured family (family null). */
export type StepKind = "validate" | "start" | "status" | "collect" | "stop" | "cleanup" | "cancel";

/** One line of `steps.jsonl`, and one element of a result's `steps`. A failed step has `ok: false`: it is not a sample of a healthy call. */
export interface StepTiming {
	readonly runId: string;
	readonly kind: StepKind;
	readonly family: ActivityFamily | null;
	readonly seconds: number;
	readonly ok: boolean;
	/** ISO time the step ended, by the driver's clock. */
	readonly at: string;
}

/** Usage as the adapter reports it; a figure it did not give is absent, never zero. */
export interface UsageSummary {
	readonly provider: string;
	readonly model: string | null;
	readonly source: "reported" | "estimated";
	readonly wallSeconds: number | null;
	readonly tokensIn?: number;
	readonly tokensOut?: number;
	readonly costEstimate?: number;
}

export type RunStatusSaved = "finished" | "failed" | "watchdog";

/** The one JSON file per run, `<out>/runs/<id>.json`. */
export interface RunResult {
	readonly runId: string;
	readonly role: LiveRole;
	readonly status: RunStatusSaved;
	readonly attempt: number;
	readonly model: string;
	readonly executionId: string | null;
	readonly startedAt: string;
	readonly endedAt: string;
	/** From the start of the run (workspace prepared) to the end of cleanup. */
	readonly wallSeconds: number;
	readonly families: readonly ActivityFamily[];
	/** Every timed step, in order. */
	readonly steps: readonly StepTiming[];
	/** Number of getStatus calls (agent runs). */
	readonly statusCalls: number;
	/** The outcome status of collectResult (collected, review, died, ...), or null when none was collected. */
	readonly outcome: string | null;
	readonly usage: UsageSummary | null;
	readonly stop: { readonly afterSeconds: number; readonly seconds: number; readonly endConfirmed: boolean | null } | null;
	/** A stop-injected run that ended before the stop fired. */
	readonly stopMissed: boolean;
	/** Where the run's worktree is; kept after a watchdog so the lead can look at it. */
	readonly workspacePath: string | null;
	/** What the agent changed in its worktree, read just before the worktree was removed (paths, tracked changes against the seed and untracked files); null when it could not be read or the run had no worktree. The proof that a run wrote its files. */
	readonly changedFiles?: readonly string[] | null;
	readonly error: string | null;
	/** Set on a watchdog result: the name of the call that was abandoned. */
	readonly watchdogCall: string | null;
}

/** A prepared disposable git worktree of one run. */
export interface PreparedWorkspace {
	readonly path: string;
	/** The paths the run changed since the worktree was prepared (modified, added or untracked). */
	changedFiles(): Promise<readonly string[]>;
	dispose(): Promise<void>;
}

export interface WorkspacePort {
	prepare(run: RunSpec, attempt: number): Promise<PreparedWorkspace>;
}

export interface StopTarget {
	readonly runId: string;
	readonly executionId: string;
}

/** Orders a running run to stop (run I4). The driver times the call. `endConfirmed` is what the stop path answered, null when it says nothing. */
export interface StopInjector {
	stop(target: StopTarget): Promise<{ readonly endConfirmed: boolean | null }>;
}

export interface EngineerStepTiming {
	readonly kind: "start" | "status" | "collect";
	readonly seconds: number;
	readonly ok: boolean;
}

export interface EngineerRunReport {
	readonly steps: readonly EngineerStepTiming[];
	readonly outcome: string | null;
	readonly usage: UsageSummary | null;
	/** Set when the run gave no answer (the engineer waited, the run was lost, a step threw): the steps are still saved, the run is saved as failed with this text. */
	readonly failure?: string;
}

/**
 * The chief engineer's bounded steps (control/activities/engineer-run.ts), as the driver needs them: one whole engineer run for a
 * right request and one for a block answer, returning the timing of its start, status and collect steps. The real implementation
 * belongs to the control component and needs its database, so it is a port; `wired: false` makes the driver refuse before any spend.
 */
export interface EngineerPort {
	readonly wired: boolean;
	askRightRequest(model: string): Promise<EngineerRunReport>;
	answerBlock(model: string): Promise<EngineerRunReport>;
}
