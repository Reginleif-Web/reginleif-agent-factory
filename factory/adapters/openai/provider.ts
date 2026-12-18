// The OpenAI module: what is OpenAI's in the API-model adapter core (adapters/api-model/). The address, the authorization, the price table and
// the error codes are OpenAI's; the request and answer shape is the chat-completions one the core shares with LM Studio.
//
// The error table (agent-adapters.md, "The API-model adapter core") is built from the codes OpenAI documents for its API errors; none of them
// has been seen from a live call yet, so the table is marked UNVERIFIED until the live lane (phase 5b, check 10) has run. A status or code that
// is not in the table is a retried kind, never a guess at what it means.
import type { EnvironmentCheck } from "../api.ts";
import { chatCompletionsRequest, parseChatCompletion } from "../api-model/chat-completions.ts";
import type { ApiFailure, ApiProvider, HttpAnswer } from "../api-model/provider.ts";
import type { OpenAiSettings } from "./settings.ts";

export const PROVIDER_ID = "openai";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

interface ErrorBody {
	readonly code: string | null;
	readonly type: string | null;
	readonly message: string;
}

const errorBodyOf = (json: unknown): ErrorBody => {
	const error = isRecord(json) && isRecord(json.error) ? json.error : {};
	return {
		code: typeof error.code === "string" ? error.code : null,
		type: typeof error.type === "string" ? error.type : null,
		message: typeof error.message === "string" ? error.message : "",
	};
};

/** `1s`, `6m0s`, `20ms`, `1h2m3.5s`: the form of OpenAI's `x-ratelimit-reset-*` headers. Seconds, or null when the text is not one. */
export function parseDuration(text: string): number | null {
	const parts = [...text.trim().matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/gu)];
	if (parts.length === 0 || parts.map((part) => part[0]).join("") !== text.trim()) return null;
	let seconds = 0;
	for (const [, amount, unit] of parts) {
		const value = Number(amount);
		seconds += unit === "h" ? value * 3600 : unit === "m" ? value * 60 : unit === "ms" ? value / 1000 : value;
	}
	return seconds;
}

/** How long a 429 asks to wait: `Retry-After` (seconds or a date), else the later of the two reset headers; null when it says nothing. */
export function waitOf(headers: Readonly<Record<string, string>>, now: Date): number | null {
	const retry = headers["retry-after"];
	if (retry !== undefined) {
		if (/^\d+(?:\.\d+)?$/u.test(retry.trim())) return Number(retry);
		const at = Date.parse(retry);
		if (!Number.isNaN(at)) return Math.max(0, (at - now.getTime()) / 1000);
	}
	const resets = [headers["x-ratelimit-reset-requests"], headers["x-ratelimit-reset-tokens"]].flatMap((value) => {
		const seconds = value === undefined ? null : parseDuration(value);
		return seconds === null ? [] : [seconds];
	});
	return resets.length === 0 ? null : Math.max(...resets);
}

const describe = (body: ErrorBody): string => [body.code ?? body.type, body.message].filter((part) => part !== null && part !== "").join(": ") || "no detail";

export function mapOpenAiError(answer: HttpAnswer, settings: Pick<OpenAiSettings, "rateLimitWaitSeconds">): ApiFailure {
	const body = errorBodyOf(answer.json);
	const { status } = answer;
	if (status === 429) {
		// An exhausted quota does not come back by waiting a minute: no wait is given, and the task is blocked as a usage limit.
		if (body.code === "insufficient_quota" || body.type === "insufficient_quota") return { kind: "limit", waitSeconds: null, spent: "none" };
		return { kind: "limit", waitSeconds: waitOf(answer.headers, answer.now) ?? settings.rateLimitWaitSeconds, spent: "none" };
	}
	if (status === 401 || status === 403) return { kind: "environment", reason: describe(body), spent: "none" };
	if (status === 404) return { kind: "environment", reason: describe(body), spent: "none" };
	if (status === 400 || status === 413 || status === 422) {
		const tooLong = body.code === "context_length_exceeded" || /maximum context length|context length|too many tokens/iu.test(body.message);
		return { kind: "bad_input", reason: tooLong ? `the context is too long for the model: ${describe(body)}` : describe(body), spent: "none" };
	}
	// 408, 409, every 5xx, and a code nobody here knows: retried, and not known to be free.
	return { kind: "retry", reason: describe(body), spent: "unknown" };
}

export function createOpenAiProvider(settings: OpenAiSettings): ApiProvider {
	const options = { baseUrl: settings.baseUrl, path: settings.chatPath, limitField: settings.limitField, instructionRole: settings.instructionRole } as const;
	return {
		id: PROVIDER_ID,
		billing: "priced",
		credential: settings.credential,
		prices: settings.prices,
		chatRequest: (input) => chatCompletionsRequest(options, input),
		modelsRequest: () => ({ url: `${settings.baseUrl.replace(/\/+$/u, "")}${settings.modelsPath}`, method: "GET", headers: {}, body: null }),
		parseChat: parseChatCompletion,
		mapError: (answer) => mapOpenAiError(answer, settings),
		checks: async (context): Promise<EnvironmentCheck[]> => {
			const name = `${PROVIDER_ID}.models`;
			if (!context.keyPresent) return [{ name, status: "unknown", detail: "no key, so the model list was not asked for" }];
			const listed = await context.fetchModels();
			if (listed.status === 401 || listed.status === 403) return [{ name, status: "fail", detail: `the provider refused the key (HTTP ${listed.status})` }];
			if (listed.status !== 200 || !isRecord(listed.json) || !Array.isArray(listed.json.data)) return [{ name, status: "unknown", detail: `the model list is not readable (HTTP ${listed.status})` }];
			const ids = new Set((listed.json.data as unknown[]).flatMap((entry) => (isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [])));
			if (context.model === undefined) return [{ name, status: "pass", detail: `${ids.size} models listed` }];
			return ids.has(context.model) ? [{ name, status: "pass", detail: "the model is listed" }] : [{ name, status: "fail", detail: `${context.model} is not in the provider's model list` }];
		},
	};
}
