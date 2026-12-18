// The server's check of a call the profile of a factory run does not settle (governance.md "Rights": one decision point; api.md
// `POST /rights/check`, `POST /rights/requests`, `GET /rights/requests/{id}`). The same exchange as the permission hook of an ordinary
// session (features/factory/hooks/permission.ts), with the run's own `registry` token and run id: the check answers from the role, the
// records and the live grants of every width (rights/check.ts, with the run's worktree as the path bound); with nothing found the hook
// files a request and waits for the chief engineer's answer until shortly before its own limit.
//
// A factory run has no prompt, so every answer that is not a clear "allowed" is a denial: unreachable, a 5xx, an answer it cannot read,
// a request still waiting at the deadline, a request handed to the owner. It never answers "ask".
import { RUN_HOOK_TIMEOUT_SECONDS } from "../../contracts/run-hook.ts";
import { withDeadline } from "../../lib/http-deadline.ts";
import type { RunRegistry } from "../api.ts";
import type { Decision } from "./permission.ts";

// The numbers of the ordinary session's hook (features/factory/hooks/permission.ts POLL_INTERVAL_MS, CALL_TIMEOUT_MS): the rights request loop
// looks for new requests once a second (control/rights-request-loop.ts DEFAULT_RIGHTS_IDLE_MS), so a faster poll would only add load.
export const POLL_INTERVAL_MS = 1_000;
export const CALL_TIMEOUT_MS = 8_000;
/**
 * The answer is due this long before Claude Code kills the hook (the hook's `timeout`, RUN_HOOK_TIMEOUT_SECONDS): a killed hook makes Claude Code fall
 * back to its own rules (permission mode, --allowedTools, the user's allow rules), which can open the call, so the hook must always answer itself. Derived
 * from that timeout, never a second number: one sixth, 10 s of the 60 s. It covers what the hook's own clock cannot see (Claude Code starts its timer
 * before the process exists) and writing the answer and exiting, which take well under a second; the share keeps its proportion if the timeout changes.
 */
export const WAIT_MARGIN_MS = Math.round((RUN_HOOK_TIMEOUT_SECONDS * 1000) / 6);

export interface RegistryCheckDeps {
	readonly transport: (url: string, init: RequestInit) => Promise<Response>;
	readonly clock: { now(): number };
	readonly sleep: (milliseconds: number) => Promise<void>;
	/** When the hook process started, on `clock`: the hook's limit runs from there (node startup and loading are inside it). Absent: the start of the check. */
	readonly processStartedAt?: number;
	/** The signal that aborts a call after `milliseconds`; real timers by default. */
	readonly timeoutSignal?: (milliseconds: number) => AbortSignal;
}

export const realRegistryDeps: RegistryCheckDeps = {
	transport: (url, init) => fetch(url, init),
	clock: { now: () => Date.now() },
	sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
	// `process.uptime()` counts from the start of the process, so this is read at load time as the wall-clock moment the process began.
	processStartedAt: Date.now() - process.uptime() * 1000,
	timeoutSignal: (milliseconds) => AbortSignal.timeout(milliseconds),
};

class Unreachable extends Error {}
class Malformed extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string" && value.length > 0;

const allow = (reason: string): Decision => ({ decision: "allow", reason });
const deny = (reason: string): Decision => ({ decision: "deny", reason });

/** Asks the server about one call. `reason` is why the profile did not settle it; it goes into the request the engineer reads. */
export async function askFactory(registry: RunRegistry, call: { readonly tool: string; readonly toolInput: Record<string, unknown> }, reason: string, deps: RegistryCheckDeps = realRegistryDeps): Promise<Decision> {
	// The whole check, every call included, ends by this moment: measured from the start of the process (the hook's limit runs from there), with
	// the margin to the limit kept. A call is capped by what is left, so the last one cannot end after the deadline.
	const deadline = (deps.processStartedAt ?? deps.clock.now()) + RUN_HOOK_TIMEOUT_SECONDS * 1000 - WAIT_MARGIN_MS;
	const base = registry.apiUrl.replace(/\/+$/u, "");
	const request = async (method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
		const left = deadline - deps.clock.now();
		if (left <= 0) throw new Unreachable("no time is left to ask the factory");
		// The whole exchange, the answer's body included, runs under one deadline (lib/http-deadline.ts: every outbound call of the factory does).
		type Exchange = { status: number; body: unknown; unreadable: boolean };
		let exchange: Exchange;
		try {
			exchange = await withDeadline(deps.timeoutSignal, Math.min(CALL_TIMEOUT_MS, left), `${method} ${path}`, async (signal): Promise<Exchange> => {
				const response = await deps.transport(`${base}/${path}`, {
					method,
					headers: { Authorization: `Bearer ${registry.token}`, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
					signal,
				});
				if (response.status >= 500) return { status: response.status, body: null, unreadable: false };
				try {
					return { status: response.status, body: await response.json(), unreadable: false };
				} catch (error) {
					if (signal.aborted) throw error;
					return { status: response.status, body: null, unreadable: true };
				}
			});
		} catch {
			throw new Unreachable("the factory is unreachable");
		}
		if (exchange.status >= 500) throw new Unreachable(`the factory is unavailable (${exchange.status})`);
		if (exchange.unreadable) throw new Malformed(`the factory gave an answer that cannot be read (${exchange.status})`);
		return { status: exchange.status, body: exchange.body };
	};
	// The factory's own answer {allowed, source}: anything else is malformed and never allows. `null` is "nothing found".
	const fromCheck = (status: number, body: unknown): Decision | null => {
		if (status !== 200 || !isRecord(body) || typeof body.allowed !== "boolean" || !isString(body.source)) throw new Malformed(`the factory gave a rights answer that cannot be read (${status})`);
		if (body.allowed) {
			if (!["role", "record", "grant"].includes(body.source)) throw new Malformed("the factory allowed without a role, record or grant");
			return allow(`Allowed by the Factory (${body.source})`);
		}
		if (body.source === "refused") return deny(`Refused by the Factory: ${typeof body.reason === "string" ? body.reason : "no reason given"}`);
		if (body.source === "none") return null;
		throw new Malformed("the factory gave an unknown rights source");
	};
	const right = { action: "tool", target: { target: call.tool, conditions: { tool_input: call.toolInput } } };
	const subject = { run_id: registry.runId };
	try {
		const checked = await request("POST", "rights/check", { ...subject, ...right });
		const direct = fromCheck(checked.status, checked.body);
		if (direct !== null) return direct;
		const created = await request("POST", "rights/requests", {
			...subject,
			...right,
			reason: `A factory run calls ${call.tool}: ${reason}`,
			tried: "The run's permission hook found no right of its profile for the call and the rights check found no role, record or grant",
		});
		if (created.status === 200) {
			const answered = fromCheck(created.status, created.body);
			if (answered !== null) return answered;
			throw new Malformed("the factory answered a request with nothing found");
		}
		if (created.status !== 202 || !isRecord(created.body) || !isString(created.body.id)) throw new Malformed(`the factory gave a request answer that cannot be read (${created.status})`);
		const id = created.body.id;
		for (;;) {
			const polled = await request("GET", `rights/requests/${encodeURIComponent(id)}`);
			if (polled.status !== 200 || !isRecord(polled.body)) throw new Malformed(`the factory gave a request that cannot be read (${polled.status})`);
			const state = polled.body.state;
			if (state === "granted") return allow("Allowed by the answer to the right request");
			if (state === "refused") return deny("The right request was refused");
			// A factory run has no prompt: the owner's answer is waited for by asking again later, by the request number.
			if (state === "call_owner") return deny(`The Factory handed request ${id} to the owner; ask again by this number once the owner has answered`);
			if (state !== "open") throw new Malformed("the factory gave an unknown request state");
			if (deps.clock.now() + POLL_INTERVAL_MS >= deadline) return deny(`Request still waiting (request ${id}); ask again by this number`);
			await deps.sleep(POLL_INTERVAL_MS);
		}
	} catch (error) {
		if (error instanceof Unreachable || error instanceof Malformed) return deny(`Factory permission check: ${error.message}; denied, a factory run has no prompt`);
		return deny("Factory permission check: unexpected error; denied, a factory run has no prompt");
	}
}
