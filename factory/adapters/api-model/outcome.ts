// From what `api-call` left in the execution folder to the typed outcome of the machine contract (`CollectOutcome`; temporal.md "Run
// outcome"), and what the run cost. Every way an API run can end maps to one outcome, none to an exception. In the order they are tried:
//
//   an HTTP answer is there (whatever the process did after it)
//     2xx, a chat answer, the model finished   -> the final message read by role (contracts/role-answers.ts)  -> collected | review | settled | schemaFinding
//     2xx, cut at the output limit             -> schemaFinding
//     2xx, the model refused or said nothing   -> schemaFinding
//     2xx, not a chat answer                   -> schemaFinding
//     429 with a wait / quota used up          -> limit (waitSeconds / null)
//     401, 403                                 -> died, "EnvironmentFailed: ..."     (the key or the account is wrong: the machine's setup)
//     context too long, other 400/422          -> died, "BadInput: ..."              (this request cannot be served as it is)
//     5xx, 408, 409, a code nobody knows       -> died, "retried: ..."               (a retried kind: a new attempt may find it gone)
//   the connection never opened                -> died: nothing left this machine, nothing was spent
//   `api-call` refused to send                 -> died: "EnvironmentFailed" (no key) or "BadInput" (a secret in the payload); nothing was sent
//   the marker is there and no answer          -> unclear: the request may have been served; it is never sent again by itself, and it costs the worst case
//   no marker, no answer                       -> died: nothing was sent, a new attempt is safe
//
// The answer of a model is data. Nothing in it becomes a path: an API model has no tools, so a report that claims changed files, commits,
// artifacts or checks it ran is false, and is refused as a schema finding before it reaches a worker step that would read such a path.
import type { CollectOutcomeValue } from "../../contracts/machine-activities.ts";
import { AdapterOutcome, type AdapterOutcomeValue } from "../../contracts/role-answers.ts";
import { maskSecrets } from "../../lib/secret-scan.ts";
import type { RunRole } from "../api.ts";
import { fromFinalMessage, redact } from "../claude/outcome.ts";
import type { ApiFailureFile, ApiResponse } from "./files.ts";
import type { ApiProvider } from "./provider.ts";

/** What a run is known to have cost. `worst`: the run's worst case (the allowance); the figures are the record's. */
export type Spend =
	| { readonly kind: "none" }
	| { readonly kind: "unknown" }
	| { readonly kind: "reported"; readonly tokensIn: number; readonly tokensOut: number }
	| { readonly kind: "worst" };

export interface MappedRun {
	readonly outcome: AdapterOutcomeValue;
	readonly spend: Spend;
}

export interface OutcomeFacts {
	readonly response: ApiResponse | null;
	readonly failure: ApiFailureFile | null;
	readonly sent: boolean;
	/** What the runner says of the process's end, for a run that left nothing else; plain facts. */
	readonly endNote: string;
}

const finding = (...findings: string[]): CollectOutcomeValue => ({ status: "schemaFinding", findings });

/** A text from the provider that goes into an outcome: no secret shape, one line, short. */
const safe = (text: string, max = 300): string => redact(maskSecrets(text).text, max);

const parseJson = (text: string): unknown => {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return null;
	}
};

/** The claims of a report an API model cannot have earned (it has no tools); the reasons, empty when there are none. */
export function impossibleClaims(outcome: AdapterOutcomeValue): string[] {
	if (outcome.status !== "collected") return [];
	const { report } = outcome;
	const reasons: string[] = [];
	if (report.changedFiles.length > 0) reasons.push("it lists changed files");
	if (report.commits.length > 0) reasons.push("it lists commits");
	if (report.artifacts.length > 0) reasons.push("it lists artifact files");
	if (report.testResults.length > 0) reasons.push("it lists checks it ran");
	return reasons;
}

export interface MapInput {
	readonly role: RunRole;
	readonly provider: ApiProvider;
	readonly facts: OutcomeFacts;
	readonly maxOutputTokens: number;
	readonly now: Date;
}

export function mapApiRun(input: MapInput): MappedRun {
	const { facts, provider } = input;
	const checked = (run: MappedRun): MappedRun => {
		// The contract is the last word: an outcome that does not parse is a finding, never returned as it is.
		const parsed = AdapterOutcome.safeParse(run.outcome);
		return parsed.success ? { outcome: parsed.data, spend: run.spend } : { outcome: finding(...parsed.error.issues.slice(0, 20).map((issue) => `${issue.path.join(".") || "report"}: ${issue.message}`.slice(0, 300))), spend: run.spend };
	};

	if (facts.response !== null) {
		const response = facts.response;
		if (response.kind === "not_sent") {
			return checked({ outcome: { status: "died", reason: `the request never left this machine (${safe(response.code, 40)}); nothing was spent` }, spend: { kind: "none" } });
		}
		if (response.status >= 200 && response.status < 300) return checked(fromAnswer(input, response));
		const failure = provider.mapError({ status: response.status, headers: response.headers, json: response.tooLarge ? null : parseJson(response.body), now: input.now });
		const spend: Spend = failure.spent === "none" ? { kind: "none" } : { kind: "unknown" };
		if (failure.kind === "limit") return checked({ outcome: { status: "limit", waitSeconds: failure.waitSeconds === null ? null : Math.max(0, Math.ceil(failure.waitSeconds)) }, spend });
		const label = failure.kind === "environment" ? "EnvironmentFailed" : failure.kind === "bad_input" ? "BadInput" : "retried";
		return checked({ outcome: { status: "died", reason: `${label}: HTTP ${response.status}: ${safe(failure.reason)}` }, spend });
	}
	if (facts.failure !== null) {
		const label = facts.failure.kind === "no_credential" || facts.failure.kind === "credential_unreadable" ? "EnvironmentFailed" : "BadInput";
		return checked({ outcome: { status: "died", reason: `${label}: ${safe(facts.failure.detail)}` }, spend: { kind: "none" } });
	}
	if (facts.sent) {
		return checked({ outcome: { status: "unclear", reason: "the request may have reached the provider and no answer was read; it is not sent again by itself, and its cost is counted at the worst case" }, spend: { kind: "worst" } });
	}
	return checked({ outcome: { status: "died", reason: `the request was never sent (${safe(facts.endNote, 200)}); a new attempt is safe` }, spend: { kind: "none" } });
}

function fromAnswer(input: MapInput, response: Extract<ApiResponse, { kind: "http" }>): MappedRun {
	const worst: Spend = { kind: "worst" };
	if (response.tooLarge) return { outcome: finding("the answer is larger than the limit of the machine and was not read"), spend: worst };
	const chat = input.provider.parseChat(parseJson(response.body));
	if (chat === null) return { outcome: finding("the answer is not a chat completion"), spend: worst };
	const spend: Spend = chat.tokensIn !== undefined && chat.tokensOut !== undefined ? { kind: "reported", tokensIn: chat.tokensIn, tokensOut: chat.tokensOut } : worst;
	if (chat.finishReason === "length") return { outcome: finding(`the answer was cut at the output limit (${input.maxOutputTokens} tokens) before it was finished`), spend };
	if (chat.text === null || chat.text.trim() === "") {
		return { outcome: finding(chat.refusal !== null ? `the model refused: ${safe(chat.refusal, 200)}` : "the model's answer is empty: no answer"), spend };
	}
	const outcome = fromFinalMessage(input.role, chat.text, null);
	const claims = impossibleClaims(outcome);
	if (claims.length > 0) return { outcome: finding(`the report is false for a model with no tools: ${claims.join(", ")}`), spend };
	return { outcome, spend };
}
