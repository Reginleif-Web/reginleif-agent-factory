// The `api-call` program's core: one HTTP request to a model API, made inside the runner (`raf exec`) so that it survives a restart of
// the worker and ends at `run.maxSeconds`. It reads the request file the adapter wrote, reads the credential by NAME from the machine's
// credential store at this moment (a rotated key is used by the next call, no restart), sends, and leaves the answer in a file.
//
// The order that carries the "never sent twice" rule (agent-adapters.md, "The API-model adapter core"):
//   1. every refusal that needs no request (no credential, a secret in the payload) comes BEFORE the marker and writes `api-failure.json`;
//   2. the marker `api-sent.json` is created exclusively and flushed just before the request; a second `api-call` of the same execution finds
//      it and sends nothing;
//   3. the answer is written atomically as `api-response.json`.
// A process that dies after step 2 and before step 3 leaves a marker and no answer: the adapter reads that as `unclear`, never as "try again".
//
// The credential value lives in this function's memory for the one request. It is not written to any file, not printed, not in an error text.
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { writeFileAtomic, writeFileExclusive } from "../../deploy/owned-write.ts";
import { findSecretIn } from "../../lib/secret-scan.ts";
import type { CredentialStore } from "../../worker/credentials.ts";
import { ApiRequestSchema, KEPT_RESPONSE_HEADERS, type ApiFailureFile, type ApiFiles, type ApiRequest, type ApiResponse } from "./files.ts";

export interface ApiCallPorts {
	readonly fetch: typeof fetch;
	readonly credentials: CredentialStore;
	readonly now: () => Date;
	/** One line of progress for the runner's stdout: facts only, never the request, a header or a credential. */
	readonly log: (line: string) => void;
	/** The request is cut off after this long (the run's own limit stops the process anyway; this frees the connection first). */
	readonly timeoutMs: number;
}

export type ApiCallResult = "answered" | "not_sent" | "refused" | "already_sent" | "unclear";

/** Error codes of a connection that was never made: the provider cannot have received anything. */
const NEVER_REACHED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

const codeOf = (error: unknown): string | null => {
	for (let current: unknown = error, depth = 0; current !== null && typeof current === "object" && depth < 4; depth++) {
		const code = (current as { code?: unknown }).code;
		if (typeof code === "string") return code;
		current = (current as { cause?: unknown }).cause;
	}
	return null;
};

const readRequest = async (file: string): Promise<{ request: ApiRequest } | { error: string }> => {
	let text: string;
	try {
		text = await fs.readFile(file, "utf8");
	} catch (error) {
		return { error: `the request file cannot be read: ${(error as NodeJS.ErrnoException).code ?? "error"}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { error: "the request file is not JSON" };
	}
	const checked = ApiRequestSchema.safeParse(parsed);
	return checked.success ? { request: checked.data } : { error: `the request file is not a request: ${checked.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}` };
};

/** Flushes a file to the disk (best effort: a platform that cannot is no reason to send less safely than it could). */
const flush = async (file: string): Promise<void> => {
	const handle = await fs.open(file, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
};

const readBounded = async (response: Response, limit: number): Promise<{ text: string; tooLarge: boolean }> => {
	if (response.body === null) return { text: "", tooLarge: false };
	const reader = response.body.getReader();
	const parts: Buffer[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > limit) {
			await reader.cancel().catch(() => undefined);
			return { text: "", tooLarge: true };
		}
		parts.push(Buffer.from(value));
	}
	return { text: Buffer.concat(parts).toString("utf8"), tooLarge: false };
};

export async function runApiCall(files: ApiFiles, ports: ApiCallPorts): Promise<ApiCallResult> {
	const failure = async (kind: ApiFailureFile["kind"], detail: string): Promise<"refused"> => {
		const record: ApiFailureFile = { kind, detail: detail.slice(0, 300), at: ports.now().toISOString() };
		await writeFileExclusive(files.failure, JSON.stringify(record));
		ports.log(JSON.stringify({ event: "refused", kind }));
		return "refused";
	};

	const read = await readRequest(files.request);
	if ("error" in read) return failure("bad_request", read.error);
	const { request } = read;

	// 1. Everything that can refuse without a request.
	let key: string | null = null;
	if (request.auth !== null) {
		try {
			key = await ports.credentials.read(request.auth.credential);
		} catch {
			// Not a word of the store's own error: its text is outside this program's control, and this file is kept and read back.
			return failure("credential_unreadable", "the credential store cannot be read");
		}
		if (key === null || key.trim() === "") return failure("no_credential", `the credential ${request.auth.credential} is not in the credential store`);
		key = key.trim();
	}
	// The payload is scanned again here, at the last moment before it leaves the machine: what the adapter checked is a file that was on disk since.
	const hit = findSecretIn(request.body);
	if (hit !== null) return failure("secret_in_payload", `the payload matches the secret pattern ${hit}; nothing was sent`);
	if (key !== null && JSON.stringify(request.body).includes(key)) return failure("secret_in_payload", "the payload holds the credential itself; nothing was sent");

	// 2. The marker, exclusively, then flushed: from here on a death is `unclear`.
	const marker = JSON.stringify({ at: ports.now().toISOString() });
	if (!(await writeFileExclusive(files.sent, marker))) {
		ports.log(JSON.stringify({ event: "already_sent" }));
		return "already_sent";
	}
	await flush(files.sent).catch(() => undefined);
	ports.log(JSON.stringify({ event: "sent" }));

	// 3. The request.
	const headers: Record<string, string> = { ...request.headers };
	if (key !== null) headers.Authorization = `Bearer ${key}`;
	let response: Response;
	try {
		response = await ports.fetch(request.url, {
			method: request.method,
			headers,
			...(request.method === "POST" ? { body: JSON.stringify(request.body) } : {}),
			signal: AbortSignal.timeout(ports.timeoutMs),
			redirect: "error",
		});
	} catch (error) {
		const code = codeOf(error);
		if (code !== null && NEVER_REACHED.has(code)) {
			const record: ApiResponse = { kind: "not_sent", code, receivedAt: ports.now().toISOString() };
			await writeFileAtomic(files.response, JSON.stringify(record));
			ports.log(JSON.stringify({ event: "not_sent", code }));
			return "not_sent";
		}
		// The request may have reached the provider: the marker stays, there is no answer, and the adapter reads it as unclear.
		ports.log(JSON.stringify({ event: "no_answer", code }));
		return "unclear";
	}

	let body: { text: string; tooLarge: boolean };
	try {
		body = await readBounded(response, request.maxResponseBytes);
	} catch {
		ports.log(JSON.stringify({ event: "no_answer", code: "body" }));
		return "unclear";
	}
	const kept: Record<string, string> = {};
	response.headers.forEach((value, name) => {
		if (KEPT_RESPONSE_HEADERS.test(name)) kept[name.toLowerCase()] = value.slice(0, 200);
	});
	// A provider that echoes the key back in an error text must not put it into a file: the key's own value is cut out of what is kept.
	const text = key === null || key.length < 4 ? body.text : body.text.split(key).join("[redacted]");
	const record: ApiResponse = { kind: "http", status: response.status, headers: kept, body: text, tooLarge: body.tooLarge, receivedAt: ports.now().toISOString() };
	await writeFileAtomic(files.response, JSON.stringify(record));
	ports.log(JSON.stringify({ event: "answered", status: response.status }));
	return "answered";
}

/** The `api-call` command line: only places and names, never a value of a secret. */
export interface ApiCallArgs {
	readonly executionDir: string;
	readonly credentialsPrefix: string | null;
	readonly credentialsScript: string | null;
	readonly timeoutMs: number;
}

export function parseApiCallArgs(argv: readonly string[]): ApiCallArgs | null {
	let executionDir: string | null = null;
	let credentialsPrefix: string | null = null;
	let credentialsScript: string | null = null;
	let timeoutSeconds: number | null = null;
	for (let i = 0; i < argv.length; i += 2) {
		const value = argv[i + 1];
		if (value === undefined) return null;
		if (argv[i] === "--execution-dir") executionDir = value;
		else if (argv[i] === "--credentials-prefix") credentialsPrefix = value;
		else if (argv[i] === "--credentials-script") credentialsScript = value;
		else if (argv[i] === "--timeout-seconds") timeoutSeconds = Number(value);
		else return null;
	}
	if (executionDir === null || !path.isAbsolute(executionDir) || timeoutSeconds === null || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) return null;
	return { executionDir, credentialsPrefix, credentialsScript, timeoutMs: Math.ceil(timeoutSeconds * 1000) };
}
