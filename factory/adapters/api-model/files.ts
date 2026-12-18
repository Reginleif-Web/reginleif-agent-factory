// The files of one API call, in one place: what the adapter writes before the runner starts `api-call`, and what `api-call` leaves for
// the adapter to read back (agent-adapters.md, "The API-model adapter core").
//
//   <execution>/api-model/request.json   written by the adapter (its folder, removed by `cleanup` through the ledger): the call to make.
//                                        Holds the task text as data and the NAME of the credential, never a secret.
//   <execution>/api-sent.json            written by `api-call` just before the HTTP request, exclusively: "the request may have reached the provider".
//   <execution>/api-response.json        written by `api-call` when an HTTP answer (or a proof that nothing was sent) is in: atomic, all or nothing.
//   <execution>/api-failure.json         written by `api-call` when it refused to send (no key, a secret in the payload): nothing was sent.
//
// `api-call`'s files sit in the execution folder itself, next to the runner's own, so that the folder's sweeper removes them with the
// folder (the adapter's folder holds only what the adapter's ledger knows). They hold the model's answer, which is task data.
import * as path from "node:path";
import { z } from "zod";

/** The adapter's own folder inside the execution folder. */
export const API_SUBDIR = "api-model";

export interface ApiFiles {
	readonly folder: string;
	readonly request: string;
	readonly run: string;
	readonly sent: string;
	readonly response: string;
	readonly failure: string;
}

export const apiFiles = (executionDir: string): ApiFiles => {
	const folder = path.join(executionDir, API_SUBDIR);
	return {
		folder,
		request: path.join(folder, "request.json"),
		run: path.join(folder, "run.json"),
		sent: path.join(executionDir, "api-sent.json"),
		response: path.join(executionDir, "api-response.json"),
		failure: path.join(executionDir, "api-failure.json"),
	};
};

/** A header name or value the request file may carry: plain, no line break. The credential is never one of them (`auth` names it). */
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/u;

/** Hosts a request may go to over plain http: this machine only (LM Studio, a test server). Everything else is https. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const isAllowedUrl = (value: string): boolean => {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.username !== "" || url.password !== "") return false;
	return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
};

/** The call `api-call` makes. The `Authorization` header is made by `api-call` from the credential it reads; no header here may be one. */
export const ApiRequestSchema = z.strictObject({
	url: z.string().refine(isAllowedUrl, "an https address, or http to this machine only, with no login in it"),
	method: z.enum(["POST", "GET"]),
	headers: z.record(z.string().regex(HEADER_NAME), z.string().max(500).regex(/^[^\r\n]*$/u)).refine((headers) => !Object.keys(headers).some((name) => /^(authorization|proxy-authorization|cookie|x-api-key|api-key)$/iu.test(name)), "a credential header is made by api-call, never stored in the request"),
	/** The credential to send as `Authorization: Bearer ...`, by its name in the credential store; null: the endpoint takes none (LM Studio). */
	auth: z.strictObject({ credential: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u) }).nullable(),
	body: z.unknown(),
	/** The answer is read up to this many bytes; a longer one is kept as "too large". */
	maxResponseBytes: z.number().int().positive(),
});
export type ApiRequest = z.output<typeof ApiRequestSchema>;

/** The response headers `api-call` keeps (a wait to read, a request id): never a header that could carry a credential. */
export const KEPT_RESPONSE_HEADERS = /^(retry-after|content-type|x-request-id|x-ratelimit-[a-z-]+)$/iu;

export const ApiResponseSchema = z.discriminatedUnion("kind", [
	/** An HTTP answer arrived. `body` is its text, empty when it was larger than the limit (`tooLarge`). */
	z.strictObject({ kind: z.literal("http"), status: z.number().int(), headers: z.record(z.string(), z.string()), body: z.string(), tooLarge: z.boolean(), receivedAt: z.string() }),
	/** The connection was refused or the name did not resolve: the request never reached the provider, so nothing was spent. */
	z.strictObject({ kind: z.literal("not_sent"), code: z.string(), receivedAt: z.string() }),
]);
export type ApiResponse = z.output<typeof ApiResponseSchema>;

export const FAILURE_KINDS = ["no_credential", "credential_unreadable", "secret_in_payload", "bad_request"] as const;
export const ApiFailureFileSchema = z.strictObject({ kind: z.enum(FAILURE_KINDS), detail: z.string().max(300), at: z.string() });
export type ApiFailureFile = z.output<typeof ApiFailureFileSchema>;

export const SentSchema = z.strictObject({ at: z.string() });
