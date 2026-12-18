// Machine settings of the OpenAI module (the `openai` block of `worker.json`, merged with the core's places by worker/openai-wiring.ts).
// Everything the module knows about OpenAI is HERE as data, and none of it is verified by this code: the address, the models, the prices and
// the limits are the owner's numbers, each with its source. A model with no row is refused, never priced at zero.
//
// An example row (UNVERIFIED placeholders: a model name and prices that must be replaced by what the owner reads on OpenAI's own pages):
//   "openai": {
//     "prices": {
//       "version": "2026-12-owner-1",
//       "models": {
//         "<model-name>": {
//           "inputPerMillionTokens": 0, "outputPerMillionTokens": 0, "maxOutputTokens": 4096, "contextTokens": 128000,
//           "source": "UNVERIFIED placeholder: read the price and limits of <model-name> on OpenAI's models page and write the date here"
//         }
//       }
//     }
//   }
import { z } from "zod";

import { PriceTableSchema } from "../api-model/provider.ts";

export const OpenAiSettingsSchema = z.object({
	/** The API's address. A proxy or a test server may stand in; plain http only to this machine. */
	baseUrl: z.string().min(1).default("https://api.openai.com"),
	/** The endpoint of a chat completion. */
	chatPath: z.string().startsWith("/").default("/v1/chat/completions"),
	/** The endpoint that lists the models (`validateEnvironment`). */
	modelsPath: z.string().startsWith("/").default("/v1/models"),
	/** The credential that holds the key, by name in the credential store. */
	credential: z.string().min(1).default("openai-key"),
	/** `max_completion_tokens` is what OpenAI's current chat models take; `max_tokens` is the older name some models still need. */
	limitField: z.enum(["max_completion_tokens", "max_tokens"]).default("max_completion_tokens"),
	/** `developer` for reasoning models, `system` for the older ones. */
	instructionRole: z.enum(["system", "developer"]).default("system"),
	/**
	 * How long a rate limit with no wait given (no `Retry-After`, no reset header) is waited out, in seconds. OpenAI's rate limits are per
	 * minute (requests per minute and tokens per minute), so a window is over within 60 s; the number is that, not a measurement.
	 */
	rateLimitWaitSeconds: z.number().int().positive().default(60),
	/** The price table: required, with a source for every number. No default: nothing here is known to this code. */
	prices: PriceTableSchema,
});

export type OpenAiSettings = z.output<typeof OpenAiSettingsSchema>;
export const parseOpenAiSettings = (input: unknown): OpenAiSettings => OpenAiSettingsSchema.parse(input);
