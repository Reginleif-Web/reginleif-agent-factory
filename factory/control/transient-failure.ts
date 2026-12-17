// What a failed call of the Control Worker says about its outcome (temporal.md "Retry limit").
//
// The class: a delivery whose outcome is unknown (the call ran out its deadline, the connection broke, the receiver is down) tells nothing about
// the thing delivered, so it must never be counted against a limit that ends the work as failed: a long outage would turn an owner's decision
// into a failure. Only a definite answer of the receiver (a refusal, a failed workflow, a missing workflow) counts.
//
// Errors are matched by name and code, so this module needs no SDK or driver import (the same way outbox-relay.ts matches an Update refusal).
import { isStepTimeout } from "./step-deadline.ts";

// gRPC status codes of the Temporal client (`ServiceError.code`) that mean "no answer": CANCELLED, UNKNOWN, DEADLINE_EXCEEDED, RESOURCE_EXHAUSTED, ABORTED, INTERNAL, UNAVAILABLE.
const GRPC_NO_ANSWER: ReadonlySet<number> = new Set([1, 2, 4, 8, 10, 13, 14]);
// Node socket errors and the connection errors of postgres.js.
const NETWORK_CODES: ReadonlySet<string> = new Set([
	"ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH",
	"CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED", "CONNECT_TIMEOUT",
]);
// SQLSTATE classes of a database that cannot answer now: 08 connection exception, 53 insufficient resources, 57 operator intervention (shutdown), 58 system error.
const SQLSTATE_NO_ANSWER = /^(08|53|57|58)/;
// Longest `cause` chain looked through (drizzle and the SDK wrap one error in another).
const MAX_CAUSE_DEPTH = 6;

const isTransientLink = (error: unknown): boolean => {
	if (isStepTimeout(error)) return true;
	const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
	// A Temporal timeout (an activity of a machine order ran out its S or C): the machine did not answer in time.
	if (name === "TimeoutFailure") return true;
	if (name === "ServiceError" && typeof code === "number") return GRPC_NO_ANSWER.has(code);
	if (typeof code === "string") return NETWORK_CODES.has(code) || SQLSTATE_NO_ANSWER.test(code);
	return false;
};

/** True when the call's outcome is unknown or the receiver was unreachable: a failure to retry with backoff, never to count toward a failure limit. */
export const isTransientFailure = (error: unknown): boolean => {
	let current: unknown = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== null && current !== undefined; depth += 1) {
		if (isTransientLink(current)) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
};
