// From what the execution folder holds to the typed outcome of the machine contract (`CollectOutcome`; temporal.md "Run
// outcome"). Every way a run can end maps to one outcome, none to an exception:
//   the runner ended it by timeout, stop or a failed spawn              -> died
//   exited, no result event, exit code not zero                         -> died (stderr tail, redacted)
//   exited with code zero, no result event (cut or unreadable stream)   -> schemaFinding (the report is missing, rework or BLOCKED)
//   result event of a usage limit (or a refused rate limit)             -> limit, waitSeconds from the reset time or null
//   result event with an error                                          -> died
//   result event that succeeded                                         -> the final message is read by role (contracts/role-answers.ts):
//     implement / plan: the report of spec 10.1 (or a question)         -> collected | question | schemaFinding
//     review: verdict and findings                                      -> review
//     settle: one outcome per finding                                   -> settled
//     generate: the generated text and the files it made                -> collected (the text in report.generatedText)
//     decide_right / decide_block: the chief engineer's decision        -> decision
// The schema a role's answer is read with is the one its instruction was generated from (`answerInstructions`), so the parser
// asks for nothing the agent was not told.
import { z } from "zod";

import type { CollectOutcomeValue } from "../../contracts/machine-activities.ts";
import { AdapterOutcome, QuestionAnswer, ROLE_ANSWERS, type AdapterOutcomeValue, type RoleAnswerOf } from "../../contracts/role-answers.ts";
import type { RunRole } from "../api.ts";
import type { ExitRecord } from "../runner-boundary.ts";
import { detectLimit, extractJsonObject, type StreamSummary } from "./stream.ts";

const SECRET_SHAPES: readonly RegExp[] = [
	/sk-ant-[A-Za-z0-9_-]+/gu,
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/gu,
	/github_pat_[A-Za-z0-9_]{20,}/gu,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu,
	/\b(?:api[_-]?key|token|secret|password|passwd)\b\s*[=:]\s*\S+/giu,
];

/** Text that goes into an outcome (a reason the workflow stores) never carries a recognisable secret and stays short. */
export function redact(text: string, max = 400): string {
	let out = text;
	for (const shape of SECRET_SHAPES) out = out.replace(shape, "[redacted]");
	out = out.replace(/\s+/gu, " ").trim();
	return out.length > max ? `${out.slice(0, max)}...` : out;
}

const issuesOf = (error: z.ZodError): string[] => error.issues.slice(0, 20).map((issue) => `${issue.path.join(".") || "report"}: ${issue.message}`.slice(0, 300));

const finding = (...findings: string[]): CollectOutcomeValue => ({ status: "schemaFinding", findings });

/** What each role's accepted answer stands for. A role added to `ROLE_ANSWERS` must be added here: the type check requires it. */
const OUTCOME_OF: { readonly [R in RunRole]: (answer: RoleAnswerOf<R>) => AdapterOutcomeValue } = {
	implement: (report) => ({ status: "collected", report }),
	plan: (report) => ({ status: "collected", report }),
	review: (review) => ({ status: "review", verdict: review.verdict, findings: review.findings }),
	settle: (settled) => ({ status: "settled", outcomes: settled.outcomes }),
	generate: ({ text, ...made }) => ({
		status: "collected",
		report: { actions: [], changedFiles: [], commits: [], testResults: [], uncheckedScenarios: [], requirementDeviations: [], ...made, generatedText: text },
	}),
	decide_right: (decision) => ({ status: "decision", decision }),
	decide_block: (decision) => ({ status: "decision", decision }),
};

export interface OutcomeInput {
	readonly role: RunRole;
	readonly exit: ExitRecord;
	readonly summary: StreamSummary;
	readonly stderrTail: string;
	readonly now: Date;
}

/**
 * The outcome a final message stands for, by role; shared by every adapter whose agent ends with the JSON answer of its role (the
 * Codex adapter too). The object is found by `extractJsonObject` (its rule is exact and documented there) and read with the schema
 * the role's instruction was generated from; nothing about its content is loosened here.
 */
export function fromFinalMessage(role: RunRole, text: string | null, sessionId: string | null): AdapterOutcomeValue {
	if (text === null || text.trim() === "") return finding("the final message is empty: no answer");
	const object = extractJsonObject(text);
	if (object === null) return finding("the final message holds no JSON object");
	const spec = ROLE_ANSWERS[role];
	if (spec.question && (object as { status?: unknown }).status === "question") {
		const question = QuestionAnswer.safeParse(object);
		if (!question.success) return finding(...issuesOf(question.error));
		if (sessionId === null) return finding("a question needs a session to resume, and the stream names none");
		return { status: "question", question: question.data.question, inquiryId: question.data.inquiryId, tokenId: question.data.tokenId, sessionRef: sessionId };
	}
	const answer = spec.schema.safeParse(object);
	if (!answer.success) return finding(...issuesOf(answer.error));
	return (OUTCOME_OF[role] as (value: unknown) => AdapterOutcomeValue)(answer.data);
}

export function mapOutcome(input: OutcomeInput): AdapterOutcomeValue {
	const { exit, summary } = input;
	const outcome = ((): AdapterOutcomeValue => {
		if (exit.reason !== "exited") return { status: "died", reason: redact(`the runner ended the run: ${exit.reason}${exit.detail ? ` (${exit.detail})` : ""}`) };
		const limit = detectLimit(summary);
		if (limit !== null) {
			const wait = limit.resetsAt === null ? null : Math.max(0, Math.ceil(limit.resetsAt - input.now.getTime() / 1000));
			return { status: "limit", waitSeconds: wait };
		}
		if (summary.result === null) {
			if (exit.exitCode !== 0) return { status: "died", reason: redact(`claude exited with code ${exit.exitCode ?? "unknown"} and no result. ${input.stderrTail}`) };
			const damage = [summary.truncatedTail ? "the last line is cut" : null, summary.malformedLines > 0 ? `${summary.malformedLines} lines are not JSON objects` : null].filter((part) => part !== null);
			return finding(`the output has no result event${damage.length > 0 ? ` (${damage.join(", ")})` : ""}`);
		}
		if (summary.result.isError) return { status: "died", reason: redact(`claude reported an error (${summary.result.subtype ?? "unknown"}): ${summary.result.text ?? ""}`) };
		return fromFinalMessage(input.role, summary.result.text, summary.sessionId);
	})();
	// The contract is the last word: an outcome that does not parse is a finding, never returned as it is.
	const checked = AdapterOutcome.safeParse(outcome);
	return checked.success ? checked.data : finding(...issuesOf(checked.error));
}
