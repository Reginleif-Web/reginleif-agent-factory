// Activity contracts of the machine lane (temporal.md: "Activities" table, "Retry classes", "Heartbeat details", "Migrations").
// The zod schemas are the contract: the production activities and the test fakes (tests/fakes/*) both import this module,
// every fake parses its input and output with these schemas at run time, and the TypeScript types are inferred from them.
import { z } from "zod";

import { CONTRACT_VERSION } from "./contract-version.ts";
import { MACHINE_RUN_ROLES } from "./run-roles.ts";

/** Version of these contracts, carried in every activity input (temporal.md, Migrations): one constant, shared with the workflow. */
export { CONTRACT_VERSION };

/**
 * Error kinds of temporal.md "Retry classes", with their class. `infra`, `workerLost`, `resource` and `external` are retried by Temporal
 * (`external` only after the target is checked by its key); `invalid` is non-retryable.
 */
export const ERROR_CLASS_OF = {
	DbUnavailable: "infra",
	ApiUnavailable: "infra",
	NetworkError: "infra",
	HeartbeatTimeout: "workerLost",
	ValidationError: "invalid",
	PermissionDenied: "invalid",
	BudgetExceeded: "invalid",
	BadInput: "invalid",
	PublishFailed: "external",
	// The machine has no room for the work right now (a generator ran out of GPU memory): retried later by Temporal like any retried
	// kind, and never an agent attempt (an attempt is a workflow loop, temporal.md "Retry classes"). Only `RunGpuJob` lists it.
	ResourceExhausted: "resource",
} as const;

export type ActivityErrorKind = keyof typeof ERROR_CLASS_OF;
export type ErrorClass = (typeof ERROR_CLASS_OF)[ActivityErrorKind];

/** A failure of an activity, as Temporal sees it: its kind, its class and whether Temporal retries it. */
export class ActivityError extends Error {
	readonly kind: ActivityErrorKind;
	readonly errorClass: ErrorClass;
	readonly retryable: boolean;

	constructor(kind: ActivityErrorKind, message: string) {
		super(message);
		this.name = "ActivityError";
		this.kind = kind;
		this.errorClass = ERROR_CLASS_OF[kind];
		this.retryable = this.errorClass !== "invalid";
	}
}

/**
 * A condition of this machine that an activity found missing or unusable (a worktree gone, no adapter or registered repository,
 * a setting absent). It is not the task's fault, so it is never `invalid`: `toActivityError` (worker/activities/wrap.ts) sends it
 * out as a retried kind, and the lifecycle ends up BLOCKED, never FAILED. A wrong argument stays `ActivityError("ValidationError")`.
 */
export class MachineStateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MachineStateError";
	}
}

/**
 * Machine activities: every activity of the catalog whose place is not `local` (`machine` queue or the `gpu` queue). Written
 * out as literals because the catalog's helpers widen `place` to ActivityPlace (control/activity-catalog.ts), so a type cannot
 * be derived from the catalog. contracts.test.ts checks this list against the catalog at run time.
 */
export const MACHINE_ACTIVITY_LIST = [
	"PrepareWorkspace",
	"InspectWorkspace",
	"StartAgentExecution",
	"MonitorExecution",
	"StopExecution",
	"CollectResults",
	"UploadResults",
	"RunAutomatedChecks",
	"PublishArtifacts",
	"CheckBaseMerge",
	"CleanupWorkspace",
	"SweepExecutionFolders",
	"RunGpuJob",
	"ReconcileMachine",
] as const;
export type MachineActivityName = (typeof MACHINE_ACTIVITY_LIST)[number];

/**
 * Most folders one SweepExecutionFolders order names. Source: the order's input is a Temporal payload (limit 2 MiB per payload) and a
 * uuid is 36 characters, so 200 ids are about 8 KiB; the cap keeps one order's activity (one folder read and removal after the other)
 * inside its start-to-close timeout without a value tuned to one machine. The Control Worker asks in chunks until none is left.
 */
export const SWEEP_FOLDERS_PER_ORDER = 200;

/** The two reasons SweepExecutionFolders keeps a folder because the rule says so (not a fault): the Control Worker does not report them. */
export const KEPT_STILL_RUNNING = "no exit record: the execution may still be running";
export const KEPT_NOT_OLD_ENOUGH = "not old enough";

const ref = z.string().min(1);
const nonNegInt = z.number().int().nonnegative();
// An activity input carries the contract version of the server that sent it. The range is the current version and the one before it
// (contract-range.ts), so an activity that did not change at the current version also takes the previous one.
const currentVersion = z.literal(CONTRACT_VERSION);
const version = z.union([currentVersion, z.literal(CONTRACT_VERSION - 1)]);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, "a sha256 as 64 lower case hex digits");
const positiveInt = z.number().int().positive();
const checkStatus = z.enum(["passed", "failed", "not_run"]);

/**
 * One check the agent claims to have run. A check that did not run (`not_run`) has no log, so its `logRef` is absent, and an empty
 * string there is read as absent (the model is never made to invent a value); for every other status the log reference is required
 * and not empty. The rule is in the schema, and its description is what the agent's instruction says about the field.
 */
const TestResult = z.preprocess(
	(value) => {
		if (typeof value !== "object" || value === null) return value;
		const entry = value as Record<string, unknown>;
		if (entry.status !== "not_run" || entry.logRef !== "") return value;
		const { logRef: _empty, ...rest } = entry;
		return rest;
	},
	z.strictObject({
		checkId: ref.describe("a short name of the check"),
		command: ref.describe("the command you ran, or would have run"),
		exitCode: z.number().int().nullable().describe("the exit code, null when the check did not run"),
		status: checkStatus,
		logRef: z.string().min(1).optional().describe('where the output of the run is kept: a file path or a short note; required and not empty when status is "passed" or "failed"; leave it out when status is "not_run" (there is no log), and write no value in its place'),
	}).refine((entry) => entry.status === "not_run" || entry.logRef !== undefined, { path: ["logRef"], message: 'a check that ran ("passed" or "failed") needs a logRef' }),
);

/**
 * The agent's final report (spec 10.1) as `collectResult` validates it; changed files and commits are recomputed by the worker.
 * The descriptions are part of the contract: the instruction an agent is given for its report is made from this schema
 * (role-answers.ts), so a description here is what the agent reads about the field.
 */
export const AgentReport = z.strictObject({
	actions: z.array(z.string()).describe("what you did, one short sentence each"),
	changedFiles: z.array(z.string()).describe("paths of the files you changed (the worker recomputes this from Git)"),
	commits: z.array(z.strictObject({ hash: ref, subject: z.string() })).describe("the commits you made (the worker recomputes this from Git)"),
	testResults: z.array(TestResult).describe("the checks you ran yourself; an empty list is valid (the worker runs the project's checks itself)"),
	artifacts: z.array(z.strictObject({ kind: ref, path: ref, hash: ref.describe("the content hash of the file") })).describe("files the task named as outputs besides the code changes; usually an empty list"),
	problems: z.array(z.string()).describe("what went wrong or blocked you; an empty list when nothing did"),
	uncheckedScenarios: z.array(z.string()).describe("scenarios of the task that you did not check"),
	requirementDeviations: z.array(z.string()).describe("where the work differs from the requirements, and why"),
	finalStatus: z.enum(["done", "partial", "failed"]).describe('"done": all of the task is done; "partial": a part is; "failed": none is, or you were blocked'),
	/** Only a planner run fills it: the child task proposals CreateChildTasks takes (temporal.md "Planning"). */
	proposals: z.array(z.strictObject({
		id: ref.describe("a short id of this proposal, unique within the plan"),
		title: z.string(),
		requirements: z.string().describe("what the child task must achieve, as the task text the implementer will get"),
		covers: z.array(z.string()).describe("the requirements of the parent task this child task covers"),
		dependsOn: z.array(ref).optional().describe("ids of the proposals of this plan that must be accepted first"),
	})).optional().describe("one entry per child task"),
	/** Only a generate run fills it: the text it generated (empty when the run made files only). */
	generatedText: z.string().optional().describe("the text you generated"),
	/** Only an implementer's rework run fills it: one answer per defect the review found (temporal.md "Review findings", D25). */
	findingAnswers: z.array(z.strictObject({
		key: ref.describe("the key of the finding"),
		answer: z.enum(["accepted", "disputed"]),
		scope: z.enum(["technical", "requirements"]),
		reason: z.string(),
	})).optional().describe("one entry for every finding of the section \"Findings to answer\" of the task data; leave it out when the task data has no such section"),
});

/**
 * What the adapter measured of one run, as CollectResults hands it on (measurement package 11 reads it). `source` is always
 * `estimated`: no provider's output format is verified yet (agent-adapters.md "Usage metrics per adapter"), so the worker
 * labels every figure so whatever the adapter says. A figure the provider did not give is left out, never zero. Only the
 * outcomes of a run the adapter looked at carry it; a run that never started has none.
 */
export const RunUsage = z.strictObject({
	source: z.literal("estimated"),
	provider: ref,
	model: ref.nullable(),
	startedAt: z.string().nullable(),
	endedAt: z.string().nullable(),
	wallSeconds: z.number().nonnegative().nullable(),
	tokensIn: nonNegInt.optional(),
	tokensOut: nonNegInt.optional(),
	costEstimate: z.number().nonnegative().optional(),
	priceTableVersion: ref.optional(),
});
export type RunUsageValue = z.infer<typeof RunUsage>;

/** A finding of a reviewer run: `key` is stable within the review, `kind` decides whether it blocks (D25). */
export const ReviewFinding = z.strictObject({
	key: ref.describe("a short stable id of the finding, the same wording if you find it again"),
	kind: z.enum(["defect", "requirement_change", "suggestion"]).describe('"defect": the work is wrong and must be fixed; "requirement_change": the requirements need changing; "suggestion": an improvement that does not block'),
	text: z.string().describe("what is wrong or could be better, and where"),
});

/**
 * Result of CollectResults and of the adapter's collectResult (contract 2). A report or a schema finding, and the typed outcomes
 * of a run that did not simply finish; every one is data, not an error (temporal.md "Retry classes"):
 * died: the agent process ended without a report; limit: the provider's usage limit, `waitSeconds` until its reset is computed by
 * the machine (null: unknown), so the workflow needs no clock; question: the agent asked the owner (the inquiry is the registry's, G9);
 * unclear: the run ended and the worker cannot tell how; review and settled: the results of a reviewer run and of a settling reviewer run.
 */
export const CollectOutcome = z.discriminatedUnion("status", [
	z.strictObject({ status: z.literal("collected"), report: AgentReport, usage: RunUsage.optional() }),
	z.strictObject({ status: z.literal("schemaFinding"), findings: z.array(z.string()), usage: RunUsage.optional() }),
	z.strictObject({ status: z.literal("died"), reason: z.string(), usage: RunUsage.optional() }),
	z.strictObject({ status: z.literal("limit"), waitSeconds: nonNegInt.nullable(), usage: RunUsage.optional() }),
	z.strictObject({ status: z.literal("question"), question: ref, inquiryId: ref, tokenId: ref, sessionRef: ref, usage: RunUsage.optional() }),
	z.strictObject({ status: z.literal("unclear"), reason: z.string(), usage: RunUsage.optional() }),
	z.strictObject({ status: z.literal("review"), verdict: z.enum(["pass", "fail", "inconclusive"]), findings: z.array(ReviewFinding), usage: RunUsage.optional() }),
	z.strictObject({ status: z.literal("settled"), outcomes: z.array(z.strictObject({ key: ref, outcome: z.enum(["confirmed", "dismissed"]), reason: z.string() })), usage: RunUsage.optional() }),
]);
export type CollectOutcomeValue = z.infer<typeof CollectOutcome>;

type Schema = z.ZodType;

/** Each contract: input and output schema, heartbeat details schema (null: no heartbeat), error kinds the table allows, idempotency key. */
const contract = <I extends Schema, O extends Schema, B extends Schema | null>(c: {
	readonly input: I;
	readonly output: O;
	readonly heartbeat: B;
	readonly errors: readonly ActivityErrorKind[];
	/** Idempotency key of temporal.md's Key column; undefined for a read only activity without a key. */
	readonly key: (input: z.output<I>) => string | undefined;
	/** Whether the output of a call is stored under its key, so a repeat returns it without a step. Null for reads. */
	readonly remember: ((output: z.output<O>) => boolean) | null;
}) => c;

export const MACHINE_CONTRACTS = {
	PrepareWorkspace: contract({
		input: z.strictObject({ contractVersion: version, executionId: ref, repo: ref, baseRef: ref }),
		output: z.strictObject({ worktreePath: ref, baseCommit: ref }),
		heartbeat: null,
		errors: ["HeartbeatTimeout", "ValidationError"],
		key: (i) => i.executionId,
		remember: () => true,
	}),
	InspectWorkspace: contract({
		input: z.strictObject({ contractVersion: version, worktreePath: ref }),
		output: z.strictObject({ clean: z.boolean(), head: ref }),
		heartbeat: null,
		errors: ["HeartbeatTimeout"],
		key: () => undefined,
		remember: null,
	}),
	StartAgentExecution: contract({
		// `budget` is what the run may still spend, as in MonitorExecution; the workflow passes it only when a limit applies. An adapter that pays per
		// call (a model API) refuses the start with `BudgetExceeded` when its worst case does not fit; the others ignore it.
		input: z.strictObject({ contractVersion: version, executionId: ref, worktreePath: ref, role: z.enum(MACHINE_RUN_ROLES), agentId: ref, budget: z.strictObject({ tokens: nonNegInt.nullable(), cost: z.number().nonnegative().nullable() }).optional() }),
		output: z.strictObject({ launchId: ref }),
		heartbeat: null,
		errors: ["HeartbeatTimeout", "ValidationError", "PermissionDenied", "BudgetExceeded", "BadInput"],
		key: (i) => i.executionId,
		remember: () => true,
	}),
	MonitorExecution: contract({
		// `budget` is what the run may still spend (temporal.md "Run budgets"); the workflow passes it only when a limit applies, so a machine
		// of the previous release keeps working until the owner sets a budget. The activity answers `over_budget`, with the usage it decided
		// on, at the first status read whose reported figures reach it; the workflow stops the run by the ordinary stop path.
		input: z.strictObject({ contractVersion: version, executionId: ref, logOffset: nonNegInt, budget: z.strictObject({ tokens: nonNegInt.nullable(), cost: z.number().nonnegative().nullable() }).optional() }),
		output: z.union([
			z.strictObject({ state: z.enum(["starting", "running", "exited", "lost"]), logOffset: nonNegInt }),
			z.strictObject({ state: z.literal("over_budget"), logOffset: nonNegInt, usage: RunUsage }),
		]),
		heartbeat: z.strictObject({ executionId: ref, logOffset: nonNegInt }),
		errors: ["HeartbeatTimeout"],
		key: (i) => i.executionId,
		remember: null,
	}),
	StopExecution: contract({
		input: z.strictObject({ contractVersion: version, executionId: ref }),
		output: z.strictObject({ confirmed: z.boolean() }),
		heartbeat: null,
		errors: ["HeartbeatTimeout"],
		key: (i) => i.executionId,
		// Only a confirmed end is final; "not confirmed" is asked again (agent-adapters.md, cancel).
		remember: (o) => o.confirmed,
	}),
	CollectResults: contract({
		input: z.strictObject({ contractVersion: version, executionId: ref }),
		output: CollectOutcome,
		heartbeat: null,
		errors: ["HeartbeatTimeout"],
		key: (i) => i.executionId,
		remember: null,
	}),
	UploadResults: contract({
		input: z.strictObject({ contractVersion: version, executionId: ref, fileHash: ref }),
		output: z.strictObject({ uploadedHash: ref }),
		heartbeat: null,
		errors: ["ApiUnavailable", "NetworkError", "ValidationError"],
		key: (i) => `${i.executionId}:${i.fileHash}`,
		remember: () => true,
	}),
	RunAutomatedChecks: contract({
		input: z.strictObject({ contractVersion: version, executionId: ref, checkId: ref }),
		output: z.strictObject({ checkId: ref, status: checkStatus, exitCode: z.number().int().nullable(), logRef: ref }),
		heartbeat: z.strictObject({ executionId: ref, checkId: ref }),
		errors: ["HeartbeatTimeout"],
		key: (i) => `${i.executionId}:${i.checkId}`,
		remember: () => true,
	}),
	PublishArtifacts: contract({
		input: z.strictObject({ contractVersion: version, branch: ref, target: ref }),
		output: z.strictObject({ url: ref, created: z.boolean() }),
		heartbeat: null,
		// `HeartbeatTimeout` (workerLost) carries every transient cause: a refusal of the Git gate ("Git waits"), a Git failure that is not
		// the caller's, an unclear adapter or an unreachable server. Without a retried kind in this list the wrapper had nothing to say it
		// with and fell back to `PublishFailed`, which the lifecycle never retries. A repeat is safe: the remote branch and the pull request
		// are looked up by key before anything is written (temporal.md "Duplicated events" (4)).
		errors: ["HeartbeatTimeout", "PublishFailed", "ValidationError"],
		// The worker adds the head commit of the branch to this key (worker/activities/workspace.ts, `stamp`): an answer is for one head, so a
		// re-publish after new commits is a new key and pushes them.
		key: (i) => `${i.branch}@${i.target}`,
		remember: () => true,
	}),
	// A read of the world, asked again at every moment it matters: the target moves, so an answer is true only for the tip it names and is
	// never stored under a key. `conflict` is an answer, not an error (the workflow sends the task to rework); a remote that cannot be read is
	// a retried failure (`HeartbeatTimeout`, the class of every transient Git cause), never a `clean` or a `conflict`.
	CheckBaseMerge: contract({
		input: z.strictObject({ contractVersion: version, branch: ref, target: ref }),
		output: z.discriminatedUnion("status", [
			z.strictObject({ status: z.literal("clean"), tip: ref }),
			z.strictObject({ status: z.literal("conflict"), tip: ref, paths: z.array(ref).min(1) }),
		]),
		heartbeat: null,
		errors: ["HeartbeatTimeout", "ValidationError"],
		key: () => undefined,
		remember: null,
	}),
	CleanupWorkspace: contract({
		input: z.strictObject({ contractVersion: version, worktreePath: ref }),
		output: z.strictObject({ status: z.enum(["removed", "kept"]), reason: z.literal("unpublishedChanges").optional() }),
		heartbeat: null,
		errors: ["HeartbeatTimeout"],
		key: (i) => i.worktreePath,
		// Only a final answer: `kept` is true for now (unpublished work) and is asked again by the next order, after the publish.
		remember: (o) => o.status === "removed",
	}),
	// The retention order of one machine (database.md "Retention"): the server names the executions whose runs are ended in a task in a
	// final state; the machine removes a folder only when its own exit record is older than `endedBefore`. Not remembered: a repeat
	// reads the folders again, and an answered folder is already gone.
	SweepExecutionFolders: contract({
		input: z.strictObject({ contractVersion: version, executionIds: z.array(ref).min(1).max(SWEEP_FOLDERS_PER_ORDER), endedBefore: z.iso.datetime() }),
		output: z.strictObject({ folders: z.array(z.strictObject({ executionId: ref, status: z.enum(["removed", "absent", "kept"]), reason: z.string().optional() })) }),
		heartbeat: null,
		errors: ["HeartbeatTimeout"],
		key: () => undefined,
		remember: null,
	}),
	RunGpuJob: contract({
		// Version 5 (contract-version.ts). The task names a preset of the machine by id and its parameters, never a graph: `params` holds
		// scalars only, and the machine checks each name and value against the whitelist of that preset (worker/gpu.ts). `died` is the
		// generator or its process gone with no answer (the workflow may repeat the job), `failed` an answer that the job did not succeed.
		input: z.strictObject({
			contractVersion: currentVersion,
			jobKey: ref,
			executionId: ref,
			presetId: ref,
			params: z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean()])),
			count: positiveInt,
			maxSeconds: positiveInt,
		}),
		// `reason` is why a `failed` or `died` job did not succeed, in the machine's words (the owner reads it); a `succeeded` job has none.
		// A job that ran out of GPU memory is not an answer but the retried error `ResourceExhausted` (the output is stored under the job
		// key, so a stored answer would never be tried again).
		output: z.strictObject({
			status: z.enum(["succeeded", "failed", "died"]),
			outputs: z.array(z.strictObject({ name: ref, sha256, size: nonNegInt, mime: ref, width: positiveInt, height: positiveInt, seed: z.number().int() })),
			usage: z.strictObject({ gpuSeconds: z.number().nonnegative(), waitSeconds: z.number().nonnegative() }),
			reason: z.string().min(1).max(2000).optional(),
		}),
		// `promptId` is the generator's own id of the job being watched, so a retry attaches by it (agent-adapters.md, GPU queue).
		heartbeat: z.strictObject({ executionId: ref, logOffset: nonNegInt, promptId: ref.optional() }),
		errors: ["HeartbeatTimeout", "ValidationError", "ResourceExhausted"],
		key: (i) => i.jobKey,
		remember: () => true,
	}),
	ReconcileMachine: contract({
		input: z.strictObject({ contractVersion: version }),
		output: z.strictObject({ registered: z.boolean() }),
		heartbeat: null,
		errors: ["ApiUnavailable", "NetworkError"],
		key: () => undefined,
		remember: null,
	}),
} satisfies Record<MachineActivityName, unknown>;

type OutputOf<S> = S extends Schema ? z.output<S> : never;
export type ActivityInput<K extends MachineActivityName> = OutputOf<(typeof MACHINE_CONTRACTS)[K]["input"]>;
export type ActivityOutput<K extends MachineActivityName> = OutputOf<(typeof MACHINE_CONTRACTS)[K]["output"]>;
export type ActivityHeartbeat<K extends MachineActivityName> = OutputOf<(typeof MACHINE_CONTRACTS)[K]["heartbeat"]>;

/** One valid input per machine activity; the contract test runs every fake with it. Typed, so a schema change breaks here. */
export const SAMPLE_INPUTS: { readonly [K in MachineActivityName]: ActivityInput<K> } = {
	PrepareWorkspace: { contractVersion: CONTRACT_VERSION, executionId: "exec-1", repo: "repo", baseRef: "main" },
	InspectWorkspace: { contractVersion: CONTRACT_VERSION, worktreePath: "/work/exec-1" },
	StartAgentExecution: { contractVersion: CONTRACT_VERSION, executionId: "exec-1", worktreePath: "/work/exec-1", role: "implement", agentId: "agent-1" },
	MonitorExecution: { contractVersion: CONTRACT_VERSION, executionId: "exec-1", logOffset: 0 },
	StopExecution: { contractVersion: CONTRACT_VERSION, executionId: "exec-1" },
	CollectResults: { contractVersion: CONTRACT_VERSION, executionId: "exec-1" },
	UploadResults: { contractVersion: CONTRACT_VERSION, executionId: "exec-1", fileHash: "sha256-a" },
	RunAutomatedChecks: { contractVersion: CONTRACT_VERSION, executionId: "exec-1", checkId: "unit" },
	PublishArtifacts: { contractVersion: CONTRACT_VERSION, branch: "task/1", target: "origin" },
	CheckBaseMerge: { contractVersion: CONTRACT_VERSION, branch: "task/1", target: "main" },
	CleanupWorkspace: { contractVersion: CONTRACT_VERSION, worktreePath: "/work/exec-1" },
	SweepExecutionFolders: { contractVersion: CONTRACT_VERSION, executionIds: ["exec-1"], endedBefore: "2026-01-01T00:00:00.000Z" },
	RunGpuJob: { contractVersion: CONTRACT_VERSION, jobKey: "gpu-1", executionId: "exec-1", presetId: "preset-1", params: { prompt: "a lamp", steps: 20 }, count: 1, maxSeconds: 600 },
	ReconcileMachine: { contractVersion: CONTRACT_VERSION },
};

/** The usage of a sample run (small test values, no real measurement): the figures a fake's CollectResults carries. */
export const SAMPLE_USAGE: RunUsageValue = { source: "estimated", provider: "test", model: "test-model", startedAt: null, endedAt: null, wallSeconds: 60, tokensIn: 1000, tokensOut: 200 };

/** A valid output per machine activity: what a fake returns when a test scripts no behavior. */
export const SAMPLE_OUTPUTS: { readonly [K in MachineActivityName]: ActivityOutput<K> } = {
	PrepareWorkspace: { worktreePath: "/work/exec-1", baseCommit: "abc123" },
	InspectWorkspace: { clean: true, head: "abc123" },
	StartAgentExecution: { launchId: "launch-1" },
	MonitorExecution: { state: "running", logOffset: 0 },
	StopExecution: { confirmed: true },
	CollectResults: { status: "collected", report: { actions: [], changedFiles: [], commits: [], testResults: [], artifacts: [], problems: [], uncheckedScenarios: [], requirementDeviations: [], finalStatus: "done" }, usage: SAMPLE_USAGE },
	UploadResults: { uploadedHash: "sha256-a" },
	RunAutomatedChecks: { checkId: "unit", status: "passed", exitCode: 0, logRef: "log-1" },
	PublishArtifacts: { url: "https://example.invalid/pr/1", created: true },
	CheckBaseMerge: { status: "clean", tip: "def456" },
	CleanupWorkspace: { status: "removed" },
	SweepExecutionFolders: { folders: [{ executionId: "exec-1", status: "removed" }] },
	RunGpuJob: { status: "succeeded", outputs: [{ name: "out-1.png", sha256: "a".repeat(64), size: 1024, mime: "image/png", width: 512, height: 512, seed: 1 }], usage: { gpuSeconds: 10, waitSeconds: 0 } },
	ReconcileMachine: { registered: true },
};

export const MACHINE_ACTIVITY_NAMES = Object.keys(MACHINE_CONTRACTS) as MachineActivityName[];

/** The contract fields without their per-activity types, for code that handles every machine activity the same way. */
export interface LooseContract {
	readonly input: z.ZodType;
	readonly output: z.ZodType;
	readonly heartbeat: z.ZodType | null;
	readonly errors: readonly ActivityErrorKind[];
	readonly key: (input: unknown) => string | undefined;
	readonly remember: ((output: unknown) => boolean) | null;
}

export const contractOf = (name: MachineActivityName): LooseContract => MACHINE_CONTRACTS[name] as unknown as LooseContract;
