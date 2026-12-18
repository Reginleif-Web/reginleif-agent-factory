// The wire format both model APIs of the factory speak: the "chat completions" request and answer (OpenAI, and LM Studio's OpenAI-compatible
// server). The parts that differ stay in the provider module: the address, the name of the answer-limit field, the authorization, the errors.
import type { ChatInput, ParsedChat, WireRequest } from "./provider.ts";

export interface ChatCompletionsOptions {
	/** `https://api.openai.com`, no trailing slash. */
	readonly baseUrl: string;
	/** The path of the endpoint, `/v1/chat/completions`. */
	readonly path: string;
	/** `max_completion_tokens` (OpenAI, newer models) or `max_tokens` (servers that follow the older name). */
	readonly limitField: "max_completion_tokens" | "max_tokens";
	/** The role of the instruction message: `system` for most servers, `developer` for OpenAI's reasoning models. */
	readonly instructionRole: "system" | "developer";
}

export function chatCompletionsRequest(options: ChatCompletionsOptions, input: ChatInput): WireRequest {
	return {
		url: `${options.baseUrl.replace(/\/+$/u, "")}${options.path}`,
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: {
			model: input.model,
			messages: [
				{ role: options.instructionRole, content: input.system },
				{ role: "user", content: input.user },
			],
			[options.limitField]: input.maxOutputTokens,
			// One answer: a second choice would be paid for and never read.
			n: 1,
		},
	};
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** The answer of a chat completion; null when the JSON is not one. */
export function parseChatCompletion(json: unknown): ParsedChat | null {
	if (!isRecord(json) || !Array.isArray(json.choices) || json.choices.length === 0) return null;
	const choice: unknown = json.choices[0];
	if (!isRecord(choice) || !isRecord(choice.message)) return null;
	const message = choice.message;
	const usage = isRecord(json.usage) ? json.usage : {};
	const tokensIn = count(usage.prompt_tokens);
	const tokensOut = count(usage.completion_tokens);
	return {
		text: typeof message.content === "string" ? message.content : null,
		refusal: typeof message.refusal === "string" ? message.refusal : null,
		finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null,
		...(tokensIn === undefined ? {} : { tokensIn }),
		...(tokensOut === undefined ? {} : { tokensOut }),
	};
}
