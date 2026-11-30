// Refusal codes of the decision handler, docs/agent-factory/temporal.md ("Refusal codes"). `task_closed` is written by
// the relay, never by ReadDecision or the workflow: both fail with TASK_CLOSED (an ApplicationFailure type, non-retryable)
// and the relay records the outcome; `stale_projection` and `dedupe_conflict` are written by the relay the same way, when the
// Update failed with the non-retryable StaleProjection / DedupeKeyConflict (a data conflict a repeat cannot clear). The others
// come from the handler's checks.
export const TASK_CLOSED = "TaskClosed";
export const refusalCodes = ["not_allowed_in_state", "revision_stale", "actor_not_allowed", "already_resolved", "block_kind_mismatch", "block_handled", "task_closed", "invalid_payload", "stale_projection", "dedupe_conflict"] as const;
export type RefusalCode = (typeof refusalCodes)[number];

export const isRefusalCode = (value: string): value is RefusalCode => (refusalCodes as readonly string[]).includes(value);

// A decision id that names no row: retrying cannot help, so the activity fails without retry.
export class DecisionNotFoundError extends Error {
	override readonly name = "DecisionNotFoundError";
	readonly decisionId: string;
	constructor(decisionId: string) {
		super(`decision ${decisionId} not found`);
		this.decisionId = decisionId;
	}
}
