import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { randomUUID } from "node:crypto";
import type { EngineerRunRole } from "../../contracts/run-roles.ts";
import { AdapterError, type AgentAdapter } from "../../adapters/api.ts";
import type { Repo } from "../../db/repo/index.ts";
import { taskRuns } from "../../db/schema/runs.ts";
import { adapterCannotRun, raiseEngineerAdapterNotice, resolveEngineerAdapterNotice } from "./engineer-notice.ts";
import { RecordRun } from "./record-run.ts";
import { engineerAvailable, rowId } from "./run-outcomes.ts";
import type { EngineerProvider } from "../engineer-selection.ts";
import { resolveEngineerPrincipal } from "../engineer-principal.ts";

// One bounded step of an engineer run, shared by the two things the chief engineer answers (D28): a right request (chief-engineer.ts)
// and a block or an agent's question (answer-block.ts). A loop step is short (the engineer's run is not), so the step never waits
// for the model: each call does one bounded piece and is repeated by its caller with the same key until the run has an answer. Every
// step is idempotent by the key: the run has an execution id derived from the key and the attempt, so a repeat never starts a second
// run; an engineer that cannot answer (unassigned, over its limit, suspended, run lost, unusable output) leaves the work open and
// tells nobody (G13, G14). The one exception is an adapter that cannot run at all: that is the owner's to fix, so it is told once
// (engineer-notice.ts) and the run stays `starting` instead of one failed run row per round.

/** `step_timeout`: the caller's per-call deadline (control/step-deadline.ts) ended a call of the step before it returned; the work stays open and the next call asks again. */
export type WaitReason = "engineer_unavailable" | "engineer_not_configured" | "run_lost" | "engineer_limit" | "run_failed" | "unusable_answer" | "adapter_error" | "step_timeout";

/** What the activities need from the worker side: the one adapter the engineer runs on, and where a run with no worktree works. */
export interface AskChiefEngineerWiring {
	readonly providerForExecution?: (executionId?: string, originalProvider?: EngineerProvider) => Promise<EngineerProvider>;
	readonly pinProviderForExecution?: (executionId: string, provider: EngineerProvider) => Promise<void>;
	/** Any model call goes through the AgentAdapter interface (adapters/api.ts); tests pass a fake that implements it. */
	readonly adapter: AgentAdapter;
	/** The model of the engineer's agent. */
	readonly model: string;
	/** `run.maxSeconds` of the settings snapshot: the runner stops the run when it passes (the time limit of the engineer too). */
	readonly maxSeconds: number;
	/** The engineer has no tools and no worktree; the adapter still needs a folder, so the caller gives an empty one per execution. */
	readonly scratchDir: (executionId: string) => string;
}

export interface EngineerRunSpec {
	/** The role of the run: what the engineer decides, and so what its answer must look like (contracts/role-answers.ts). */
	readonly role: EngineerRunRole;
	/** What the run is for, stable across calls: `ask-chief-engineer|<request>` or `answer-block|<task>|<step>`. */
	readonly key: string;
	/** The task the run belongs to (database.md: the handling task of a request, or the BLOCKED task). */
	readonly taskId: string | null;
	readonly missingTask: string;
	readonly prompt: () => Promise<string>;
	/** Aborted when the caller's deadline let this call go (control/step-deadline.ts): the call stops at its next checkpoint instead of going on to start or collect a run nobody waits for. */
	readonly signal?: AbortSignal;
}

export type EngineerRunResult =
	| { readonly kind: "waiting"; readonly reason: WaitReason }
	| { readonly kind: "pending"; readonly executionId: string }
	| {
		readonly kind: "collected";
		readonly runId: string;
		readonly agentId: string;
		/** The decision object the run's role asked for, as the adapter read it with that role's schema; the caller applies its own checks. */
		readonly decision: Readonly<Record<string, unknown>>;
		/** Ends the run row once the caller has used (or refused) the report. */
		readonly finish: (status: "finished" | "failed", errorCode?: string) => Promise<void>;
	};

type Row = typeof taskRuns.$inferSelect;
const LIVE = new Set(["created", "starting", "running", "finished"]);
const executionIdOf = (key: string, attempt: number): string => rowId(`${key}|${attempt}`);

/** The last attempt of a key (the attempts are numbered from 1 and never skip) and the number of the next one. */
const lastAttempt = async (db: PostgresJsDatabase<any>, key: string): Promise<{ last: Row | undefined; next: number }> => {
	let attempt = 1;
	let last: Row | undefined;
	for (;;) {
		const row = (await db.select().from(taskRuns).where(eq(taskRuns.executionId, executionIdOf(key, attempt))).limit(1))[0];
		if (!row) return { last, next: attempt };
		last = row;
		attempt += 1;
	}
};

/**
 * Ends the attempt of `key` that is still going as `failed`, the way an engineer failure ends it (the adapter's refusal in `runEngineer`): the run row
 * is failed with `errorCode`, the work it was for stays open and nobody is told (G13), and the next call makes a new attempt with a new execution
 * id. The run the hung call may have started is told to stop first (`cancel` is idempotent, by process identity). Returns false when no attempt is going
 * (none was made, or it has ended): nothing is written then. A finished run is never touched: its answer is the caller's to use.
 */
export const endEngineerRun = async (db: PostgresJsDatabase<any>, wiring: AskChiefEngineerWiring | undefined, key: string, errorCode: string, now: Date): Promise<boolean> => {
	const { last } = await lastAttempt(db, key);
	if (!last || !last.executionId || !["created", "starting", "running"].includes(last.status ?? "")) return false;
	await wiring?.adapter.cancel(last.executionId).catch(() => undefined);
	await RecordRun(db, { taskId: last.taskId, executionId: last.executionId, role: "chief_engineer", participant: "chief_engineer", agentId: last.agentId, attemptNumber: null, status: "failed", errorCode }, now);
	return true;
};

export const runEngineer = async (repo: Repo, db: PostgresJsDatabase<any>, wiring: AskChiefEngineerWiring | undefined, spec: EngineerRunSpec, now: Date): Promise<EngineerRunResult> => {
	// The engineer: unassigned, over its limit, suspended or not routable means the work waits and nobody is told.
	if (!wiring) return { kind: "waiting", reason: "engineer_not_configured" };
	if (!spec.taskId) throw new Error(spec.missingTask);
	const taskId = spec.taskId;

	// The last attempt is continued while it lives; after a dead one the next call makes a new attempt.
	const { last, next: attempt } = await lastAttempt(db, spec.key);
	const executionId = last && LIVE.has(last.status ?? "") ? last.executionId! : executionIdOf(spec.key, attempt);
	let run = last && last.executionId === executionId ? last : undefined;
	const originalAgent = run?.agentId ? await repo.agents.get(run.agentId) : undefined;
	const originalProvider = originalAgent?.adapterType === "claude" || originalAgent?.adapterType === "codex" ? originalAgent.adapterType : undefined;
	const provider = await wiring.providerForExecution?.(executionId, originalProvider);
	let agentId = await resolveEngineerPrincipal(repo, provider, run?.agentId);
	if (!agentId || !await engineerAvailable(repo, agentId)) return { kind: "waiting", reason: "engineer_unavailable" };
	if (!run) {
		// The database refuses an engineer run on a task that no request names and that is not BLOCKED with this handler (migration 0007).
		await db.insert(taskRuns).values({ id: randomUUID(), taskId, executionId, role: "chief_engineer", participant: "chief_engineer", agentId, status: "starting" }).onConflictDoNothing({ target: taskRuns.executionId });
		run = (await db.select().from(taskRuns).where(eq(taskRuns.executionId, executionId)).limit(1))[0]!;
	}
	// An idempotent insert may have lost to another activity. Its stored principal, never today's setting, owns this execution.
	agentId = await resolveEngineerPrincipal(repo, provider, run.agentId);
	if (!agentId || !await engineerAvailable(repo, agentId)) return { kind: "waiting", reason: "engineer_unavailable" };
	const runRow = run;
	const record = (status: "running" | "finished" | "failed" | "died" | "unclear", extra: { errorCode?: string; limitWaitSeconds?: number } = {}) =>
		RecordRun(db, { taskId: runRow.taskId, executionId, role: "chief_engineer", participant: "chief_engineer", agentId, attemptNumber: null, status, ...extra }, now);

	const adapter = wiring.adapter;
	let starting = true;
	try {
		if (provider !== undefined) await wiring.pinProviderForExecution?.(executionId, provider);
			spec.signal?.throwIfAborted();
		await adapter.start({ executionId, role: spec.role, agentId, worktreePath: wiring.scratchDir(executionId), prompt: await spec.prompt(), model: wiring.model, rights: [], maxSeconds: wiring.maxSeconds });
		starting = false;
			spec.signal?.throwIfAborted();
		// The adapter ran: an outage notice of an earlier refusal is over.
		await resolveEngineerAdapterNotice(db, now);
		const status = await adapter.getStatus(executionId);
		if (status.state === "starting" || status.state === "running") {
			await record("running");
			return { kind: "pending", executionId };
		}
		if (status.state === "lost") {
			await record("died", { errorCode: "run_lost" });
			return { kind: "waiting", reason: "run_lost" };
		}
		spec.signal?.throwIfAborted();
			const outcome = (await adapter.collectResult(executionId)).outcome;
		// The run has ended. The provider's leftovers go (never a worktree; a repeat is harmless) except for a decision: its leftovers are what a
			// repeated call collects the same report from, so they stay until the caller has used the answer (`finish` below). Removed earlier, a failed
			// write of the answer would make the next call launch a new, paid run for a request the first run had already decided.
		if (outcome.status !== "decision") await adapter.cleanup(executionId).catch(() => undefined);
		if (outcome.status === "limit") {
			await record("failed", { errorCode: "limit", ...(outcome.waitSeconds === null ? {} : { limitWaitSeconds: outcome.waitSeconds }) });
			return { kind: "waiting", reason: "engineer_limit" };
		}
		// The engineer's final message did not hold the decision its role asked for: an unusable answer, the same as one code refuses.
		if (outcome.status === "schemaFinding") {
			await record("failed", { errorCode: "unusable_answer" });
			return { kind: "waiting", reason: "unusable_answer" };
		}
		if (outcome.status !== "decision") {
			await record(outcome.status === "unclear" ? "unclear" : "died", { errorCode: outcome.status });
			return { kind: "waiting", reason: "run_failed" };
		}
		return {
			kind: "collected", runId: runRow.id, agentId, decision: outcome.decision,
			finish: async (status, errorCode) => {
					await record(status, errorCode === undefined ? {} : { errorCode });
					await adapter.cleanup(executionId).catch(() => undefined);
				},
		};
	} catch (error) {
		if (!(error instanceof AdapterError)) throw error;
		// An adapter that refuses to start for a reason that repeating will not change is the owner's to fix: the owner is told once
		// (engineer-notice.ts) instead of the work waiting silently. The run stays `starting` and is started again with the same execution id
		// by the next call, so a refusal that lasts for hours makes one run row, not one every round.
		if (starting && adapterCannotRun(error.code)) {
			await raiseEngineerAdapterNotice(db, now);
			return { kind: "waiting", reason: "adapter_error" };
		}
		await record("failed", { errorCode: error.code });
		return { kind: "waiting", reason: "adapter_error" };
	}
};
