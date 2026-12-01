import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { randomUUID } from "node:crypto";
import { AdapterError, type AgentAdapter } from "../../adapters/api.ts";
import type { Repo } from "../../db/repo/index.ts";
import { RightAnswerRefusedError } from "../../db/repo/rights.ts";
import type { SettingsReader } from "../../db/repo/settings.ts";
import { taskRuns } from "../../db/schema/runs.ts";
import { regulationClauseIds } from "../../registry/regulation.ts";
import { buildEngineerPrompt, isDangerousOperation, parseEngineerAnswer, regulationHasClauses, type EngineerAnswer } from "../../rights/chief-engineer.ts";
import { answerState, recordEngineerAnswer, repeatRefusal } from "../../rights/requests.ts";
import { RecordRun } from "./record-run.ts";
import { CHIEF_ENGINEER_AGENT_KEY, engineerAvailable, rowId } from "./run-outcomes.ts";

// Phase 2 reads of the engineer's settings stay as they were; callers supply the keys they need.
export const readChiefEngineerSettings = (settings: SettingsReader, keys: readonly string[]) => settings.snapshot(keys);

// AskChiefEngineer (D28: a local activity of the Control Worker; governance.md "The chief engineer"; modules.md Phase 4).
//
// A local activity is short (temporal.md: `act.<Name>.S` stays below the workflow task timeout), but an engineer run is not. So
// the activity never waits for the model: each call does one bounded step and is repeated by its caller (a workflow timer, the
// permission hook's poll) with the same request id until it answers `answered`. Every step is idempotent by the request:
//  - the answer is one immutable `right_answers` row, so a second call returns the stored row and asks nothing;
//  - the run of the engineer has an execution id derived from the request and the attempt, so a repeat never starts a second run;
//  - an engineer that cannot answer (unassigned, over its limit, suspended, run lost, unusable output) leaves the request open and
//    tells nobody (G13, G14): the result is `waiting`, no row is written, and a later call tries again.
//
// What the engineer may not decide is code, before and after the model (rights/chief-engineer.ts): the owner's list is a `code`
// `call_owner` that never reaches the model, and `recordEngineerAnswer` replaces any answer of the model for such a request. The
// `call_owner` itself is a recorded step; the call to the owner goes through the gate as a separate step of the caller
// (`ownerCall` in the result).

export interface AskChiefEngineerInput {
	readonly requestId: string;
}

export type WaitReason = "engineer_unavailable" | "engineer_not_configured" | "run_lost" | "engineer_limit" | "run_failed" | "unusable_answer" | "adapter_error";

export type AskChiefEngineerResult =
	| {
		readonly outcome: "answered";
		readonly state: "call_owner" | "granted" | "refused";
		readonly step: number;
		readonly stepKind: string;
		readonly answerId: string;
		readonly clauseId: string | null;
		readonly reason: string | null;
		/** True when the request is on the owner's list: the caller makes the call to the owner (through the gate, G9) as its own step. */
		readonly ownerCall: boolean;
		/** False when this call found the answer already written (a repeat). */
		readonly written: boolean;
	}
	| { readonly outcome: "pending"; readonly executionId: string }
	| { readonly outcome: "waiting"; readonly reason: WaitReason };

/** What the activity needs from the worker side: the one adapter the engineer runs on, and where a run with no worktree works. */
export interface AskChiefEngineerWiring {
	/** Any model call goes through the AgentAdapter interface (adapters/api.ts); tests pass a fake that implements it. */
	readonly adapter: AgentAdapter;
	/** The model of the engineer's agent. */
	readonly model: string;
	/** `run.maxSeconds` of the settings snapshot: the runner stops the run when it passes (the time limit of the engineer too). */
	readonly maxSeconds: number;
	/** The engineer has no tools and no worktree; the adapter still needs a folder, so the caller gives an empty one per execution. */
	readonly scratchDir: (executionId: string) => string;
}

type Row = typeof taskRuns.$inferSelect;
const LIVE = new Set(["created", "starting", "running", "finished"]);
const clip = (text: string | null | undefined, size: number): string => (text ?? "").slice(0, size);
const executionIdOf = (requestId: string, attempt: number): string => rowId(`ask-chief-engineer|${requestId}|${attempt}`);

const stored = (answers: readonly { id: string; step: number | null; stepKind: string | null; answer: string | null; clauseId: string | null; reason: string | null }[], written: boolean): AskChiefEngineerResult => {
	const last = answers.at(-1)!;
	const state = answerState(answers);
	return { outcome: "answered", state: state === "open" ? "refused" : state, step: last.step ?? answers.length, stepKind: last.stepKind ?? "", answerId: last.id, clauseId: last.clauseId, reason: last.reason, ownerCall: state === "call_owner", written };
};

export const AskChiefEngineer = async (repo: Repo, db: PostgresJsDatabase<any>, wiring: AskChiefEngineerWiring | undefined, input: AskChiefEngineerInput, now: Date): Promise<AskChiefEngineerResult> => {
	const request = await repo.rightRequests.get(input.requestId);
	if (!request) throw new RangeError(`no right request ${input.requestId}`);
	const existing = await repo.rightAnswers.listForRequest(request.id);
	// Answered once: a repeat, also after the owner's step, returns the row and does nothing else.
	if (existing.length) return stored(existing, false);

	// A step of the code: the request is closed or handed to the owner without the model.
	const codeStep = async (answer: "refuse" | "call_owner", reason: string): Promise<AskChiefEngineerResult> => {
		try {
			const row = await repo.rightAnswers.create({ id: randomUUID(), requestId: request.id, step: 1, stepKind: "code", answer, reason, answeredBy: { type: "code" } });
			return stored([row], true);
		} catch (error) {
			if (!(error instanceof RightAnswerRefusedError)) throw error;
			return stored(await repo.rightAnswers.listForRequest(request.id), false);
		}
	};

	// 1. The owner's list (security.md "Dangerous operations", G15, D34): never the engineer's, never the model's.
	if (isDangerousOperation({ action: request.action ?? "", target: request.target ?? "" })) return codeStep("call_owner", "owner list");
	// 2. A repeat of a refused request in the same task gets the same refusal.
	const refusal = await repeatRefusal(repo, request.taskId, request.requestHash ?? "");
	if (refusal !== undefined) return codeStep("refuse", refusal ?? "repeat of a refused request");
	// 3. An empty regulation grants nothing (G6): the engineer could only refuse or call the owner, and the owner's list was answered above.
	if (!await regulationHasClauses(repo)) return codeStep("refuse", "regulation has no clause");

	// 4. The engineer: unassigned, over its limit, suspended or not routable means the request waits and nobody is told.
	if (!wiring) return { outcome: "waiting", reason: "engineer_not_configured" };
	if (!await engineerAvailable(repo)) return { outcome: "waiting", reason: "engineer_unavailable" };
	if (!request.handlingTaskId) throw new Error("a right request names its handling task");
	const agentId = (await repo.settings.snapshot([CHIEF_ENGINEER_AGENT_KEY]))[CHIEF_ENGINEER_AGENT_KEY] as string;

	// 5. The engineer's run: the last attempt is continued while it lives; after a dead one the next call makes a new attempt.
	let attempt = 1;
	let last: Row | undefined;
	for (;;) {
		const row = (await db.select().from(taskRuns).where(eq(taskRuns.executionId, executionIdOf(request.id, attempt))).limit(1))[0];
		if (!row) break;
		last = row;
		attempt += 1;
	}
	const executionId = last && LIVE.has(last.status ?? "") ? last.executionId! : executionIdOf(request.id, attempt);
	let run = last && last.executionId === executionId ? last : undefined;
	if (!run) {
		// The database refuses an engineer run on a task that no request names (migration 0007); the request row exists already.
		await db.insert(taskRuns).values({ id: randomUUID(), taskId: request.handlingTaskId, executionId, role: "chief_engineer", participant: "chief_engineer", agentId, status: "starting" }).onConflictDoNothing({ target: taskRuns.executionId });
		run = (await db.select().from(taskRuns).where(eq(taskRuns.executionId, executionId)).limit(1))[0]!;
	}
	const runRow = run;
	const record = (status: "running" | "finished" | "failed" | "died" | "unclear", extra: { errorCode?: string; limitWaitSeconds?: number } = {}) =>
		RecordRun(db, { taskId: runRow.taskId, executionId, role: "chief_engineer", participant: "chief_engineer", agentId, attemptNumber: null, status, ...extra }, now);

	const adapter = wiring.adapter;
	try {
		await adapter.start({ executionId, role: "plan", agentId, worktreePath: wiring.scratchDir(executionId), prompt: await promptFor(repo, request), model: wiring.model, rights: [], maxSeconds: wiring.maxSeconds });
		const status = await adapter.getStatus(executionId);
		if (status.state === "starting" || status.state === "running") {
			await record("running");
			return { outcome: "pending", executionId };
		}
		if (status.state === "lost") {
			await record("died", { errorCode: "run_lost" });
			return { outcome: "waiting", reason: "run_lost" };
		}
		const outcome = (await adapter.collectResult(executionId)).outcome;
		// The run has ended: the provider's leftovers go (never a worktree); a repeat is harmless.
		await adapter.cleanup(executionId).catch(() => undefined);
		if (outcome.status === "limit") {
			await record("failed", { errorCode: "limit", ...(outcome.waitSeconds === null ? {} : { limitWaitSeconds: outcome.waitSeconds }) });
			return { outcome: "waiting", reason: "engineer_limit" };
		}
		if (outcome.status !== "collected") {
			await record(outcome.status === "unclear" ? "unclear" : "died", { errorCode: outcome.status });
			return { outcome: "waiting", reason: "run_failed" };
		}
		// The engineer's answer is the one action line of its report: a JSON object (rights/chief-engineer.ts); nothing else counts.
		const answer = outcome.report.actions.length === 1 ? parseEngineerAnswer(outcome.report.actions[0]!) : undefined;
		if (!answer) {
			await record("failed", { errorCode: "unusable_answer" });
			return { outcome: "waiting", reason: "unusable_answer" };
		}
		const written = await write(repo, request.id, runRow.id, answer);
		await record("finished");
		return written;
	} catch (error) {
		if (!(error instanceof AdapterError)) throw error;
		await record("failed", { errorCode: error.code });
		return { outcome: "waiting", reason: "adapter_error" };
	}
};

// The one write: recordEngineerAnswer decides what is stored (dangerous operations, the grant check, the secret scan); a lost race
// with a concurrent call returns the row the other call wrote, and an engineer suspended meanwhile leaves the request waiting.
const write = async (repo: Repo, requestId: string, runId: string, answer: EngineerAnswer): Promise<AskChiefEngineerResult> => {
	try {
		const row = await repo.transaction((tx) => recordEngineerAnswer(tx, {
			requestId, engineerRunId: runId, answer: answer.answer, reason: answer.reason,
			...(answer.answer === "grant" ? { clauseId: answer.clauseId, ...(answer.right ? { right: answer.right } : {}) } : {}),
		}));
		return stored([row], true);
	} catch (error) {
		const answers = await repo.rightAnswers.listForRequest(requestId);
		if (answers.length) return stored(answers, false);
		if (error instanceof Error && error.message === "invalid chief engineer") return { outcome: "waiting", reason: "engineer_unavailable" };
		throw error;
	}
};

// The model sees the request, the task, the role and the active regulation, nothing else; all of it is quoted data.
const promptFor = async (repo: Repo, request: NonNullable<Awaited<ReturnType<Repo["rightRequests"]["get"]>>>): Promise<string> => {
	const task = request.handlingTaskId ? await repo.tasks.get(request.handlingTaskId) : undefined;
	const assignment = request.taskId && request.participant ? (await repo.roleAssignments.listForTask(request.taskId)).find((row) => row.participant === request.participant) : undefined;
	const role = assignment?.roleId ? await repo.roles.get(assignment.roleId) : undefined;
	const regulation = await repo.registry.regulations.active();
	const clauses: { id: string; action: string | null; target: string | null; text: string }[] = [];
	for (const id of regulation ? regulationClauseIds(regulation.clauses) : []) {
		const row = await repo.registry.records.get(id);
		if (row && row.status === "active") clauses.push({ id, action: row.action, target: row.target, text: clip(row.decision ?? row.problem, 1500) });
	}
	return buildEngineerPrompt({
		request: { action: request.action ?? "", target: request.target ?? "", conditions: request.conditions, reason: clip(request.reason, 4000), tried: clip(request.tried, 4000) },
		task: { title: task?.title ?? null }, role: role ? { name: role.name, rights: role.rights } : null, clauses,
	});
};
