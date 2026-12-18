// Outbox relay (temporal.md: "a loop in the Control Worker process, not a workflow"). It leases `pending` outbox rows and routes
// each by kind to Temporal (through WorkflowClient) or to an injected effect. Delivery is at least once; one effect comes from
// stable ids: `start_workflow` is refused by the server for a second start, a decision Update carries the decision id (which is
// 1:1 with the row's outbox id) and is deduped by Temporal and by the workflow's `handled` set.
import { randomUUID } from "node:crypto";
import type { notificationRepo } from "../db/repo/client.ts";
import type { OutboxRepository, DecisionRepository } from "../db/repo/decisions.ts";
import type { SettingsReader } from "../db/repo/settings.ts";
import type { TaskRepository } from "../db/repo/tasks.ts";
import type { WorkerRepository } from "../db/repo/workers.ts";
import { readNotifyOrder, type NotifyEvent } from "./notify-effect.ts";
import { withDeadline, type DeadlineTimer } from "./step-deadline.ts";
import { isTransientFailure } from "./transient-failure.ts";
import type { WorkflowClient } from "./workflow-client.ts";

export const RELAY_SETTING_KEYS = ["relay.leaseSeconds", "relay.retrySeconds", "relay.maxAttempts", "relay.retryMaxSeconds"] as const;
// Chosen, not measured: a lease must outlast one Update round trip to a healthy workflow (an Update is a few activities long),
// and a relay that died is taken over after at most this long. It is also the deadline of one Temporal call of a delivery (a call that
// outlasts it is released and tried again without counting, `bounded` below); an effect that legitimately takes longer (a stop order's wait) is covered by the lease heartbeat.
export const DEFAULT_LEASE_SECONDS = 60;
// Chosen, not measured: delay before the first retry of a failed delivery (Temporal down, workflow not there yet); the looks of the
// sent sweep at a `sent` row whose effect is not visible yet start at this delay and grow like the retries, up to the same limit.
export const DEFAULT_RETRY_SECONDS = 30;
// Chosen, not measured: deliveries (claims) a row gets before it ends `failed` and the owner is told. With the base delay and the
// growth below the eight tries span 30+60+120+240+480+600+600 s, about 35 minutes: past a Temporal restart or a deploy, short of
// a day-long outage the owner should hear about.
export const DEFAULT_MAX_ATTEMPTS = 8;
// Chosen, not measured: the retry delay stops growing here (10 minutes), so a recovered Temporal is found again within one cap.
export const DEFAULT_RETRY_MAX_SECONDS = 600;
// Chosen: each failed attempt waits twice as long as the one before (classic exponential backoff), up to the cap above.
const BACKOFF_FACTOR = 2;
// Chosen: a row that fails transiently (outcome unknown, never counted) this many times as often as a counted failure is allowed (`relay.maxAttempts` tries) without
// a break is stuck, not unlucky: with the defaults 3 x 8 = 24 tries, about 3.7 hours of backoff (30+60+120+240+480 s, then 600 s each). The owner is told once.
const TRANSIENT_NOTICE_FACTOR = 3;

/** Consecutive transient failures of one row after which the owner is told and, for an order to a machine that is gone, the row ends (temporal.md "Unknown outcome is never counted"). Derived from `relay.maxAttempts`. */
export const transientNoticeLimit = (settings: Pick<RelaySettings, "maxAttempts">): number => settings.maxAttempts * TRANSIENT_NOTICE_FACTOR;

// Worker statuses (`workers.status`) of a machine that answers nothing: silent past `liveness.silenceSeconds` (the liveness schedule marked it), or switched off.
const MACHINE_GONE_STATUSES: ReadonlySet<string> = new Set(["offline", "disabled"]);
// Chosen: rows leased per round; one relay delivers them one by one in `seq` order.
export const DEFAULT_BATCH = 10;
// Chosen: the lease is extended three times per lease length, so one missed beat does not lose it.
const HEARTBEATS_PER_LEASE = 3;
// States with no way out in `taskTransitions` (contracts/states.ts); temporal.md: such a task never starts again.
const FINAL_TASK_STATES: ReadonlySet<string> = new Set(["ACCEPTED", "REJECTED", "CANCELLED", "FAILED"]);

export interface RelaySettings { readonly leaseSeconds: number; readonly retrySeconds: number; readonly maxAttempts: number; readonly retryMaxSeconds: number }

/** Seconds before the retry that follows the `attempts`-th failed delivery: base * 2^(attempts-1), never above the cap. */
export const retryDelaySeconds = (attempts: number, settings: Pick<RelaySettings, "retrySeconds" | "retryMaxSeconds">): number =>
	Math.min(settings.retryMaxSeconds, settings.retrySeconds * BACKOFF_FACTOR ** Math.max(0, attempts - 1));

const positiveInteger = (key: string, value: unknown, fallback: number): number => {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error(`setting ${key} must be a positive integer`);
	return value;
};

export const loadRelaySettings = async (settings: SettingsReader): Promise<RelaySettings> => {
	const snapshot = await settings.snapshot(RELAY_SETTING_KEYS);
	return {
		leaseSeconds: positiveInteger("relay.leaseSeconds", snapshot["relay.leaseSeconds"], DEFAULT_LEASE_SECONDS),
		retrySeconds: positiveInteger("relay.retrySeconds", snapshot["relay.retrySeconds"], DEFAULT_RETRY_SECONDS),
		maxAttempts: positiveInteger("relay.maxAttempts", snapshot["relay.maxAttempts"], DEFAULT_MAX_ATTEMPTS),
		retryMaxSeconds: positiveInteger("relay.retryMaxSeconds", snapshot["relay.retryMaxSeconds"], DEFAULT_RETRY_MAX_SECONDS),
	};
};

/**
 * How an outbox kind is completed (temporal.md "Sent and done"):
 *  - `local`: the effect happens in this process or in PostgreSQL when the handler returns (a Signal sent, a notice written), so the
 *    row ends `done` at once;
 *  - `remote`: the result is on another machine or in a workflow. The handler returning only means "sent": the row ends `sent` and
 *    stays in the relay's working set until the sweep sees the recorded terminal answer in PostgreSQL (`effectVisible` below).
 * Every kind of the `outbox_kind` check declares one; tests/outbox-completion.test.ts compares the keys with the check itself, so a
 * new kind cannot be added without choosing.
 */
export type EffectCompletion = "local" | "remote";
export const OUTBOX_COMPLETION = {
	start_workflow: "remote",
	deliver_decision: "remote",
	wake: "local",
	notify: "local",
	stop_run: "remote",
	cleanup: "remote",
} as const satisfies Record<string, EffectCompletion>;
export type OutboxKind = keyof typeof OUTBOX_COMPLETION;
const completionOf = (kind: string | null | undefined): EffectCompletion | undefined => (Object.hasOwn(OUTBOX_COMPLETION, kind ?? "") ? OUTBOX_COMPLETION[kind as OutboxKind] : undefined);

/** `stop_run` and `cleanup` are carried out by activities (StopExecution, CleanupWorkspace) that the effects send through Temporal; the relay only calls the effects. */
export interface RelayEffects {
	/** `row` is the outbox row of the order: its id names the order for the worker's confirmation, its age decides the bypass (stop-run-effect.ts). */
	readonly stopRun: (payload: Record<string, unknown>, row: { readonly id: string; readonly createdAt: Date | null }) => Promise<void>;
	/** `row.id` names the order: it keys the workflow that runs CleanupWorkspace, so a repeated delivery runs the activity once. */
	readonly cleanup: (payload: Record<string, unknown>, row: { readonly id: string; readonly createdAt: Date | null }) => Promise<void>;
}

export interface RelayRepo {
	readonly outbox: OutboxRepository;
	/** `worktreesUnanswered`: the answer of a `cleanup` order is the state it leaves its worktrees in. */
	readonly tasks: Pick<TaskRepository, "get" | "worktreesUnanswered" | "cleanupWorktrees">;
	/** `confirmedStop`: the audit row that is the one answer of a `stop_run` order. */
	readonly workers: Pick<WorkerRepository, "confirmedStop" | "workerOfExecution" | "get">;
	readonly decisions: Pick<DecisionRepository, "get" | "updateDelivery">;
	/** The owner is told once per stuck row (`notifications_open_dedup`). */
	readonly notifications: Pick<ReturnType<typeof notificationRepo>, "create">;
	readonly settings: SettingsReader;
}

export interface RelayTimers {
	/** Calls `fn` every `ms` until the returned function is called. */
	readonly every: (ms: number, fn: () => void) => () => void;
	readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const realTimers: RelayTimers = {
	every: (ms, fn) => { const handle = setInterval(fn, ms); return () => clearInterval(handle); },
	sleep: (ms, signal) => new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const handle = setTimeout(done, ms);
		function done() { clearTimeout(handle); signal?.removeEventListener("abort", done); resolve(); }
		signal?.addEventListener("abort", done, { once: true });
	}),
};

export interface RelayOptions {
	readonly repo: RelayRepo;
	readonly workflows: WorkflowClient;
	readonly effects?: RelayEffects;
	/** Names this relay in `lease_owner`; unique per relay process. */
	readonly owner: string;
	readonly timers?: RelayTimers;
	/** The timer of the deadline of each Temporal call (step-deadline.ts); tests pass a fake one. */
	readonly deadlines?: DeadlineTimer;
	readonly clock?: () => Date;
	readonly batch?: number;
	/** Where `run` reports a round that failed (`error` is null for the recovery line); defaults to the console. */
	readonly log?: (message: string, error: unknown) => void;
}

export type RowOutcome = "sent" | "done" | "failed" | "released" | "lost";
/** `confirmed`: `sent` rows the sweep of this round closed to `done` because PostgreSQL shows their effect. */
export interface PressResult { readonly claimed: number; readonly confirmed: number; readonly rows: readonly { readonly id: string; readonly kind: string; readonly outcome: RowOutcome }[] }

type Row = Awaited<ReturnType<OutboxRepository["claim"]>>[number];
// What a handler asks for; the relay then writes it only if the lease is still this relay's.
type Verdict = { readonly end: "sent" | "done" } | { readonly end: "failed"; readonly error: string };

const errorText = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 1000);
const isNotFound = (error: unknown): boolean => (error as { name?: string } | null)?.name === "WorkflowNotFoundError";
// drizzle wraps a driver error in its own: the SQLSTATE sits on the error or on its cause.
const isUniqueViolation = (error: unknown): boolean => [error, (error as { cause?: unknown } | null)?.cause].some((e) => (e as { code?: string } | null)?.code === "23505");

/**
 * The refusal code of an Update that failed with a data conflict the workflow does not retry: `StaleProjection` (the task row moved
 * away from what the decision was decided against) or `DedupeKeyConflict` (an event key already holds other content). The SDK
 * wraps the workflow's ApplicationFailure in WorkflowUpdateFailedError (`cause`); both are matched by name, so the relay needs no SDK import.
 */
export const dataConflictRefusal = (error: unknown): "stale_projection" | "dedupe_conflict" | "not_allowed_in_state" | undefined => {
	if ((error as { name?: string } | null)?.name !== "WorkflowUpdateFailedError") return undefined;
	switch ((error as { cause?: { type?: string } }).cause?.type) {
		case "StaleProjection": return "stale_projection";
		case "DedupeKeyConflict": return "dedupe_conflict";
		// An approval of a task with no passing, independent review of its latest round: the owner's accept is refused, the state does not allow it.
		case "ApprovalEvidenceMissing": return "not_allowed_in_state";
		default: return undefined;
	}
};

// The states a decision is still waiting for its outcome in; the relay's write of a refusal is conditional on them (the first outcome wins).
const UNRESOLVED = ["recorded", "delivering"] as const;

export const createOutboxRelay = (options: RelayOptions) => {
	const { repo, workflows, effects, owner } = options;
	const timers = options.timers ?? realTimers;
	const clock = options.clock ?? (() => new Date());
	const batch = options.batch ?? DEFAULT_BATCH;
	const log = options.log ?? ((message: string, error: unknown) => { if (error === null) console.log(message); else console.error(message); });

	// A call to Temporal (start, Update, Signal) has no deadline of its own: the SDK waits as long as the server does, and a workflow that never answers
	// an Update would hold this relay, one row after the other, forever, while the heartbeat keeps the row's lease. So each call ends after one lease
	// (`relay.leaseSeconds`): a call that outlasts the time its row is leased for is stuck, not slow. The row is then released with the retry delay like any
	// failed delivery, but its claim is given back (the outcome is unknown, so it is not counted against `relay.maxAttempts`, isTransientFailure); the repeat is
	// the same Update id, workflow id or Signal, so it meets what the first did.
	// The orders to a machine (`effects`) are bounded where they are made, by the activity's own timeouts (machine-orders.ts).
	const bounded = <T>(settings: RelaySettings, what: string, call: () => Promise<T>): Promise<T> =>
		withDeadline(call, settings.leaseSeconds, `outbox relay ${what}`, options.deadlines);

		// Consecutive transient failures per row, for the backoff only (the row's `attempts` is refunded, so it cannot grow the delay). Kept in this process: a
		// restart starts the backoff again from the base delay, which only retries sooner. Dropped at the row's first outcome that is not transient.
		const transientStreak = new Map<string, number>();
		// Rows whose long streak the owner was already told of (this process; the dedup key of the notice keeps a restart from telling twice while it is open).
		const transientNoticed = new Set<string>();

	// Writes the refusal of a decision whose task is closed, unless the workflow already resolved it: a row delivered again after
	// an Update that ended the workflow must keep its `applied` outcome.
	const refuseClosed = async (decisionId: string): Promise<void> => {
		const decision = await repo.decisions.get(decisionId);
		if (!decision || decision.deliveryState === "applied" || decision.deliveryState === "refused") return;
		await repo.decisions.updateDelivery(decisionId, { deliveryState: "refused", refusalReason: "task_closed", resolvedAt: clock() }, UNRESOLVED);
	};

	// One open notice per dedup key (`notifications_open_dedup`): the unique violation of a second insert only means "already raised".
	const notice = async (taskId: string | null, eventType: "retry_limit_exceeded" | "decision_refused" | NotifyEvent, dedupKey: string): Promise<void> => {
		const at = clock();
		try {
			await repo.notifications.create({ id: randomUUID(), taskId, eventType, state: "open", dedupKey, occurrences: 1, firstRaisedAt: at, lastRaisedAt: at });
		} catch (error) {
			if (!isUniqueViolation(error)) throw error;
		}
	};

	const startWorkflow = async (row: Row, settings: RelaySettings): Promise<Verdict> => {
		const task = row.taskId ? await repo.tasks.get(row.taskId, { includeDeleted: true }) : undefined;
		if (!task) return { end: "failed", error: "task_missing" };
		// PostgreSQL decides: a final task, or one whose workflow already ran, is never started again (temporal.md:21-22).
		if (FINAL_TASK_STATES.has(task.status ?? "") || task.status !== "CREATED" || task.workflowRunId) return { end: "done" };
		await bounded(settings, "startTask", () => workflows.startTask(task.id));
		return { end: "sent" };
	};

	const deliverDecision = async (row: Row, settings: RelaySettings): Promise<Verdict> => {
		if (!row.decisionId || !row.taskId) return { end: "failed", error: "deliver_decision row without decision or task" };
		const decision = await repo.decisions.get(row.decisionId);
		if (!decision) return { end: "failed", error: "decision_missing" };
		if (decision.kind === "physical_decision") return { end: "failed", error: "physical_decision is never an Update" };
		const task = await repo.tasks.get(row.taskId, { includeDeleted: true });
		if (!task) return { end: "failed", error: "task_missing" };
		if (FINAL_TASK_STATES.has(task.status ?? "")) {
			await refuseClosed(decision.id);
			return { end: "done" };
		}
		// Conditional on the state the row was read in: a null means the workflow resolved the decision since the read, which is fine, the
		// Update is still sent and returns the stored outcome (the relay never moves a decision back to `delivering`).
		if (decision.deliveryState === "recorded") await repo.decisions.updateDelivery(decision.id, { deliveryState: "delivering", deliveredAt: clock() }, ["recorded"]);
		try {
			await bounded(settings, "sendDecision", () => workflows.sendDecision(task.id, decision.kind!, decision.id));
		} catch (error) {
			// An Update the workflow ended in a non-retryable data conflict (temporal.md "Refusal codes"): a repeat reads the same rows and
			// fails the same way, so it is neither a delivery failure to retry (it would burn relay.maxAttempts and end `failed`, holding
			// back the task's later rows) nor an `applied` outcome. The decision is resolved as refused, the owner is told, the row is done.
			const code = dataConflictRefusal(error);
			if (!code) throw error;
			await notice(task.id, "decision_refused", `decision-refused:${decision.id}`);
			await repo.decisions.updateDelivery(decision.id, { deliveryState: "refused", refusalReason: code, resolvedAt: clock() }, UNRESOLVED);
			return { end: "done" };
		}
		return { end: "sent" };
	};

	const wake = async (row: Row, settings: RelaySettings): Promise<Verdict> => {
		if (!row.taskId) return { end: "failed", error: "wake row without task" };
		try {
			await bounded(settings, "wake", () => workflows.wake(row.taskId!));
		} catch (error) {
			if (!isNotFound(error)) throw error;
			// No workflow to wake (not started or already closed): the wake-up is true in PostgreSQL and needs no delivery.
			return { end: "done" };
		}
		// A Signal has no state PostgreSQL could confirm: once sent it is final (database.md: `done` = effect delivered).
		return { end: "done" };
	};

	const effect = (name: keyof RelayEffects) => async (row: Row): Promise<Verdict> => {
		const handler = effects?.[name];
		if (!handler) throw new Error(`no ${name} handler configured`);
		await handler({ ...((row.payload as Record<string, unknown> | null) ?? {}), taskId: row.taskId }, { id: row.id!, createdAt: row.createdAt ?? null });
		// The handler returning is not the machine's answer: a `remote` kind ends `sent`, and the sweep closes it on the recorded answer.
		return { end: completionOf(row.kind) === "remote" ? "sent" : "done" };
	};

	// An emergency action the factory took (critical reaction, stop-all) reaches the owner as a notice; the notifier reads `notifications`
	// itself. The notice is the effect: a repeated delivery meets the open dedup key and writes nothing more.
	const notify = async (row: Row): Promise<Verdict> => {
		const order = readNotifyOrder(row.payload);
		if (typeof order === "string") return { end: "failed", error: order };
		await notice(row.taskId, order.eventType, order.dedupKey);
		return { end: "done" };
	};

	const route = async (row: Row, settings: RelaySettings): Promise<Verdict> => {
		switch (row.kind) {
			case "start_workflow": return startWorkflow(row, settings);
			case "deliver_decision": return deliverDecision(row, settings);
			case "wake": return wake(row, settings);
			case "stop_run": return effect("stopRun")(row);
			case "cleanup": return effect("cleanup")(row);
			case "notify": return notify(row);
			default: return { end: "failed", error: `unknown kind ${String(row.kind)}` };
		}
	};

	// temporal.md "Retry limit": a row that cannot be delivered ends `failed`, and the owner is told once (dedup key per row). The
	// notification comes first: a crash between the two leaves the row `pending`, its next try ends here again, and the second
	// insert is the unique violation of `notifications_open_dedup`, which only means "already raised".
	const raise = (row: Row): Promise<void> => notice(row.taskId, "retry_limit_exceeded", `outbox-failed:${row.id}`);

	const fail = async (row: Row, error: string, settings: RelaySettings): Promise<RowOutcome> => {
		try {
			await raise(row);
		} catch (notifyError) {
			// The owner could not be told: keep the row pending so the next try ends here again, rather than failing it unseen.
			return (await repo.outbox.release(row.id!, owner, errorText(notifyError), retryDelaySeconds(row.attempts ?? 1, settings))) ? "released" : "lost";
		}
		return (await repo.outbox.markFailed(row.id!, owner, error)) ? "failed" : "lost";
	};

	// Is the machine an order (`stop_run`, `cleanup`) is for gone: every worker that holds what the order is about is offline or disabled? Read from PostgreSQL only;
		// a row of another kind, an order with no worker on record, or a read that fails is not "gone" (the order is tried again, never ended on a guess).
		const machineGone = async (row: Row): Promise<boolean> => {
			try {
				const payload = (row.payload as Record<string, unknown> | null) ?? {};
				let workerIds: string[] = [];
				if (row.kind === "stop_run") {
					const worker = typeof payload.execution_id === "string" ? await repo.workers.workerOfExecution(payload.execution_id) : undefined;
					workerIds = worker === undefined ? [] : [worker];
				} else if (row.kind === "cleanup") {
					const taskId = payload.task_id ?? payload.taskId ?? row.taskId;
					workerIds = typeof taskId === "string" ? [...new Set((await repo.tasks.cleanupWorktrees(taskId)).map((tree) => tree.workerId))] : [];
				}
				if (workerIds.length === 0) return false;
				for (const id of workerIds) if (!MACHINE_GONE_STATUSES.has((await repo.workers.get(id))?.status ?? "")) return false;
				return true;
			} catch {
				return false;
			}
		};

		// A long unbroken streak of unknown outcomes (temporal.md "Unknown outcome is never counted"): the row goes on being retried, but the owner is told once, per row.
		const raiseTransient = async (row: Row): Promise<void> => {
			if (transientNoticed.has(row.id!)) return;
			try {
				await notice(row.taskId, "retry_limit_exceeded", `outbox-transient:${row.id}`);
				transientNoticed.add(row.id!);
			} catch (noticeError) {
				log(`outbox relay ${owner}: row ${row.id} keeps failing without an answer and the owner could not be told: ${errorText(noticeError)}`, noticeError);
			}
		};

		const press = async (row: Row, settings: RelaySettings): Promise<RowOutcome> => {
		// Heartbeat: a delivery longer than one lease keeps the row, so no other relay takes it over while it is alive.
		const stop = timers.every(Math.max(1, Math.floor((settings.leaseSeconds * 1000) / HEARTBEATS_PER_LEASE)), () => { void repo.outbox.extend(row.id!, owner, settings.leaseSeconds).catch(() => undefined); });
		let verdict: Verdict;
		try {
			verdict = await route(row, settings);
		} catch (error) {
			stop();
			// The outcome is unknown (deadline, transport failure): never counted, however long it lasts; the backoff grows with the streak and is capped.
			if (isTransientFailure(error)) {
				const streak = (transientStreak.get(row.id!) ?? 0) + 1;
				transientStreak.set(row.id!, streak);
				if (streak >= transientNoticeLimit(settings)) {
						// An order to a machine that is gone ends the way an unreachable machine does (temporal.md "Orders of the outbox"): the row stays `sent`, open; the machine's
						// heartbeat hands a stop out when it is back, and the sent sweep tells the owner once at `relay.maxAttempts` unconfirmed looks. Retrying a machine that
						// answers nothing is no longer a delivery.
						if ((row.kind === "stop_run" || row.kind === "cleanup") && await machineGone(row)) {
							transientStreak.delete(row.id!);
							transientNoticed.delete(row.id!);
							return (await repo.outbox.markSent(row.id!, owner)) ? "sent" : "lost";
						}
						await raiseTransient(row);
					}
					return (await repo.outbox.release(row.id!, owner, errorText(error), retryDelaySeconds(streak, settings), { refundAttempt: true })) ? "released" : "lost";
			}
			transientStreak.delete(row.id!);
			const attempts = row.attempts ?? 1;
			// `attempts` counts claims, so this was attempt number `attempts`: the last one ends the row.
			if (attempts >= settings.maxAttempts) return fail(row, errorText(error), settings);
			return (await repo.outbox.release(row.id!, owner, errorText(error), retryDelaySeconds(attempts, settings))) ? "released" : "lost";
		}
		stop();
		transientStreak.delete(row.id!);
		if (verdict.end === "failed") return fail(row, verdict.error, settings);
		const written = verdict.end === "sent" ? await repo.outbox.markSent(row.id!, owner) : await repo.outbox.markDone(row.id!, owner);
		return written ? verdict.end : "lost";
	};

	// temporal.md "Sent and done": is the effect of a `sent` row visible in PostgreSQL? Both answers read only PostgreSQL.
	const effectVisible = async (row: Awaited<ReturnType<OutboxRepository["listSent"]>>[number]): Promise<boolean> => {
		if (row.kind === "start_workflow") {
			const task = row.taskId ? await repo.tasks.get(row.taskId, { includeDeleted: true }) : undefined;
			return !task || task.status !== "CREATED" || Boolean(task.workflowRunId);
		}
		if (row.kind === "deliver_decision") {
			const decision = row.decisionId ? await repo.decisions.get(row.decisionId) : undefined;
			return !decision || decision.deliveryState === "applied" || decision.deliveryState === "refused";
		}
		if (row.kind === "stop_run") return repo.workers.confirmedStop(row.id!);
		if (row.kind === "cleanup") {
			const payload = (row.payload as Record<string, unknown> | null) ?? {};
			const taskId = payload.task_id ?? payload.taskId ?? row.taskId;
			return typeof taskId === "string" && (await repo.tasks.worktreesUnanswered(taskId)) === 0;
		}
		// A `local` kind never ends `sent` (a stray one has nothing to wait for); an undeclared kind is never closed unseen.
		return completionOf(row.kind) === "local";
	};

	/**
	 * Closes the due `sent` rows whose effect is visible; the others are looked at again after the grown retry delay, never delivered
	 * again. The looks are bounded like deliveries: `attempts` counts the claim that sent the row plus every unconfirmed look, and at
	 * relay.maxAttempts the row ends `failed` with one notice (the same `fail` rule as a delivery that never worked). When the notice
	 * cannot be written the row stays `sent` and is looked at again, so it never fails unseen.
	 */
	const sweepSent = async (settings: RelaySettings): Promise<number> => {
		let closed = 0;
		for (const row of await repo.outbox.listSent(batch)) {
			if (await effectVisible(row)) { if (await repo.outbox.closeSent(row.id!)) closed += 1; continue; }
			const attempts = row.attempts ?? 1;
			if (attempts >= settings.maxAttempts) {
				try {
					await raise(row);
					await repo.outbox.failSent(row.id!, `effect not visible after ${attempts} attempts`);
					continue;
				} catch { /* the owner could not be told (or the database is down): look again below */ }
			}
			await repo.outbox.recheckSent(row.id!, retryDelaySeconds(attempts, settings));
		}
		return closed;
	};

	/** One round: lease up to `batch` due rows and deliver them in `seq` order, then sweep the `sent` rows. */
	const pressOnce = async (): Promise<PressResult> => {
		const settings = await loadRelaySettings(repo.settings);
		const rows = await repo.outbox.claim({ owner, leaseSeconds: settings.leaseSeconds, limit: batch });
		const results: { id: string; kind: string; outcome: RowOutcome }[] = [];
		for (const row of rows) results.push({ id: row.id!, kind: row.kind!, outcome: await press(row, settings) });
		return { claimed: rows.length, confirmed: await sweepSent(settings), rows: results };
	};

	/**
	 * Rounds until `signal` aborts; waits `idleMs` when a round found nothing. Like the Control Worker start check, it does not
	 * start on an invalid `relay.*` setting (the error is thrown, nothing is delivered). A round that fails later (the database is
	 * unreachable, a setting was changed to an invalid value) is logged, once per distinct message until a round succeeds again,
	 * and tried again after the idle wait: a relay that stopped delivering is never silent.
	 */
	const run = async (signal: AbortSignal, idleMs = 1000): Promise<void> => {
		try {
			await loadRelaySettings(repo.settings);
		} catch (error) {
			throw new Error(`Outbox relay does not start: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
		let lastProblem: string | null = null;
		while (!signal.aborted) {
			let claimed = 0;
			try {
				claimed = (await pressOnce()).claimed;
				if (lastProblem !== null) { log(`outbox relay ${owner}: delivering again`, null); lastProblem = null; }
			} catch (error) {
				const problem = errorText(error);
				if (problem !== lastProblem) { log(`outbox relay ${owner}: a round failed, trying again after the idle wait: ${problem}`, error); lastProblem = problem; }
			}
			if (claimed === 0) await timers.sleep(idleMs, signal);
		}
	};

	return { pressOnce, run };
};

export type OutboxRelay = ReturnType<typeof createOutboxRelay>;
