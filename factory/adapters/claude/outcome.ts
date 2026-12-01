// From what the execution folder holds to the typed outcome of the machine contract (`CollectOutcome`; temporal.md "Run
// outcome"). Every way a run can end maps to one outcome, none to an exception:
//   the runner ended it by timeout, stop or a failed spawn              -> died
//   exited, no result event, exit code not zero                         -> died (stderr tail, redacted)
//   exited with code zero, no result event (cut or unreadable stream)   -> schemaFinding (the report is missing, rework or BLOCKED)
//   result event of a usage limit (or a refused rate limit)             -> limit, waitSeconds from the reset time or null
//   result event with an error                                          -> died
//   result event that succeeded                                         -> the final message is read by role:
//     implement / plan: the report of spec 10.1 (or a question)         -> collected | question | schemaFinding
//     review: verdict and findings                                      -> review
//     settle: one outcome per finding                                   -> settled
import { z } from "zod";

import { AgentReport, CollectOutcome, ReviewFinding, type CollectOutcomeValue } from "../../contracts/machine-activities.ts";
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

const Question = z.strictObject({ status: z.literal("question"), question: z.string().min(1), inquiryId: z.string().min(1), tokenId: z.string().min(1) });
const ReviewReport = z.strictObject({ verdict: z.enum(["pass", "fail", "inconclusive"]), findings: z.array(ReviewFinding) });
const SettleReport = z.strictObject({ outcomes: z.array(z.strictObject({ key: z.string().min(1), outcome: z.enum(["confirmed", "dismissed"]), reason: z.string() })) });

const issuesOf = (error: z.ZodError): string[] => error.issues.slice(0, 20).map((issue) => `${issue.path.join(".") || "report"}: ${issue.message}`.slice(0, 300));

const finding = (...findings: string[]): CollectOutcomeValue => ({ status: "schemaFinding", findings });

export interface OutcomeInput {
	readonly role: RunRole;
	readonly exit: ExitRecord;
	readonly summary: StreamSummary;
	readonly stderrTail: string;
	readonly now: Date;
}

/** The outcome a final message stands for, by role; shared by every adapter whose agent ends with the JSON report (the Codex adapter too). */
export function fromFinalMessage(role: RunRole, text: string | null, sessionId: string | null): CollectOutcomeValue {
	if (text === null || text.trim() === "") return finding("the final message is empty: no report");
	const object = extractJsonObject(text);
	if (object === null) return finding("the final message holds no JSON report");
	if (typeof object === "object" && (object as { status?: unknown }).status === "question") {
		const question = Question.safeParse(object);
		if (!question.success) return finding(...issuesOf(question.error));
		if (sessionId === null) return finding("a question needs a session to resume, and the stream names none");
		return { status: "question", question: question.data.question, inquiryId: question.data.inquiryId, tokenId: question.data.tokenId, sessionRef: sessionId };
	}
	if (role === "review") {
		const review = ReviewReport.safeParse(object);
		return review.success ? { status: "review", verdict: review.data.verdict, findings: review.data.findings } : finding(...issuesOf(review.error));
	}
	if (role === "settle") {
		const settled = SettleReport.safeParse(object);
		return settled.success ? { status: "settled", outcomes: settled.data.outcomes } : finding(...issuesOf(settled.error));
	}
	const report = AgentReport.safeParse(object);
	if (!report.success) return finding(...issuesOf(report.error));
	if (role === "plan" && (report.data.proposals === undefined || report.data.proposals.length === 0)) return finding("proposals: a planner run must propose at least one child task");
	return { status: "collected", report: report.data };
}

export function mapOutcome(input: OutcomeInput): CollectOutcomeValue {
	const { exit, summary } = input;
	const outcome = ((): CollectOutcomeValue => {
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
	const checked = CollectOutcome.safeParse(outcome);
	return checked.success ? checked.data : finding(...issuesOf(checked.error));
}
