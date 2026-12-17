import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { randomUUID } from "node:crypto";
import { DecisionProblem, recordDecision } from "../../api/decisions.ts";
import type { BlockKind } from "../../contracts/states.ts";
import { BlockAnswerRefusedError } from "../../db/repo/block-answers.ts";
import { joinTransaction, type Repo } from "../../db/repo/index.ts";
import { findSecret } from "../../lib/secret-scan.ts";
import { regulationClauseIds } from "../../registry/regulation.ts";
import { buildBlockPrompt } from "../../rights/block-answers.ts";
import { blockHandler, checkBlockSaid, blockSaidOf, engineerChoices, type BlockSaid, type BlockVerdict } from "../../rights/blocks.ts";
import { endEngineerRun, runEngineer, type AskChiefEngineerWiring, type WaitReason } from "./engineer-run.ts";

// AnswerBlock (catalog place `loop`: a step of the Control Worker's block loop, no Temporal activity; governance.md "Blocks and questions"): the chief engineer answers a BLOCKED
// task, an agent's question included, at once. The owner's decision: the task does not wait for the owner, the owner sees every
// decision and can override it, a dangerous operation is the owner's alone.
//
// Like AskChiefEngineer, each call does one bounded step and is repeated by its caller (a Control Worker loop over the BLOCKED tasks
// whose handler is the chief engineer) until the block is answered. Every step is idempotent by the block:
//  - routing is code (rights/blocks.ts): only a block whose handler is the chief engineer is answered here; a dangerous operation
//    entered as `owner` and never reaches the engineer;
//  - the run of the engineer has an execution id derived from the task and the ledger step, so a repeat never starts a second run;
//  - the answer is one transaction: the immutable `block_answers` row (with its basis), the `resolve_block` decision of the engineer's
//    run that the workflow applies like the owner's, and one `engineer_decision` notice. A repeat while the decision is on its way
//    finds it and asks nothing;
//  - an engineer that cannot answer leaves the block open and tells nobody (G13): the result is `waiting`.
// What the engineer may not decide is code, before and after the model: an answer that does a dangerous operation or raises a budget
// is replaced by a `code` call to the owner, whatever the model said (checkBlockSaid).

export interface AnswerBlockInput {
	readonly taskId: string;
}

export type AnswerBlockResult =
	| {
		readonly outcome: "answered";
		readonly answerId: string;
		readonly step: number;
		readonly stepKind: "chief_engineer" | "code";
		readonly choice: string | null;
		/** True when the block went to the owner (the engineer called it, or the code replaced the answer): the owner decides now. */
		readonly ownerCalled: boolean;
		readonly decisionId: string;
	}
	| { readonly outcome: "none"; readonly reason: "not_blocked" | "owner_handled" | "owner_kind" | "in_flight" | "block_changed" }
	| { readonly outcome: "pending"; readonly executionId: string }
	| { readonly outcome: "waiting"; readonly reason: WaitReason };

const clip = (text: string | null | undefined, size: number): string => (text ?? "").slice(0, size);
const withheld = "reason withheld: a secret was detected";
const cleanReason = (text: string): string => findSecret(text) === null ? text : withheld;
const keyOf = (answerId: string): string => `block-answer-${answerId}`;

type Task = NonNullable<Awaited<ReturnType<Repo["tasks"]["get"]>>>;

/** The key of the engineer's run for the `step`-th answer of a block: the run of one step is the same across calls (engineer-run.ts). */
const answerBlockRunKey = (taskId: string, step: number): string => `answer-block|${taskId}|${step}`;

/**
 * Ends the engineer's run of the task's open step as failed (engineer-run.ts `endEngineerRun`): what the loop's deadline does once calls of the step
 * have timed out for the whole of C. The block stays open and the next call makes a new attempt. The step is the one `AnswerBlock` would call next.
 */
export const abandonAnswerBlockRun = async (repo: Repo, db: PostgresJsDatabase<any>, wiring: AskChiefEngineerWiring | undefined, input: AnswerBlockInput, now: Date): Promise<void> => {
	const step = (await repo.blockAnswers.listForTask(input.taskId)).length + 1;
	await endEngineerRun(db, wiring, answerBlockRunKey(input.taskId, step), "step_timeout", now);
};

export const AnswerBlock = async (repo: Repo, db: PostgresJsDatabase<any>, wiring: AskChiefEngineerWiring | undefined, input: AnswerBlockInput, now: Date, signal?: AbortSignal): Promise<AnswerBlockResult> => {
	const task = await repo.tasks.get(input.taskId);
	if (!task) throw new RangeError(`no task ${input.taskId}`);
	if (task.status !== "BLOCKED" || task.blockKind === null) return { outcome: "none", reason: "not_blocked" };
	if (task.blockHandler !== "chief_engineer") return { outcome: "none", reason: "owner_handled" };
	const kind = task.blockKind as BlockKind;
	// A kind that is itself on the owner's list (quarantine) is never the engineer's, whatever handler a row carries; the model is not asked.
	if (blockHandler(kind) === "owner") return { outcome: "none", reason: "owner_kind" };

	const ledger = await repo.blockAnswers.listForTask(task.id);
	// The last step of the engineer or the code: while its decision is on its way to the workflow the block is answered, not open.
	const last = [...ledger].reverse().find((row) => row.stepKind !== "owner");
	if (last?.runId) {
		const decision = await repo.decisions.byEngineerKey(last.runId, keyOf(last.id));
		if (decision && (decision.deliveryState === "recorded" || decision.deliveryState === "delivering")) return { outcome: "none", reason: "in_flight" };
	}
	const step = ledger.length + 1;

	const run = await runEngineer(repo, db, wiring, {
		role: "decide_block", key: answerBlockRunKey(task.id, step), taskId: task.id, missingTask: "a block answer names its task", prompt: () => promptFor(repo, task, kind), ...(signal === undefined ? {} : { signal }),
	}, now);
	if (run.kind === "waiting") return { outcome: "waiting", reason: run.reason };
	if (run.kind === "pending") return { outcome: "pending", executionId: run.executionId };

	// The engineer's answer is its decision object (role `decide_block`, rights/blocks.ts); nothing else counts.
	const said = blockSaidOf(run.decision);
	const verdict: BlockVerdict = said ? checkBlockSaid(kind, said, task.blockReason) : { ok: "unusable" };
	if (verdict.ok === "unusable" || !said) {
		await run.finish("failed", "unusable_answer");
		return { outcome: "waiting", reason: "unusable_answer" };
	}
	const written = await write(repo, task, step, run.runId, said, verdict, now);
	await run.finish("finished");
	return written;
};

// The one write. A lost race (another call answered, the block moved on, the engineer was suspended meanwhile) leaves the block as the
// winner or the workflow made it; nothing is half written, because the row, the decision and the notice are one transaction.
const write = async (repo: Repo, task0: Task, step: number, runId: string, said: BlockSaid, verdict: Exclude<BlockVerdict, { ok: "unusable" }>, now: Date): Promise<AnswerBlockResult> => {
	const kind = task0.blockKind as BlockKind;
	try {
		return await repo.transaction(async (tx): Promise<AnswerBlockResult> => {
			const task = await tx.tasks.get(task0.id, { lock: true });
			const same = task && task.status === "BLOCKED" && task.blockHandler === "chief_engineer" && task.blockKind === task0.blockKind
				&& task.blockReason === task0.blockReason && task.currentRevision === task0.currentRevision;
			if (!same) return { outcome: "none", reason: "block_changed" };
			if ((await tx.blockAnswers.listForTask(task.id)).length + 1 !== step) return { outcome: "none", reason: "in_flight" };

			// The answer goes to an agent or a planner as text: a secret in it is never passed on; the owner's call replaces it.
			let outcome = verdict;
			let rule: string | null = verdict.ok ? null : verdict.step === "code" ? verdict.reason : null;
			if (outcome.ok && outcome.answer !== null && findSecret(outcome.answer) !== null) {
				outcome = { ok: false, step: "code", reason: "a secret was detected in the answer" };
				rule = outcome.reason;
			}
			const callOwner = !outcome.ok;
			const stepKind: "chief_engineer" | "code" = outcome.ok || outcome.step === "engineer" ? "chief_engineer" : "code";
			const choice = outcome.ok ? outcome.choice : "call_owner";
			const answer = outcome.ok ? outcome.answer : null;
			const reason = cleanReason(outcome.ok || outcome.step === "engineer" ? said.reason : outcome.reason);

			const regulation = await tx.registry.regulations.active();
			let inRegulation = new Set<string>();
			try { inRegulation = regulation ? regulationClauseIds(regulation.clauses) : new Set(); } catch { inRegulation = new Set(); }
			const basis = {
				block_reason: clip(task.blockReason, 1000), revision: task.currentRevision,
				clause_ids: said.clauseIds.filter((id) => inRegulation.has(id)), dropped_clause_ids: said.clauseIds.filter((id) => !inRegulation.has(id)),
				rule, engineer_said: stepKind === "code" ? { choice: said.choice ?? null, operation: said.operation ?? null, reason: cleanReason(said.reason) } : null,
			};
			const id = randomUUID();
			const row = await tx.blockAnswers.create({
				id, taskId: task.id, step, blockKind: kind, stepKind, choice, answer,
				reason, basis, answeredBy: stepKind === "code" ? { type: "code" } : { type: "run", id: runId }, runId,
			});

			// The effect is the engineer's `resolve_block` decision, applied by the workflow like the owner's (temporal.md "Operations");
			// `call_owner` leaves the status and makes the owner the handler.
			const revision = task.currentRevision ?? 1;
			const body = callOwner
				? { block_kind: kind, choice: "call_owner" as const, reason }
				: { block_kind: kind, answer: outcome.ok && outcome.choice !== null ? outcome.choice : answer!, revision_number: revision };
			const decision = await recordDecision(joinTransaction(tx), { taskId: task.id, kind: "resolve_block", channel: "api", body, idempotencyKey: keyOf(id), engineerRunId: runId, now });
			if (decision.status !== 202) throw new Error("the engineer's resolve_block was not recorded");

			// The owner sees every decision of the engineer (the owner's decision of 1 Dec): one notice per decision, keyed by the ledger row.
			await tx.notifications.create({ id: randomUUID(), eventType: "engineer_decision", dedupKey: `engineer_decision:${row.id}`, taskId: task.id, state: "open", occurrences: 1, firstRaisedAt: now, lastRaisedAt: now });
			return { outcome: "answered", answerId: row.id, step, stepKind, choice, ownerCalled: callOwner, decisionId: decision.body.id };
		});
	} catch (error) {
		// The guard refused: the engineer was suspended meanwhile, the block moved, or another call took the step. The block stays open.
		if (error instanceof BlockAnswerRefusedError) return { outcome: "waiting", reason: "engineer_unavailable" };
		if (error instanceof DecisionProblem && error.code === "block_handled") return { outcome: "none", reason: "block_changed" };
		throw error;
	}
};

// The model sees the block, the task and the active regulation, nothing else; all of it is quoted data.
const promptFor = async (repo: Repo, task: Task, kind: BlockKind): Promise<string> => {
	const revision = task.currentRevision === null ? undefined : await repo.tasks.getRevision(task.id, task.currentRevision);
	const regulation = await repo.registry.regulations.active();
	const clauses: { id: string; action: string | null; target: string | null; text: string }[] = [];
	for (const id of regulation ? regulationClauseIds(regulation.clauses) : []) {
		const row = await repo.registry.records.get(id);
		if (row && row.status === "active") clauses.push({ id, action: row.action, target: row.target, text: clip(row.decision ?? row.problem, 1500) });
	}
	const text = (value: unknown): string | null => value === null || value === undefined ? null : clip(typeof value === "string" ? value : JSON.stringify(value), 4000);
	return buildBlockPrompt({
		block: { kind, reason: clip(task.blockReason, 4000), choices: engineerChoices[kind] },
		task: { title: task.title, description: text(task.description), requirements: text(revision?.requirements), acceptanceCriteria: text(revision?.acceptanceCriteria) },
		clauses,
	});
};
