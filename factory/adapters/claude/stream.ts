// Reading the output of `claude -p --output-format stream-json --verbose`: one JSON object per line. The exact fields of
// the events are not verified yet (audit task S3), so this reader keeps to what is needed, tolerates every unknown field
// and event type, and turns whatever it cannot read into counted facts instead of exceptions. A line that is not a JSON
// object is `malformed`; an unfinished last line (no line break, not valid JSON) is a `truncatedTail`, the sign of a run
// that was cut. What the caller does with these facts is `outcome.ts`.
//
// Event shapes relied on (every one optional):
//   {type:"system", subtype:"init", session_id, model}
//   {type:"assistant", message:{id, model, usage:{input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens}}}
//   {type:"result", subtype, is_error, result, session_id, usage, total_cost_usd, duration_ms}
//   {type:"rate_limit_event", rate_limit_info:{status, resetsAt}}

export interface TokenCounts {
	inputTokens: number;
	outputTokens: number;
}

export interface ResultEvent {
	readonly subtype: string | null;
	readonly isError: boolean;
	readonly text: string | null;
	readonly sessionId: string | null;
	readonly usage: TokenCounts | null;
	/** The CLI's own cost figure; kept for the owner to compare, never used as the cost estimate. */
	readonly reportedCostUsd: number | null;
}

export interface StreamSummary {
	readonly events: number;
	readonly malformedLines: number;
	/** The last line was cut: no line break after it and it is not valid JSON. */
	readonly truncatedTail: boolean;
	readonly sessionId: string | null;
	readonly model: string | null;
	readonly result: ResultEvent | null;
	/** Tokens counted from the assistant events (the best known figure while the run is still going). */
	readonly usage: TokenCounts | null;
	/** Unix seconds at which a refused rate limit ends, when an event carried it. */
	readonly rateLimitResetsAt: number | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null);

/** Billed input is the sum of the three input counters; a counter that is not a number counts as absent. */
function tokensOf(value: unknown): TokenCounts | null {
	if (!isObject(value)) return null;
	const input = [count(value.input_tokens), count(value.cache_creation_input_tokens), count(value.cache_read_input_tokens)];
	const output = count(value.output_tokens);
	if (input.every((part) => part === null) && output === null) return null;
	return { inputTokens: input.reduce<number>((sum, part) => sum + (part ?? 0), 0), outputTokens: output ?? 0 };
}

/**
 * `final: false` is for a run that is still writing: the last line without a line break may be half written, so it is
 * left unread instead of being counted as damage.
 */
export function parseStream(text: string, final = true): StreamSummary {
	const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	const lines = body.split("\n");
	const lastIndex = lines.length - 1;
	let events = 0;
	let malformed = 0;
	let truncatedTail = false;
	let sessionId: string | null = null;
	let model: string | null = null;
	let result: ResultEvent | null = null;
	let resetsAt: number | null = null;
	// Assistant events repeat the same message while it grows: the last figure of each message id counts once.
	const perMessage = new Map<string, TokenCounts>();
	const anonymous: TokenCounts[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = (lines[i] ?? "").replace(/\r$/u, "").trim();
		if (line === "") continue;
		const isTail = i === lastIndex;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			if (isTail) {
				if (final) truncatedTail = true;
			} else malformed++;
			continue;
		}
		if (!isObject(value)) {
			malformed++;
			continue;
		}
		events++;
		sessionId = str(value.session_id) ?? sessionId;
		if (value.type === "system") model = str(value.model) ?? model;
		if (value.type === "assistant" && isObject(value.message)) {
			model = str(value.message.model) ?? model;
			const tokens = tokensOf(value.message.usage);
			if (tokens !== null) {
				const id = str(value.message.id);
				if (id === null) anonymous.push(tokens);
				else perMessage.set(id, tokens);
			}
		}
		if (value.type === "rate_limit_event" && isObject(value.rate_limit_info)) {
			const info = value.rate_limit_info;
			if (info.status === "rejected") resetsAt = count(info.resetsAt) ?? resetsAt;
		}
		if (value.type === "result") {
			result = {
				subtype: str(value.subtype),
				isError: value.is_error === true,
				text: str(value.result),
				sessionId: str(value.session_id),
				usage: tokensOf(value.usage),
				reportedCostUsd: typeof value.total_cost_usd === "number" && Number.isFinite(value.total_cost_usd) && value.total_cost_usd >= 0 ? value.total_cost_usd : null,
			};
		}
	}
	const all = [...perMessage.values(), ...anonymous];
	const usage = all.length === 0 ? null : all.reduce<TokenCounts>((sum, one) => ({ inputTokens: sum.inputTokens + one.inputTokens, outputTokens: sum.outputTokens + one.outputTokens }), { inputTokens: 0, outputTokens: 0 });
	return { events, malformedLines: malformed, truncatedTail, sessionId: result?.sessionId ?? sessionId, model, result, usage, rateLimitResetsAt: resetsAt };
}

/**
 * The JSON object a final message holds. The rule is exact; the first step that yields a JSON object (not an array, not a bare
 * value) wins:
 *   1. the fenced blocks (```json or a bare ```), the last block first: the first whose content parses to an object;
 *   2. the whole message, trimmed, when it is one JSON object;
 *   3. the text from the first `{` to the last `}`.
 * Text before or after the object is ignored; two objects in one message are read as the last fenced one, else as no object (step 3
 * then spans both and does not parse). The role's instruction asks for step 1's form (contracts/role-answers.ts).
 */
export function extractJsonObject(text: string): unknown {
	const candidates: string[] = [];
	for (const match of text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/giu)) candidates.unshift(match[1] ?? "");
	candidates.push(text.trim());
	const first = text.indexOf("{");
	const last = text.lastIndexOf("}");
	if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
	for (const candidate of candidates) {
		try {
			const value: unknown = JSON.parse(candidate);
			if (isObject(value)) return value;
		} catch {
			// next candidate
		}
	}
	return null;
}

/** "Claude AI usage limit reached|1760000000": the number is the Unix time of the reset. */
const LIMIT_TEXT = /usage limit reached|hit your limit|rate limit reached|limit reached/iu;

export interface LimitFact {
	/** Unix seconds of the reset, null when the output does not carry it. */
	readonly resetsAt: number | null;
}

export function detectLimit(summary: StreamSummary): LimitFact | null {
	const result = summary.result;
	if (result !== null && result.isError && result.text !== null && LIMIT_TEXT.test(result.text)) {
		const piped = /\|\s*(\d{9,11})\b/u.exec(result.text);
		return { resetsAt: piped !== null ? Number(piped[1]) : summary.rateLimitResetsAt };
	}
	if (result !== null && result.isError && summary.rateLimitResetsAt !== null) return { resetsAt: summary.rateLimitResetsAt };
	return null;
}
