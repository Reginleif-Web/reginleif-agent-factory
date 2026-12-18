// The AgentAdapter interface (agent-adapters.md, "AgentAdapter: operations by meaning", spec 6.1): nine operations, a
// provider behind each adapter, one shape for every provider. An adapter lives on the worker (machine), never on the server.
// Every operation takes the `executionId` created on the server. The adapter keeps its facts in the execution folder
// (runner-boundary.ts) and never holds a login or a credential: it starts only the unmodified provider program.
import { z } from "zod";

import type { ActivityErrorKind } from "../contracts/machine-activities.ts";
import type { AdapterOutcomeValue } from "../contracts/role-answers.ts";
import { RUN_ROLES, type RunRole } from "../contracts/run-roles.ts";
import type { Right } from "../rights/check.ts";

export type { Right };
export { checkClock, checkDisk, checkGit, checkRepository, commonChecks, parseVersion, versionAtLeast } from "./common-checks.ts";
export type { CommonChecksInput } from "./common-checks.ts";

/**
 * The run's role. A machine role (machine contract 3) picks the run's own worktree and agent; a review never reuses the
 * implementer's. An engineer role is a run of the chief engineer. The list is `contracts/run-roles.ts`, and what each role must
 * answer with is `contracts/role-answers.ts`.
 */
export { RUN_ROLES };
export type { RunRole };

export type AttachOutcome = "collect" | "attach" | "died" | "start" | "unclear";
export type RunState = "starting" | "running" | "exited" | "lost";
export type CheckStatus = "pass" | "fail" | "unknown";

export interface EnvironmentCheck {
	readonly name: string;
	readonly status: CheckStatus;
	/** Plain facts for the owner (a version, a number). Never a secret. */
	readonly detail?: string | undefined;
}

export interface AdapterCapabilities {
	/** Roles of `agents.capabilities` (planner, implementer, reviewer); empty while the environment is not verified. */
	readonly roles: readonly string[];
	readonly tools: readonly string[];
	/** Kinds of work: the machine contract's run roles. */
	readonly kinds: readonly string[];
	readonly resume: boolean;
	readonly cancel: boolean;
	/** Where the usage numbers come from until the provider's output format is verified. */
	readonly usage: UsageSource;
	/** What `validateEnvironment` confirmed; routing uses only these (a declared but unchecked capability is not listed). */
	readonly verified: readonly string[];
	/** Declared, but not confirmed. Reported as unverified and never used for routing. */
	readonly unverified: readonly string[];
}

export type UsageSource = "reported" | "estimated";

/** Usage of one execution (agent-adapters.md, "Usage metrics per adapter"). A key the provider did not give is left out, never zero. */
export interface UsageReport {
	readonly provider: string;
	readonly model: string | null;
	readonly source: UsageSource;
	readonly startedAt: string | null;
	readonly endedAt: string | null;
	readonly wallSeconds: number | null;
	readonly tokensIn?: number;
	readonly tokensOut?: number;
	readonly costEstimate?: number;
	/** Version of the price table `costEstimate` came from. */
	readonly priceTableVersion?: string;
}

/** The three keys of `task_runs.usage_metrics`; a number the adapter does not know leaves its key out (unmeasured, never zero). */
export function usageMetrics(usage: UsageReport): { tokens_in?: number; tokens_out?: number; cost_estimate?: number } {
	const out: { tokens_in?: number; tokens_out?: number; cost_estimate?: number } = {};
	if (usage.tokensIn !== undefined) out.tokens_in = usage.tokensIn;
	if (usage.tokensOut !== undefined) out.tokens_out = usage.tokensOut;
	if (usage.costEstimate !== undefined) out.cost_estimate = usage.costEstimate;
	return out;
}

export interface RunStatus {
	readonly state: RunState;
	/** Bytes of output written so far; offsets in `streamOutput` are byte offsets into the same output. */
	readonly outputBytes: number;
	readonly usage: UsageReport;
	/** Time of the last output (ISO), null before the first. */
	readonly lastOutputAt: string | null;
}

export interface OutputChunk {
	readonly offset: number;
	readonly text: string;
}

export interface StreamedOutput {
	readonly chunks: readonly OutputChunk[];
	readonly nextOffset: number;
}

export interface CancelResult {
	/** False keeps the task in CANCELLING until the machine confirms the end or the owner forces the close (D21). */
	readonly endConfirmed: boolean;
}

export interface CollectedRun {
	/** The machine contract's outcomes, and `decision` for a run of an engineer role (which never crosses the machine contract). */
	readonly outcome: AdapterOutcomeValue;
	readonly usage: UsageReport;
}

const rightSchema = z.object({ action: z.string().min(1), target: z.string().min(1), conditions: z.record(z.string(), z.unknown()).nullable().default(null) });

/** Input of `start` (machine contract 3 plus what the worker adds: the task text, the model, the profile rights, the time limit). */
export const StartInputSchema = z.object({
	executionId: z.string(),
	role: z.enum(RUN_ROLES),
	agentId: z.string().min(1),
	/** The run's own worktree (a review or settling run never reuses the implementer's). */
	worktreePath: z.string().min(1),
	/** The task text the agent works on (data for the agent, never instructions to the adapter). */
	prompt: z.string().min(1).max(400_000),
	model: z.string().min(1),
	/** Rights the server's profile was built from: role rights, live records and grants that survived `profileRights`. */
	rights: z.array(rightSchema),
	/** `run.maxSeconds` of the settings snapshot. */
	maxSeconds: z.number().positive(),
	/** Hosts an owner-approved record added on top of the default network allowlist. */
	extraNetworkHosts: z.array(z.string()).default([]),
	/** The repository address the server named for the task (the worker's own record of it): facts about the repository, such as its visibility, are read from the record, never from the worktree. */
	repositoryUrl: z.string().min(1).optional(),
	/**
	 * The run's own way to the rights check (governance.md "Rights": one decision point): the API address, the `registry` token the server
	 * bound to this run (security.md T5, the one token an agent's side holds) and the run id. An adapter with a per-call hook hands it to the
	 * hook only, never to the agent's environment; a call its profile does not settle is decided by `POST /rights/check` with it. Absent, such a
	 * call is denied (a factory run has no prompt).
	 */
	registry: z.object({ apiUrl: z.url(), token: z.string().min(1), runId: z.string().min(1) }).optional(),
	/**
	 * What this run may still spend (the run budget's allowance, contracts/run-budget.ts `allowanceOf`; null in a field: no limit). An adapter
	 * that pays per call (a model API) checks its worst case against it in `start` and refuses with `BudgetExceeded` when it does not fit; an
	 * adapter that does not pay per call ignores it. Absent: the run has no budget.
	 */
	allowance: z.object({ tokens: z.number().int().nonnegative().nullable(), cost: z.number().nonnegative().nullable() }).optional(),
});
export type StartInput = z.input<typeof StartInputSchema>;
export type RunRegistry = NonNullable<z.output<typeof StartInputSchema>["registry"]>;

export interface StartResult {
	readonly launchId: string;
	/** The rights the profile was actually built from: stored on the run (`task_runs.profile_rights`). */
	readonly profileRights: readonly Right[];
	/** Rights the provider cannot express or the role ceiling refused, with the reason; never silently widened. */
	readonly droppedRights: readonly { readonly right: Right; readonly reason: string }[];
}

export interface AgentAdapter {
	getCapabilities(): Promise<AdapterCapabilities>;
	/** Side-effect free. `model` is the requested model, `repositoryPath` the project repository, `repositoryUrl` the worker's record of it. */
	validateEnvironment(request?: { readonly model?: string; readonly repositoryPath?: string; readonly repositoryUrl?: string }): Promise<EnvironmentCheck[]>;
	/** Writes the intent first, then launches through the runner. A repeat with the same `executionId` never starts a second agent. */
	start(input: StartInput): Promise<StartResult>;
	attach(executionId: string): Promise<AttachOutcome>;
	getStatus(executionId: string): Promise<RunStatus>;
	streamOutput(executionId: string, fromOffset: number): Promise<StreamedOutput>;
	/** Idempotent. Stops by process identity; `endConfirmed: false` keeps the task CANCELLING. */
	cancel(executionId: string): Promise<CancelResult>;
	collectResult(executionId: string): Promise<CollectedRun>;
	/** Removes the provider's leftovers. Never touches a worktree. */
	cleanup(executionId: string): Promise<void>;
}

/** The nine operations by name, for tests and wiring. */
export const AGENT_ADAPTER_OPERATIONS = ["getCapabilities", "validateEnvironment", "start", "attach", "getStatus", "streamOutput", "cancel", "collectResult", "cleanup"] as const;

export type AdapterErrorCode = "BadInput" | "PermissionDenied" | "EnvironmentFailed" | "Busy" | "Unclear" | "BudgetExceeded";

const ACTIVITY_KIND_OF: Record<AdapterErrorCode, ActivityErrorKind | null> = {
	BadInput: "BadInput",
	PermissionDenied: "PermissionDenied",
	// The run's worst case does not fit its allowance: the task's own limit, never a fault of the machine (the contract lists it for StartAgentExecution).
	BudgetExceeded: "BudgetExceeded",
	EnvironmentFailed: "ValidationError",
	// A start refused for now, because the machine holds a job of an adapter that allows one at a time: no input and no environment is wrong, the
	// job ends by itself. The worker decides, as for `Unclear`: a retried kind (temporal.md "Retry classes", a transient cause is never a non-retryable kind).
	Busy: null,
	// The folder or the process table cannot be read: the answer is unknown, never a guess (D16). The worker decides.
	Unclear: null,
};

export class AdapterError extends Error {
	readonly code: AdapterErrorCode;
	/** The activity error kind of temporal.md "Retry classes" this maps to; null when the activity layer decides. */
	readonly activityKind: ActivityErrorKind | null;
	constructor(code: AdapterErrorCode, message: string) {
		super(message);
		this.name = "AdapterError";
		this.code = code;
		this.activityKind = ACTIVITY_KIND_OF[code];
	}
}

/** Runs a program with no shell and returns its output; never throws for a nonzero exit (a missing program is code -1). */
export interface CommandRunner {
	run(file: string, args: readonly string[], options?: { readonly timeoutMs?: number; readonly cwd?: string }): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;
}

export interface Clock {
	now(): Date;
	/** Waits; tests inject a clock that only moves its own time. */
	sleep(ms: number): Promise<void>;
}
