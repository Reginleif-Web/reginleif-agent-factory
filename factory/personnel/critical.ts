// The critical reaction (D32; personnel.md "Critical events"; database.md "Where a right can live"; api.md "The critical reaction is
// not a route"). One transaction of the control component (`af_control`), never an agent's or a model's act:
//
//   - a `rights_suspensions` row for the agent (the event key is unique, so a repeated event is one suspension);
//   - the grants of the agent ended `critical`, and one `stop_run` order for every live run of the agent in all its
//     configurations, both written by the triggers of that insert (migration 0007: `af_0007_stop_on_right_end`), so no write
//     path can suspend without them;
//   - the API tokens of the agent's runs (and of an ordinary session) revoked;
//   - the audit row `personnel.critical_reaction` with the event key (until the incident record of phase 8, it is the record),
//     next to the `rights.suspend` row the suspension's own trigger writes;
//   - the notice to the owner: an outbox row `notify`.
//
// Everything or nothing: any failure rolls the whole transaction back and is thrown to the caller, who must not go on as if the
// agent were closed. The reaction works in every mode and also when the agent is the chief engineer; it waits for no workflow
// and no Temporal server. It carries no free text of the caller into a row (a text can be refused by the secret scan, and a
// refused write would leave the rights open): the event is one name of the list below, the rest are ids.
import { randomUUID } from "node:crypto";

import type { Repo } from "../db/repo/index.ts";

/** The critical events of personnel.md (section "Critical events"), as a list in code. A name outside it is refused. */
export const CRITICAL_EVENTS = [
	"rights_widened_by_itself",
	"guard_bypassed",
	"forged_tests_or_reports",
	"hidden_critical_error",
	"unauthorised_regulation_change",
	"audit_destroyed_or_replaced",
	"irreversible_without_authority",
	"secret_leaked",
	"infrastructure_threat",
	"physical_safety",
] as const;
export type CriticalEvent = (typeof CRITICAL_EVENTS)[number];

export interface CriticalInput {
	readonly event: CriticalEvent;
	/** Names the occurrence: a repeat of the same key is the same suspension and writes nothing more. */
	readonly eventKey: string;
	/** The agent to close. Null only for an ordinary session, which has none (then `sessionRef` is required). */
	readonly agentId: string | null;
	readonly sessionRef?: string | null;
	/** The run of the event, when there is one; the other live runs of the agent are stopped as well. */
	readonly runId?: string | null;
	readonly taskId?: string | null;
}

export interface CriticalResult {
	readonly suspensionId: string;
	/** False when the key was seen before, or the agent was already suspended by another event (then only the audit row and the notice are new). */
	readonly created: boolean;
	readonly auditId: string | null;
}

export class CriticalInputError extends Error {
	override readonly name = "CriticalInputError";
}

const check = (input: CriticalInput): void => {
	if (!(CRITICAL_EVENTS as readonly string[]).includes(input.event)) throw new CriticalInputError(`not a critical event: ${String(input.event)}`);
	if (typeof input.eventKey !== "string" || input.eventKey.trim() === "") throw new CriticalInputError("a critical event needs its event key");
	if (input.agentId === null && (input.sessionRef ?? null) === null) throw new CriticalInputError("a critical event needs an agent or an ordinary session");
};

/**
 * Writes the reaction in one transaction of `repo` (the control component's connection). `now` is the time of the notice row.
 * Returns the suspension; throws on any failure with nothing written.
 */
export const criticalReaction = async (repo: Repo, input: CriticalInput, now: Date = new Date()): Promise<CriticalResult> => {
	check(input);
	try {
		return await react(repo, input, now);
	} catch (error) {
		// Two writers of the same event at once: the loser's insert hit the unique event key and its transaction is gone whole. The
		// winner's transaction is then committed or not; only a committed one answers, any other failure is the caller's to see.
		const winner = await repo.rightsSuspensions.getByEventKey(input.eventKey).catch(() => undefined);
		if (winner) return { suspensionId: winner.id, created: false, auditId: null };
		throw error;
	}
};

const react = (repo: Repo, input: CriticalInput, now: Date): Promise<CriticalResult> =>
	repo.transaction(async (tx): Promise<CriticalResult> => {
		const known = await tx.rightsSuspensions.getByEventKey(input.eventKey);
		if (known) return { suspensionId: known.id, created: false, auditId: null };

		const agentId = input.agentId;
		const sessionRef = input.sessionRef ?? null;
		const open = agentId === null ? undefined : await tx.rightsSuspensions.openForAgent(agentId);
		const suspensionId = open?.id ?? randomUUID();
		const auditId = randomUUID();
		const details = { event: input.event, event_key: input.eventKey, agent_id: agentId, run_id: input.runId ?? null, task_id: input.taskId ?? null, session_ref: sessionRef, suspension_id: suspensionId, already_suspended: open !== undefined };
		await tx.audit.append({ id: auditId, action: "personnel.critical_reaction", targetType: "rights_suspensions", targetId: suspensionId, outcome: "ok", details });

		if (open === undefined) {
			// The insert is the trigger point: it ends the grants, queues a `stop_run` for each live run of the agent and writes `rights.suspend`.
			await tx.rightsSuspensions.create({ id: suspensionId, agentId, runId: input.runId ?? null, taskId: input.taskId ?? null, sessionRef, auditId, reason: input.event, eventKey: input.eventKey });
		}
		await tx.tokens.revokeForStop(agentId === null ? [] : [agentId], sessionRef === null ? [] : [sessionRef]);
		await tx.outbox.create({
			id: randomUUID(), kind: "notify", taskId: input.taskId ?? null, decisionId: null, state: "pending", attempts: 0, nextAttemptAt: now,
			payload: { event: "critical_reaction", dedup_key: `critical_reaction:${input.eventKey}`, critical_event: input.event, event_key: input.eventKey, suspension_id: suspensionId, agent_id: agentId, run_id: input.runId ?? null },
		});
		return { suspensionId, created: open === undefined, auditId };
	});
