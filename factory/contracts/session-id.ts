import { createHash } from "node:crypto";

/**
 * The session id of one Claude run: a UUID made from the execution id alone, so a retry of the start can never open a second
 * session. The Claude adapter starts `claude -p` with it (adapters/claude/launch.ts) and the server writes the same value on the run
 * row (`task_runs.session_id`, control/activities/record-run.ts), where a right that ends for a session finds the runs of that session.
 * One function, both sides: the two can never name different sessions.
 */
export function sessionIdOf(executionId: string): string {
	const hex = createHash("sha256").update(`agent-factory:${executionId}`).digest("hex");
	const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}
