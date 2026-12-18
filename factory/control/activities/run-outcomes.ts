import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Repo } from "../../db/repo/index.ts";
import { reviewFindingOutcomes, taskProposals, taskReviews } from "../../db/schema/reviews.ts";
import { taskRuns } from "../../db/schema/runs.ts";
import { createRegistrySearch } from "../../registry/search.ts";
import { agentUnavailableFilter } from "../routing.ts";
import type { ChooseBlockHandlerInput } from "./block-handler.ts";
import { toJsonPlain } from "./json-plain.ts";
import { PersistTaskEvent } from "./persist-task-event.ts";
import { createQuestionGate, type QuestionGateInput } from "./question-gate.ts";
import { resolveEngineerPrincipal } from "../engineer-principal.ts";
import type { AskChiefEngineerWiring } from "./engineer-run.ts";

// The control-side handlers of the typed run outcomes (temporal.md "Run outcomes"): the question gate for an `agent_question`
// outcome, the block handler choice, and the recording of a review (D20, D25). Each takes and returns JSON-plain values only
// (a local activity payload), and each write is idempotent: the ids of the rows are derived from the ids the workflow passes,
// because task_reviews and review_finding_outcomes carry no unique key besides the id.

// A deterministic UUID from a key, so a repeated activity attempt (or a replayed step) writes the same row id.
export const rowId = (key: string): string => {
	const hex = createHash("sha256").update(key).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const runIdOf = async (db: PostgresJsDatabase<any>, executionId: string): Promise<string> => {
	const row = (await db.select({ id: taskRuns.id }).from(taskRuns).where(eq(taskRuns.executionId, executionId)).limit(1))[0];
	if (!row) throw new Error(`no task_runs row for execution ${executionId}`);
	return row.id;
};


export interface AskQuestionGateInput {
	readonly taskId: string;
	/** The machine run that raised the question: its task_runs row is the run the inquiry belongs to. */
	readonly executionId: string;
	readonly kind: QuestionGateInput["kind"];
	readonly raisedByQuestion?: boolean;
	readonly inquiryId: string;
	readonly tokenId: string;
	readonly sessionRef: string | null;
	readonly question: string;
}

export type AskQuestionGateResult =
	| { readonly gated: false }
	| { readonly gated: true; readonly pass: true; readonly failedOpen: boolean }
	| { readonly gated: true; readonly pass: false; readonly records: readonly unknown[] };

export const AskQuestionGate = async (repo: Repo, db: PostgresJsDatabase<any>, input: AskQuestionGateInput): Promise<AskQuestionGateResult> => {
	const runId = await runIdOf(db, input.executionId);
	const gate = createQuestionGate({
		repo, search: createRegistrySearch(repo, () => undefined),
		persistEvent: (event) => PersistTaskEvent(repo.taskEvents, event),
	});
	const answer = await gate({
		taskId: input.taskId, runId, kind: input.kind, ...(input.raisedByQuestion === undefined ? {} : { raisedByQuestion: input.raisedByQuestion }),
		actor: { tokenId: input.tokenId, sessionRef: input.sessionRef, runId }, inquiryId: input.inquiryId, question: input.question,
	});
	// Registry records hold a bigint row version and dates; the payload converter holds neither (json-plain.ts, applied to every activity too).
	return answer.gated && !answer.pass ? { ...answer, records: toJsonPlain(answer.records) as unknown[] } : answer;
};

/**
 * Setting that names the agent holding the chief engineer's post. Positions and their assignments are a later phase's tables
 * (database.md `positions`); until they exist the post is read from this setting, and the assignment replaces it there.
 */
export const CHIEF_ENGINEER_AGENT_KEY = "chiefEngineer.agentId";

// An agent can act when routing's agent-level filters pass (enabled, usage-limit gate, budget, an online machine that runs its
// adapter: `agentUnavailableFilter`, the same functions SelectAgent routes by) and no rights suspension of it is open
// (governance.md: a suspended agent acts nowhere). Task load and concurrency are not availability: a busy agent still answers later.
const agentCanAct = async (repo: Repo, agentId: string): Promise<boolean> => {
	const agent = await repo.agents.get(agentId);
	if (agent === undefined) return false;
	const [workers, policy] = await Promise.all([repo.workers.list(), repo.policies.effective(null)]);
	if (agentUnavailableFilter(agent, workers, policy ?? null, new Date()) !== null) return false;
	return (await repo.rightsSuspensions.openForAgent(agentId)) === undefined;
};

/** The chief engineer is available when the post is assigned and its agent can act; an unassigned post is unavailable (the block waits, G13). */
export const engineerAvailable = async (repo: Repo, principal?: string | null): Promise<boolean> => {
	if (principal !== undefined) return principal !== null && await agentCanAct(repo, principal);
	const assigned = (await repo.settings.snapshot([CHIEF_ENGINEER_AGENT_KEY]))[CHIEF_ENGINEER_AGENT_KEY];
	return typeof assigned === "string" && assigned.length > 0 && await agentCanAct(repo, assigned);
};

const noEnabledAgentCanRun = async (repo: Repo): Promise<boolean> => {
	for (const agent of await repo.agents.list({ enabled: true })) if (await agentCanAct(repo, agent.id)) return false;
	return true;
};

/** The facts of the data a block handler choice needs (temporal.md block rule); read by ReadBlockFacts, handed to the pure ChooseBlockHandler by the workflow. */
export interface BlockFacts {
	/** The chief engineer's availability, from the setting and the agent rows. */
	readonly engineerAvailable: boolean;
	/** Only for `usage_limit` when the caller did not say it: the owner is reached only when no enabled agent of any provider can run. */
	readonly noEnabledAgentCanRun?: boolean;
}

/**
 * The impure half of the block handler choice: it reads the data and decides nothing. The caller's own `cause` facts win, so the
 * data is read only for what the caller did not say. ChooseBlockHandler (block-handler.ts) is the pure decision over these facts.
 */
export const ReadBlockFacts = async (repo: Repo, input: Pick<ChooseBlockHandlerInput, "kind" | "cause">, wiring?: AskChiefEngineerWiring): Promise<BlockFacts> => {
	const provider = await wiring?.providerForExecution?.();
	const engineer = await engineerAvailable(repo, await resolveEngineerPrincipal(repo, provider));
	return input.kind === "usage_limit" && input.cause?.noEnabledAgentCanRun === undefined
		? { engineerAvailable: engineer, noEnabledAgentCanRun: await noEnabledAgentCanRun(repo) }
		: { engineerAvailable: engineer };
};

export type FindingKind = "defect" | "requirement_change" | "suggestion";
export interface ReviewFindingInput { readonly key: string; readonly kind: FindingKind; readonly text: string }

export type RecordReviewInput =
	// A review run's verdict: the task_reviews row, and a task_proposals row for every finding that is not a defect (D25: they never block).
	| {
		readonly step: "review"; readonly taskId: string; readonly reviewId: string; readonly executionId: string; readonly reviewerId: string; readonly round: number;
		readonly verdict: "pass" | "fail" | "inconclusive"; readonly findings: readonly ReviewFindingInput[];
	}
	// The implementer's answers to the defects of a review, one outcome row per defect (`owner`: a dispute about requirements, scope or cost).
	| {
		readonly step: "answers"; readonly reviewId: string; readonly executionId: string;
		readonly answers: readonly { readonly key: string; readonly outcome: "accepted" | "disputed" | "owner"; readonly reason: string }[];
	}
	// The settling reviewer run (D25): a fresh review row that disputes the first one, and a final outcome per disputed finding.
	| {
		readonly step: "settled"; readonly taskId: string; readonly reviewId: string; readonly disputesReviewId: string; readonly executionId: string; readonly reviewerId: string; readonly round: number;
		readonly outcomes: readonly { readonly key: string; readonly outcome: "confirmed" | "dismissed"; readonly reason: string }[];
	};

export const RecordReview = async (db: PostgresJsDatabase<any>, input: RecordReviewInput): Promise<{ readonly recorded: true }> => {
	const runId = await runIdOf(db, input.executionId);
	await db.transaction(async (tx) => {
		if (input.step === "review") {
			await tx.insert(taskReviews).values({
				id: input.reviewId, taskId: input.taskId, runId, reviewerId: input.reviewerId, round: input.round, disputesReviewId: null,
				verdict: input.verdict, findings: input.findings,
			}).onConflictDoNothing({ target: taskReviews.id });
			const proposals = input.findings.filter((finding) => finding.kind !== "defect");
			if (proposals.length > 0) {
				await tx.insert(taskProposals).values(proposals.map((finding) => ({
					id: rowId(`proposal|${input.reviewId}|${finding.key}`), taskId: input.taskId, runId, kind: finding.kind, title: finding.text.slice(0, 200),
					requirements: finding.text, covers: [], state: "open",
				}))).onConflictDoNothing({ target: taskProposals.id });
			}
		} else if (input.step === "answers") {
			if (input.answers.length > 0) {
				await tx.insert(reviewFindingOutcomes).values(input.answers.map((answer) => ({
					id: rowId(`outcome|${input.reviewId}|${answer.key}|${answer.outcome}|${input.executionId}`), reviewId: input.reviewId, findingKey: answer.key,
					outcome: answer.outcome, runId, reason: answer.reason,
				}))).onConflictDoNothing({ target: reviewFindingOutcomes.id });
			}
		} else {
			await tx.insert(taskReviews).values({
				id: input.reviewId, taskId: input.taskId, runId, reviewerId: input.reviewerId, round: input.round, disputesReviewId: input.disputesReviewId,
				verdict: input.outcomes.some((outcome) => outcome.outcome === "confirmed") ? "fail" : "pass", findings: input.outcomes,
			}).onConflictDoNothing({ target: taskReviews.id });
			if (input.outcomes.length > 0) {
				await tx.insert(reviewFindingOutcomes).values(input.outcomes.map((outcome) => ({
					id: rowId(`outcome|${input.disputesReviewId}|${outcome.key}|${outcome.outcome}|${input.executionId}`), reviewId: input.disputesReviewId, findingKey: outcome.key,
					outcome: outcome.outcome, runId, reason: outcome.reason,
				}))).onConflictDoNothing({ target: reviewFindingOutcomes.id });
			}
		}
	});
	return { recorded: true };
};
