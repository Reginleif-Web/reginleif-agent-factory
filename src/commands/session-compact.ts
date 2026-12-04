import type { ApiResult, JsonValue, ProgressEvent } from "../output.js";
import type { RuntimePorts } from "../ports.js";

import { joinPath } from "../file-system.js";
import { apiFail, apiOk, ERROR_CODE_USAGE } from "../output.js";
import { messagesFor } from "../messages.js";
import { errorText } from "../result.js";
import { compactSessionCore, lookupSessionForCommand } from "../session-core.js";

// The terminal relay a session runs in writes `terminals/<session id>.json` (port, token); the id is the one Claude Code gives its tools.
const SESSION_ID_VARIABLE = "CLAUDE_CODE_SESSION_ID";
const RELAY_SESSION_ID = /^[\w-]{1,128}$/;
const RELAY_TOKEN = /^[a-f0-9]{64}$/;
const MAX_PORT = 65535;
const HTTP_ACCEPTED = 202;
// The relay only queues the command and answers 202 at once (it waits for the end of the turn itself), over the loopback address;
// the answer normally takes milliseconds, so 5 s is generous and still short enough that a hung relay never hangs the agent's turn.
const RELAY_TIMEOUT_MS = 5000;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// `raf session compact` with no arguments: the agent asks for the compaction of the session it runs in. The relay queues it, waits for the
// turn to end and types /compact itself, so this returns at once.
const compactOwnSession = async (runtime: RuntimePorts): Promise<ApiResult<JsonValue>> => {
	const m = messagesFor(runtime.language).session;
	const session = runtime.environment.get(SESSION_ID_VARIABLE);
	if (session === undefined || !RELAY_SESSION_ID.test(session)) return apiFail("session-not-in-session", m.compactNotInSession());
	let record: unknown;
	try { record = JSON.parse(await runtime.fs.readText(joinPath(runtime.dataRoot, "terminals", `${session}.json`))); }
	catch { return apiFail("session-no-relay", m.compactNoRelay(session)); }
	if (!isObject(record) || record.session !== session || typeof record.port !== "number" || !Number.isInteger(record.port) || record.port < 1 || record.port > MAX_PORT || typeof record.token !== "string" || !RELAY_TOKEN.test(record.token)) {
		return apiFail("session-no-relay", m.compactNoRelay(session));
	}
	const timer = new AbortController();
	try {
		const request = runtime.http.request(`http://127.0.0.1:${record.port}/command`, {
			method: "POST",
			headers: { Authorization: `Bearer ${record.token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ name: "compact" }),
		});
		// The request that loses the race (or fails after it) must not become an unhandled rejection.
		request.catch(() => undefined);
		const response = await Promise.race([request, runtime.clock.sleep(RELAY_TIMEOUT_MS, timer.signal).then(() => null)]);
		if (response === null) return apiFail("session-relay-unreachable", m.compactUnreachable(m.compactTimeout(RELAY_TIMEOUT_MS)));
		if (response.status !== HTTP_ACCEPTED) return apiFail("session-relay-refused", m.compactRefused(response.status));
	} catch (error) {
		return apiFail("session-relay-unreachable", m.compactUnreachable(errorText(error)));
	} finally {
		timer.abort();
	}
	return apiOk({ session, queued: true, message: m.compactQueued() });
};

export const compactSession = async (runtime: RuntimePorts, args: readonly string[], progress: (event: ProgressEvent) => void): Promise<ApiResult<JsonValue>> => {
	if (args.length === 0) return compactOwnSession(runtime);
	const usage = messagesFor(runtime.language).session.usageCompact();
	if (args.length !== 1 && (args.length < 3 || args[1] !== "--instructions")) return apiFail(ERROR_CODE_USAGE, usage);
	if (args.length > 1 && (args[1] !== "--instructions" || args.length < 3)) return apiFail(ERROR_CODE_USAGE, usage);
	const id = args[0];
	if (id === undefined) return apiFail(ERROR_CODE_USAGE, usage);
	const instructions = args.length > 1 ? args.slice(2).join(" ") : undefined;
	const session = await lookupSessionForCommand(runtime, id, true);
	if (!session.ok) return session;
	const result = await compactSessionCore(runtime, session.value, instructions, progress);
	if (!result.ok) return result;
	return apiOk({ session: id, ...result.value });
};
