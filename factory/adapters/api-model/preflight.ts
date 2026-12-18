// The pre-flight check of a paid call (phase 5b M3; agent-adapters.md "The API-model adapter core"): before anything is sent, the worst case
// of the call is worked out and must fit what the run may still spend. The worst case is the estimated input at the table's price plus
// the largest answer the call is allowed to ask for at the answer's price; the largest answer is DERIVED from the allowance, so the
// provider cannot write past what the run may spend (a `max_output_tokens` that is a constant would let it).
//
// Pure: no I/O, so the rules are tested on numbers.
import { AdapterError } from "../api.ts";
import type { PriceRow } from "./provider.ts";

export interface Allowance {
	readonly tokens: number | null;
	readonly cost: number | null;
}

export interface Preflight {
	readonly inputTokens: number;
	readonly maxOutputTokens: number;
	/** The input and the whole permitted answer at the table's prices. */
	readonly worstCaseCost: number;
}

export interface PreflightInput {
	readonly bytes: number;
	readonly bytesPerToken: number;
	readonly minOutputTokens: number;
	readonly row: PriceRow;
	/** Absent or null fields: no limit. */
	readonly allowance: Allowance | undefined;
}

/** An estimate of the tokens of `bytes` of text, rounded up. */
export const estimateTokens = (bytes: number, bytesPerToken: number): number => Math.ceil(bytes / bytesPerToken);

const costOf = (row: PriceRow, tokensIn: number, tokensOut: number): number => (tokensIn * row.inputPerMillionTokens + tokensOut * row.outputPerMillionTokens) / 1_000_000;

export function preflight(input: PreflightInput): Preflight {
	const { row, allowance } = input;
	const inputTokens = estimateTokens(input.bytes, input.bytesPerToken);
	// A call that cannot fit the model's window is a bad request however much money is left.
	const room = row.contextTokens - inputTokens;
	if (room < input.minOutputTokens) {
		throw new AdapterError("BadInput", `the input is about ${inputTokens} tokens and the model's window is ${row.contextTokens}: there is no room for an answer`);
	}
	let maxOutputTokens = Math.min(row.maxOutputTokens, room);
	const limitedBy: string[] = [];
	if (allowance?.tokens !== null && allowance?.tokens !== undefined) {
		maxOutputTokens = Math.min(maxOutputTokens, allowance.tokens - inputTokens);
		limitedBy.push(`${allowance.tokens} tokens`);
	}
	if (allowance?.cost !== null && allowance?.cost !== undefined) {
		const left = allowance.cost - costOf(row, inputTokens, 0);
		// A free answer price leaves the answer bounded by the other limits only.
		// The 1e-9 only absorbs the rounding of the division (7999.999999999999 is 8000); a billionth of a token is no spend.
		const byCost = row.outputPerMillionTokens === 0 ? Number.POSITIVE_INFINITY : Math.floor((left * 1_000_000) / row.outputPerMillionTokens + 1e-9);
		maxOutputTokens = Math.min(maxOutputTokens, byCost);
		limitedBy.push(`${allowance.cost} cost`);
	}
	if (!(maxOutputTokens >= input.minOutputTokens)) {
		throw new AdapterError("BudgetExceeded", `the worst case of this call does not fit what the run may still spend (${limitedBy.join(", ") || "no limit"}): the input is about ${inputTokens} tokens, and an answer needs at least ${input.minOutputTokens}`);
	}
	return { inputTokens, maxOutputTokens, worstCaseCost: costOf(row, inputTokens, maxOutputTokens) };
}
