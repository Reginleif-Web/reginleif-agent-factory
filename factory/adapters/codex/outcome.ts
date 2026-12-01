// From what `codex-run.py` says about a finished job to the typed outcome of the machine contract (`CollectOutcome`;
// temporal.md "Run outcome"). The seven statuses of the supervisor map as follows; every one gives one outcome, none an exception:
//   done       the final message is read by role (the JSON report of spec 10.1)  -> collected | review | settled | schemaFinding
//   question   the final message holds the question object                       -> question (sessionRef: the job id, for `reply`)
//   blocked    missing access or an environment failure, or the launcher gave up -> died (reason: the cause)
//   malformed  the report form was wrong after the one follow-up turn            -> schemaFinding
//   cancelled  stopped from outside (cancel, `stop_run`)                          -> died
//   orphaned   the run limit passed (a factory job's orphan limit is its run limit) -> died
//   limit      the usage limit of the Codex plan                                  -> limit, waitSeconds from the reset time or null
// A job whose supervisor was found dead is `lost`: its status is what `wait` would make of it (a valid last report, else blocked).
// Why `blocked` is `died` and not `unclear`: the agent (or the supervisor) said what stopped it, so the run is understood; a new
// attempt may find the cause repaired, and the attempts are bounded by `attempt.max`.
import { CollectOutcome, type CollectOutcomeValue } from "../../contracts/machine-activities.ts";
import type { RunRole } from "../api.ts";
import { fromFinalMessage, redact } from "../claude/outcome.ts";
import { extractJsonObject } from "../claude/stream.ts";
import type { JobView } from "./client.ts";

export interface CodexOutcomeInput {
	readonly role: RunRole;
	readonly view: JobView;
	/** The text of `last.md` (the final message), or null when there is none. */
	readonly report: string | null;
	readonly now: Date;
}

const finding = (...findings: string[]): CollectOutcomeValue => ({ status: "schemaFinding", findings });

/** What follows `Blocked by:` in the report, up to the next heading. */
export function blockedCause(report: string | null): string | null {
	if (report === null) return null;
	const match = /^[ \t]*Blocked by:[ \t]*([\s\S]*?)(?=^[ \t]*(?:Done|Changed files|Tests|Questions|Risks):|(?![\s\S]))/imu.exec(report);
	const cause = match?.[1]?.trim() ?? "";
	return cause === "" ? null : cause;
}

const isQuestionObject = (text: string | null): boolean => {
	if (text === null) return false;
	const object = extractJsonObject(text);
	return typeof object === "object" && object !== null && (object as { status?: unknown }).status === "question";
};

export function mapJobOutcome(input: CodexOutcomeInput): CollectOutcomeValue {
	const { view, role, report } = input;
	const outcome = ((): CollectOutcomeValue => {
		switch (view.status) {
			case "done": {
				const outcome = fromFinalMessage(role, report, view.job);
				// A job that reported STATUS: done and also asks a question contradicts itself: neither is trusted.
				if (isQuestionObject(report)) return finding("the run ended with STATUS: done but its final message asks a question");
				return outcome;
			}
			case "question": {
				if (!isQuestionObject(report)) return finding("the run ended with STATUS: question but its final message holds no question object (status, question, inquiryId, tokenId)");
				const outcome = fromFinalMessage(role, report, view.job);
				return outcome.status === "question" || outcome.status === "schemaFinding" ? outcome : finding("the final message of a question holds something else");
			}
			case "blocked":
				return { status: "died", reason: redact(`blocked: ${view.error ?? blockedCause(report) ?? "no cause given"}`) };
			case "malformed":
				return finding(`the final report does not follow the report form: ${view.report_error ?? "no reason recorded"}`);
			case "cancelled":
				return { status: "died", reason: "the job was cancelled before it ended" };
			case "orphaned":
				return { status: "died", reason: "the job was stopped at its run time limit" };
			case "limit": {
				const wait = view.limit_reset_epoch === null ? null : Math.max(0, Math.ceil(view.limit_reset_epoch - input.now.getTime() / 1000));
				return { status: "limit", waitSeconds: wait };
			}
			default:
				return { status: "unclear", reason: `the job is ${view.status}, which is not a finished state` };
		}
	})();
	// The contract is the last word: an outcome that does not parse is a finding, never returned as it is.
	const checked = CollectOutcome.safeParse(outcome);
	return checked.success ? checked.data : finding(...checked.error.issues.slice(0, 20).map((issue) => `${issue.path.join(".") || "report"}: ${issue.message}`.slice(0, 300)));
}
