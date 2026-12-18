// Machine settings the API-model adapter core reads: places, limits of what it sends, and the estimates its pre-flight uses. They come
// from the worker's settings (`worker.json`), never from the agent or the environment. The provider's own facts (address, models, prices) are
// the provider module's settings (adapters/openai/settings.ts).
import * as path from "node:path";
import { z } from "zod";

const absolute = z.string().min(1).refine((value) => path.isAbsolute(value), "must be an absolute path");

export const ApiModelSettingsSchema = z.object({
	/** `node`, an absolute path: `api-call` runs on the worker's own runtime. */
	nodePath: absolute.default(process.execPath),
	/** `api-call-main.ts` of the installed release. */
	apiCallScriptPath: absolute,
	/** `~/.raf/factory/executions`: the disk check looks at its volume. */
	executionsRoot: absolute,
	/** Where `api-call` reads the credential from: the prefix of the targets of the Windows credential store and its PowerShell program. Null: no store (a provider that needs no key). */
	credentials: z.object({ prefix: z.string().min(1), scriptPath: absolute }).nullable().default(null),
	/** `git`: an absolute path, or `git` itself where the machine settings leave it to the PATH of the worker. The diff of a review is made with it. */
	gitPath: z.string().min(1).default("git"),
	minGitVersion: z.string().default("2.30.0"),
	/** `disk.minFreeGb`. */
	minFreeGb: z.number().nonnegative().default(5),
	/** `clock.maxSkew`, in seconds. */
	maxClockSkewSeconds: z.number().nonnegative().default(30),
	/**
	 * The largest diff a review sends, in bytes. A larger one is refused, never cut: a review of half a change would pass code it has not seen.
	 * 120 000 bytes is about 30 000 tokens at the 4 bytes per token that OpenAI's own tokenizer guide gives for English text, which leaves room in
	 * a 128 000-token window for the instructions and the answer even at the pessimistic `bytesPerToken` below. A judgement, not a measurement:
	 * the owner raises it with a model that has a larger window.
	 */
	maxDiffBytes: z.number().int().positive().default(120_000),
	/**
	 * Bytes of text counted as one token when the input of a call is estimated before it is sent. 4 is what the OpenAI tokenizer guide gives for
	 * English text; code and non-Latin text run lower, so the default is 2 (an estimate that errs towards more tokens: a refusal that was not
	 * needed costs a re-route, a send that busts the allowance costs money). Unverified for any model; the answer's own usage is what is recorded.
	 */
	bytesPerToken: z.number().positive().default(2),
	/**
	 * The least room for an answer that a call is worth sending with. The answer is one JSON object of a role's schema; a review with a few
	 * findings is well under 1 000 tokens. Below this a call would be cut off mid-object, so it is refused as over budget instead.
	 */
	minOutputTokens: z.number().int().positive().default(1000),
	/** The largest answer body `api-call` keeps, in bytes. */
	maxResponseBytes: z.number().int().positive().default(8 << 20),
});

export type ApiModelSettings = z.output<typeof ApiModelSettingsSchema>;
export type ApiModelSettingsInput = z.input<typeof ApiModelSettingsSchema>;
