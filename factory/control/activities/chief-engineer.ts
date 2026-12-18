import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { randomUUID } from "node:crypto";
import type { Repo } from "../../db/repo/index.ts";
import { RightAnswerRefusedError } from "../../db/repo/rights.ts";
import type { SettingsReader } from "../../db/repo/settings.ts";
import { finalTaskStates } from "../../contracts/states.ts";
import { regulationClauseIds } from "../../registry/regulation.ts";
import { buildEngineerPrompt, engineerAnswerOf, regulationHasClauses, type EngineerAnswer } from "../../rights/chief-engineer.ts";
import { onOwnerList } from "../../rights/call-reading.ts";
import { redactText } from "../../rights/redact.ts";
import { answerState, recordEngineerAnswer, repeatRefusal } from "../../rights/requests.ts";
import { endEngineerRun, runEngineer, type AskChiefEngineerWiring, type WaitReason } from "./engineer-run.ts";

export type { AskChiefEngineerWiring, WaitReason } from "./engineer-run.ts";

// Phase 2 reads of the engineer's settings stay as they were; callers supply the keys they need.
export const readChiefEngineerSettings = (settings: SettingsReader, keys: readonly string[]) => settings.snapshot(keys);

// AskChiefEngineer (catalog place `loop`: a step the Control Worker's callers run as a plain function, no Temporal activity;
// governance.md "The chief engineer"; modules.md Phase 4).
//
// A step is short (its S is 3 x the slowest call under the machine's load, temporal.md "Activities"), but an engineer run is not. So
// the step never waits for the model: each call does one bounded step and is repeated by its caller (a loop of the Control Worker,
// the permission hook's poll; never a workflow) with the same request id until it answers `answered`. Every step is idempotent by the request:
//  - the answer is one immutable `right_answers` row, so a second call returns the stored row and asks nothing;
//  - the run of the engineer has an execution id derived from the request and the attempt, so a repeat never starts a second run
//    (the shared step is engineer-run.ts);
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

const clip = (text: string | null | undefined, size: number): string => (text ?? "").slice(0, size);

/** The key of the engineer's run for a right request: one run per request, the same across calls (engineer-run.ts). */
const askChiefEngineerRunKey = (requestId: string): string => `ask-chief-engineer|${requestId}`;

/** Ends the engineer's run of the request as failed (engineer-run.ts `endEngineerRun`): what the caller's deadline does once calls of the step have timed out for the whole of C. The request stays open; the next call makes a new attempt. */
export const abandonAskChiefEngineerRun = async (db: PostgresJsDatabase<any>, wiring: AskChiefEngineerWiring | undefined, input: AskChiefEngineerInput, now: Date): Promise<void> => {
	await endEngineerRun(db, wiring, askChiefEngineerRunKey(input.requestId), "step_timeout", now);
};

const FINAL_TASK_STATES: ReadonlySet<string> = new Set(finalTaskStates);

/**
 * Why no answer of the engineer could be used any more, or null: the task of the request has ended (a grant for it is refused by the database,
 * "grant task has ended"), or the agent that asked is suspended ("requesting agent suspended"). The same two facts the guard of a grant reads,
 * read here before the model is asked.
 */
const unusableReason = async (repo: Repo, request: { taskId: string | null; runId: string | null }): Promise<string | null> => {
	const task = request.taskId ? await repo.tasks.get(request.taskId, { includeDeleted: true }) : undefined;
	if (task && FINAL_TASK_STATES.has(task.status ?? "")) return "task ended";
	const requester = request.runId ? await repo.taskReads.getRun(request.runId) : undefined;
	if (requester?.agentId && await repo.rightsSuspensions.openForAgent(requester.agentId)) return "requesting agent suspended";
	return null;
};

const stored = (answers: readonly { id: string; step: number | null; stepKind: string | null; answer: string | null; clauseId: string | null; reason: string | null }[], written: boolean): AskChiefEngineerResult => {
	const last = answers.at(-1)!;
	const state = answerState(answers);
	return { outcome: "answered", state: state === "open" ? "refused" : state, step: last.step ?? answers.length, stepKind: last.stepKind ?? "", answerId: last.id, clauseId: last.clauseId, reason: last.reason, ownerCall: state === "call_owner", written };
};

export const AskChiefEngineer = async (repo: Repo, db: PostgresJsDatabase<any>, wiring: AskChiefEngineerWiring | undefined, input: AskChiefEngineerInput, now: Date, signal?: AbortSignal): Promise<AskChiefEngineerResult> => {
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

	// 0. A request nobody can use the answer of is closed by code before anything else, the model never asked: its task has ended, or the agent that
	// asked is suspended. The database refuses a grant for either (migration 0019 guard), so asking the engineer would only pay for a run whose
	// grant it then refuses.
	const unusable = await unusableReason(repo, request);
	if (unusable !== null) return codeStep("refuse", unusable);
	// 1. The owner's list (security.md "Dangerous operations", G15, D34): never the engineer's, never the model's.
	// Read on the raw call when the request was made (rights/call-reading.ts) and on the stored row: either one makes it the owner's.
	if (onOwnerList(request)) return codeStep("call_owner", "owner list");
	// 2. A repeat of a refused request in the same task gets the same refusal.
	const refusal = await repeatRefusal(repo, request.taskId, request.requestHash ?? "");
	if (refusal !== undefined) return codeStep("refuse", refusal ?? "repeat of a refused request");
	// 3. An empty regulation grants nothing (G6): the engineer could only refuse or call the owner, and the owner's list was answered above.
	if (!await regulationHasClauses(repo)) return codeStep("refuse", "regulation has no clause");

	// 4. The engineer's run (engineer-run.ts): unassigned, over its limit, suspended or not routable means the request waits.
	const run = await runEngineer(repo, db, wiring, {
		role: "decide_right", key: askChiefEngineerRunKey(request.id), taskId: request.handlingTaskId, missingTask: "a right request names its handling task",
		prompt: () => promptFor(repo, request), ...(signal === undefined ? {} : { signal }),
	}, now);
	if (run.kind === "waiting") return { outcome: "waiting", reason: run.reason };
	if (run.kind === "pending") return { outcome: "pending", executionId: run.executionId };

	// The engineer's answer is its decision object (role `decide_right`, rights/chief-engineer.ts); nothing else counts.
	const answer = engineerAnswerOf(run.decision);
	if (!answer) {
		await run.finish("failed", "unusable_answer");
		return { outcome: "waiting", reason: "unusable_answer" };
	}
	const written = await write(repo, request.id, run.runId, answer);
	await run.finish("finished");
	return written;
};

// The one write: recordEngineerAnswer decides what is stored (dangerous operations, the grant check, the secret scan); a lost race
// with a concurrent call returns the row the other call wrote, and an engineer suspended meanwhile leaves the request waiting.
const write = async (repo: Repo, requestId: string, runId: string, answer: EngineerAnswer): Promise<AskChiefEngineerResult> => {
	try {
		const row = await repo.transaction((tx) => recordEngineerAnswer(tx, {
			requestId, engineerRunId: runId, answer: answer.answer, reason: answer.reason,
			...(answer.answer === "grant" ? { clauseId: answer.clauseId, ...(answer.right ? { right: answer.right } : {}), ...(answer.scope ? { scope: answer.scope } : {}) } : {}),
		}));
		return stored([row], true);
	} catch (error) {
		const answers = await repo.rightAnswers.listForRequest(requestId);
		if (answers.length) return stored(answers, false);
		if (error instanceof Error && error.message === "invalid chief engineer") return { outcome: "waiting", reason: "engineer_unavailable" };
		// A guard of the database refused the answer (the task ended or the requester was suspended after the engineer was asked, ...): asking again
		// would meet the same refusal, so the request ends here as a refusal of the code, with the database's reason. The engineer being suspended
		// meanwhile is the one refusal that passes by itself, like the check above.
		if (error instanceof RightAnswerRefusedError) {
			if (/independent chief engineer run/.test(error.reason)) return { outcome: "waiting", reason: "engineer_unavailable" };
			try {
				return stored([await repo.rightAnswers.create({ id: randomUUID(), requestId, step: 1, stepKind: "code", answer: "refuse", reason: `answer refused by the database: ${error.reason}`.slice(0, 500), answeredBy: { type: "code" } })], true);
			} catch (refused) {
				if (!(refused instanceof RightAnswerRefusedError)) throw refused;
				const raced = await repo.rightAnswers.listForRequest(requestId);
				if (raced.length) return stored(raced, false);
				throw refused;
			}
		}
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
		request: { action: request.action ?? "", target: request.target ?? "", conditions: request.conditions, reason: clip(redactText(request.reason ?? ""), 4000), tried: clip(redactText(request.tried ?? ""), 4000) },
		task: { title: task?.title ?? null }, role: role ? { name: role.name, rights: role.rights } : null, clauses,
	});
};
