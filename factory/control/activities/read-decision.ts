import { ApplicationFailure } from "@temporalio/activity";
import type { Repo } from "../../db/repo/index.ts";
import { DecisionNotFoundError, TASK_CLOSED, isRefusalCode, type RefusalCode } from "./refusal.ts";

export interface ReadDecisionInput {
	decisionId: string;
}

export interface ReadDecisionResult {
	decisionId: string;
	// The columns are nullable in the schema type; the physical check keeps them set on real rows.
	taskId: string | null;
	kind: string | null;
	deliveryState: string | null;
	taskStatus: string | null;
	currentRevision: number | null;
	// Who decided (null: the chief engineer) and what the decision carries; the workflow checks block_kind_mismatch and
	// block_handled again against its own memory, which is newer than the row.
	actorId: string | null;
	payload: unknown;
	// The revision the actor saw (kinds in `revisionKinds`); the workflow compares it with its own, newer revision.
	revisionNumber: number | null;
	// The first refusal the handler's checks find, or null when the decision may be applied. `task_closed` is never a
	// value here: a final or missing task fails the activity with TASK_CLOSED (the relay owns that outcome).
	refusal: Exclude<RefusalCode, "task_closed"> | null;
	// Set when the decision's effect is already committed: the event `decision:<id>` exists (D28: a repeat of a decision returns its stored
	// result). Then `refusal` is null whatever the rows say now, because the rows are the effect's own result, and the workflow only
	// records the outcome and rebuilds its memory.
	applied: { from: string; to: string } | null;
}

// Kinds that carry the revision the deciding actor saw (temporal.md: approve, reject, request_changes, resolve_block,
// revise_requirements).
const revisionKinds: ReadonlySet<string> = new Set(["approve", "reject", "request_changes", "resolve_block", "revise_requirements"]);
// States in which a kind applies at all among the kinds with one fixed state (decision matrix in temporal.md).
const onlyIn: Readonly<Record<string, string>> = { approve: "AWAITING_APPROVAL", reject: "AWAITING_APPROVAL", request_changes: "AWAITING_APPROVAL", resolve_block: "BLOCKED" };
const finalStates: ReadonlySet<string> = new Set(["ACCEPTED", "REJECTED", "CANCELLED", "FAILED"]);
// PAUSED: only these apply, everything else is refused not_allowed_in_state (D22).
const pausedAllows: ReadonlySet<string> = new Set(["resume", "cancel", "add_feedback", "revise_requirements"]);

// The decision's event key (workflows/task.ts handle): its presence is the proof that the effect was committed.
const eventKeyOf = (decisionId: string): string => `decision:${decisionId}`;

const appliedOf = (payload: unknown): { from: string; to: string } | null => {
	const { from, to } = (payload ?? {}) as { from?: unknown; to?: unknown };
	return typeof from === "string" && typeof to === "string" ? { from, to } : null;
};

// Pure read: it changes nothing. A decision the workflow already applied (its event is stored) answers with that result before any check of
// the rows, which the effect itself changed (D28: the check and the effect are not one step, so a replay must not re-check against the effect).
export const ReadDecision = async (repo: Pick<Repo, "decisions" | "tasks" | "owners" | "taskEvents">, input: ReadDecisionInput): Promise<ReadDecisionResult> => {
	const decision = await repo.decisions.get(input.decisionId);
	if (!decision) throw new DecisionNotFoundError(input.decisionId);
	const task = decision.taskId === null ? undefined : await repo.tasks.get(decision.taskId, { includeDeleted: true });
	const kind = decision.kind ?? "";
	const base = { decisionId: decision.id, taskId: decision.taskId, kind: decision.kind, deliveryState: decision.deliveryState, taskStatus: task?.status ?? null, currentRevision: task?.currentRevision ?? null, actorId: decision.actorId, payload: decision.payload, revisionNumber: decision.revisionNumber, applied: null };
	const refuse = (refusal: Exclude<RefusalCode, "task_closed">): ReadDecisionResult => ({ ...base, refusal });
	const event = decision.taskId === null ? undefined : await repo.taskEvents.byDedupeKey(decision.taskId, eventKeyOf(decision.id));
	const applied = event === undefined ? null : appliedOf(event.payload);
	if (applied !== null) return { ...base, refusal: null, applied };
	if (decision.deliveryState === "applied") return refuse("already_resolved");
	// A refused decision returns the refusal it was recorded with (first outcome wins), not a new code.
	if (decision.deliveryState === "refused") {
		const stored = decision.refusalReason;
		return refuse(stored !== null && isRefusalCode(stored) && stored !== "task_closed" ? stored : "already_resolved");
	}
	// task_closed belongs to the relay (temporal.md): a task that is gone or final has no workflow to answer, so the
	// workflow side never writes it. Non-retryable: the rows do not come back.
	if (!task) throw ApplicationFailure.nonRetryable(`task of decision ${decision.id} is gone`, TASK_CLOSED);

	// Actor: an owner must be active; the chief engineer may only resolve a block that it handles.
	if (decision.actorId !== null) {
		if (!(await repo.owners.activeById(decision.actorId))) return refuse("actor_not_allowed");
	} else if (kind !== "resolve_block") return refuse("actor_not_allowed");
	else if (task.blockHandler !== "chief_engineer") return refuse("block_handled");

	if (finalStates.has(task.status ?? "")) throw ApplicationFailure.nonRetryable(`task ${decision.taskId} is ${task.status}`, TASK_CLOSED);
	const required = onlyIn[kind];
	if (required !== undefined && task.status !== required) return refuse("not_allowed_in_state");
	if (task.status === "PAUSED" && !pausedAllows.has(kind)) return refuse("not_allowed_in_state");
	if (kind === "resolve_block") {
		const payload = decision.payload as { block_kind?: unknown } | null;
		if (typeof payload?.block_kind === "string" && payload.block_kind !== task.blockKind) return refuse("block_kind_mismatch");
	}
	if (revisionKinds.has(kind) && decision.revisionNumber !== task.currentRevision) return refuse("revision_stale");
	return { ...base, refusal: null };
};
