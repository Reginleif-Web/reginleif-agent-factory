// What differs between model APIs, in one interface: the endpoint, the authorization, how the usage is read, the price table and how an
// error answer is mapped. The core (adapter.ts) knows none of it; a provider module (`adapters/openai/`, later `adapters/lmstudio/`) is
// a thin file that implements this and holds the provider's facts as settings, never as code constants.
import { z } from "zod";

import type { EnvironmentCheck } from "../api.ts";

/**
 * The price and the limits of one model. Every number is the owner's setting and carries the note of where it comes from: the table is
 * data (the worker's settings), never a constant of this code, and a model with no row is refused (an unknown spend is never zero).
 */
export const PriceRowSchema = z.strictObject({
	inputPerMillionTokens: z.number().nonnegative(),
	outputPerMillionTokens: z.number().nonnegative(),
	/** The most the model may be asked to write: the cap of `max_output_tokens`. */
	maxOutputTokens: z.number().int().positive(),
	/** The model's context window in tokens (input and output together): a call that cannot fit is refused before it is sent. */
	contextTokens: z.number().int().positive(),
	/** Where these numbers come from (a page and the day it was read) or "UNVERIFIED placeholder". Required: a number with no source is refused. */
	source: z.string().min(8),
});
export type PriceRow = z.output<typeof PriceRowSchema>;

export const PriceTableSchema = z.strictObject({
	/** Reported as `priceTableVersion` of every usage figure computed from this table. */
	version: z.string().min(1),
	models: z.record(z.string().min(1), PriceRowSchema),
});
export type PriceTable = z.output<typeof PriceTableSchema>;

/** `priced`: a model API that bills per token. `free`: a local model (price known to be zero, nothing is reserved). */
export type Billing = "priced" | "free";

/** What a model API answered to a chat request, read out of its JSON. A figure it did not give is absent, never zero. */
export interface ParsedChat {
	readonly text: string | null;
	/** The model's own refusal text, when it refused instead of answering. */
	readonly refusal: string | null;
	readonly finishReason: string | null;
	readonly tokensIn?: number;
	readonly tokensOut?: number;
}

/**
 * What an error answer of the provider means for the run (agent-adapters.md, "The API-model adapter core", the table):
 *   limit        the usage limit (a rate limit with a wait, or an exhausted quota with none)  -> outcome `limit`
 *   environment  the key is refused or the model is not there: the machine's setup is wrong  -> `died`, "EnvironmentFailed: ..."
 *   bad_input    the request cannot be served as it is (a context that is too long)          -> `died`, "BadInput: ..."
 *   retry        a failure of the provider or of the transport, or a code nobody knows       -> `died`, "retried: ...": a new attempt may find it gone
 * `spent` says what is known of the cost: `none` (the provider rejected the request before it did any work) or `unknown` (a failure on its side).
 */
export type ApiFailure =
	| { readonly kind: "limit"; readonly waitSeconds: number | null; readonly spent: "none" }
	| { readonly kind: "environment" | "bad_input" | "retry"; readonly reason: string; readonly spent: "none" | "unknown" };

export interface HttpAnswer {
	readonly status: number;
	/** Lower-case names of the headers `api-call` kept. */
	readonly headers: Readonly<Record<string, string>>;
	/** The body, parsed as JSON; null when it is not JSON. */
	readonly json: unknown;
	readonly now: Date;
}

export interface WireRequest {
	readonly url: string;
	readonly method: "POST" | "GET";
	readonly headers: Readonly<Record<string, string>>;
	readonly body: unknown;
}

export interface ChatInput {
	readonly model: string;
	readonly system: string;
	readonly user: string;
	readonly maxOutputTokens: number;
}

/** What a provider's own environment checks may use. */
export interface ProviderCheckContext {
	readonly model: string | undefined;
	/** True when the credential this provider needs is in the store (or it needs none). The value is never handed to a check except through `fetchModels`. */
	readonly keyPresent: boolean;
	/** The provider's `GET` model list, called with the key by the core. Throws on a transport error; a non-200 answer is returned, not thrown. */
	readonly fetchModels: () => Promise<{ readonly status: number; readonly json: unknown }>;
}

export interface ApiProvider {
	/** The provider's name in `UsageReport.provider` and in check names. */
	readonly id: string;
	readonly billing: Billing;
	/** The name of the credential in the credential store; null when the endpoint takes none. */
	readonly credential: string | null;
	/** The price table; null for a free provider. */
	readonly prices: PriceTable | null;
	readonly chatRequest: (input: ChatInput) => WireRequest;
	readonly modelsRequest: () => WireRequest;
	readonly parseChat: (json: unknown) => ParsedChat | null;
	readonly mapError: (answer: HttpAnswer) => ApiFailure;
	/** The checks of the provider itself, on top of the core's. Only when `validateEnvironment` is asked about a model. */
	readonly checks?: (context: ProviderCheckContext) => Promise<EnvironmentCheck[]>;
}
