// Reading `events.jsonl` of a Codex job (the output of `codex exec --json`): one JSON object per line. The events are
// unversioned (agent-adapters.md, "What an adapter cannot do"), so this reader keeps to what usage needs, tolerates every
// unknown field and event type, and counts what it cannot read instead of failing. Event shapes relied on (every one optional):
//   {type:"thread.started", thread_id}
//   {type:"turn.completed", usage:{input_tokens, cached_input_tokens, output_tokens}}

export interface EventSummary {
	readonly events: number;
	readonly malformedLines: number;
	/** Sum of the usage of every completed turn; null when no turn reported any. */
	readonly usage: { readonly inputTokens: number; readonly outputTokens: number } | null;
	readonly threadId: string | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null);

/** `final: false` is for a job that is still writing: its last line without a line break may be half written and is left unread. */
export function summarizeEvents(text: string, final = true): EventSummary {
	const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	const lines = body.split("\n");
	let events = 0;
	let malformed = 0;
	let input: number | null = null;
	let output: number | null = null;
	let threadId: string | null = null;
	lines.forEach((raw, index) => {
		const line = raw.replace(/\r$/u, "").trim();
		if (line === "") return;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			if (index !== lines.length - 1 || final) malformed++;
			return;
		}
		if (!isObject(value)) {
			malformed++;
			return;
		}
		events++;
		if (value.type === "thread.started" && typeof value.thread_id === "string") threadId = value.thread_id;
		if (value.type === "turn.completed" && isObject(value.usage)) {
			const tokensIn = count(value.usage.input_tokens);
			const tokensOut = count(value.usage.output_tokens);
			if (tokensIn !== null) input = (input ?? 0) + tokensIn;
			if (tokensOut !== null) output = (output ?? 0) + tokensOut;
		}
	});
	return { events, malformedLines: malformed, usage: input === null && output === null ? null : { inputTokens: input ?? 0, outputTokens: output ?? 0 }, threadId };
}
