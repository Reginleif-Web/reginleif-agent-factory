// How the relay's outbox orders reach a machine through Temporal (temporal.md "Orders of the outbox"): the relay is a client, so it
// starts MachineOrderWorkflow, which runs the one machine activity (StopExecution, CleanupWorkspace) on the queue of the machine.
// The workflow id is stable per order, so a repeated delivery attaches to the same workflow: a running one is waited for, a finished
// one returns its stored answer, and only a failed one is started again. One order is one activity run, however often it is delivered.
import { WorkflowIdConflictPolicy, WorkflowIdReusePolicy, type Client } from "@temporalio/client";
import type { ActivityOutput } from "../contracts/machine-activities.ts";
import { machineQueue } from "../contracts/machine-queue.ts";
import type { SettingsReader } from "../db/repo/settings.ts";
import { MACHINE_NON_RETRYABLE } from "../workflows/task-lifecycle.ts";
import type { MachineOrderActivity, MachineOrderInput } from "../workflows/machine-order.ts";
import { ACTIVITIES, R_C_ATTEMPTS, createActivityCatalog, settingKey, type ActivityName } from "./activity-catalog.ts";
import { withDeadline, type DeadlineTimer } from "./step-deadline.ts";
import { CONTROL_QUEUE } from "./workflow-client.ts";

export interface MachineOrders {
	/** Runs StopExecution on the machine of the run (`workerId`: the id of its `workers` row, the queue of contracts/machine-queue.ts). Rejects when Temporal or the machine does not answer, or the end is not confirmed. */
	readonly stopExecution: (workerId: string, orderId: string, executionId: string) => Promise<{ readonly confirmed: boolean }>;
	/** Runs CleanupWorkspace on the machine; `key` names the one worktree of the order. */
	readonly cleanupWorkspace: (workerId: string, orderId: string, key: string, worktreePath: string) => Promise<{ readonly status: "removed" | "kept" }>;
	/**
	 * Runs SweepExecutionFolders on the machine: removes the named execution folders whose own exit record ended before `endedBefore`.
	 * `sweepId` names the round (one workflow per machine, round and chunk, so a round never joins an older one that has finished).
	 */
	readonly sweepExecutionFolders: (workerId: string, sweepId: string, executionIds: readonly string[], endedBefore: Date) => Promise<ActivityOutput<"SweepExecutionFolders">>;
}

export const stopOrderWorkflowId = (orderId: string): string => `stop-order-${orderId}`;
export const sweepOrderWorkflowId = (workerId: string, sweepId: string): string => `retention-order-${workerId}-${sweepId}`;
export const cleanupOrderWorkflowId = (orderId: string, key: string): string => `cleanup-order-${orderId}-${key}`;

/** The attempts of an activity without its own C that an order is allowed: the count of R-C itself (measure/rules.ts: C = Q + ATTEMPTS x S), the one constant in activity-catalog.ts, so a row with no C gets the bound its C would have. */
export const MACHINE_ORDER_ATTEMPTS = R_C_ATTEMPTS;

export const createMachineOrders = (client: Client, settings: SettingsReader, ports: { readonly timer?: DeadlineTimer } = {}): MachineOrders => {
	const run = async <T>(workflowId: string, activity: MachineOrderActivity, workerId: string, input: Record<string, unknown>): Promise<T> => {
		const name: ActivityName = activity;
		const keys = ACTIVITIES[name].kinds.map((kind) => settingKey(name, kind));
		const timeouts = createActivityCatalog(await settings.snapshot(keys)).timeouts(name);
		if (timeouts.S === undefined) throw new Error(`setting ${settingKey(name, "S")} must be a positive number of seconds`);
		const order: MachineOrderInput = { activity, queue: machineQueue(workerId), input, timeouts: { S: timeouts.S, ...(timeouts.Q === undefined ? {} : { Q: timeouts.Q }), ...(timeouts.C === undefined ? {} : { C: timeouts.C }) }, nonRetryable: MACHINE_NON_RETRYABLE };
		// The wait for the workflow's result has no deadline of its own, and a retry with no schedule-to-close (CleanupWorkspace, SweepExecutionFolders) can
		// go on as long as the machine keeps failing it, so the caller (the relay, the retention sweep) would wait with it. The call ends after the time the
		// order is allowed: its C when the row has one, else the queue wait and MACHINE_ORDER_ATTEMPTS attempts of S (R-C, the rule C itself is derived by).
		// The workflow goes on in Temporal under its stable id, so the repeat of the order joins it: nothing is run twice.
		const allowed = timeouts.C ?? (timeouts.Q ?? 0) + MACHINE_ORDER_ATTEMPTS * timeouts.S;
		return withDeadline(async () => {
			try {
				const handle = await client.workflow.start("MachineOrderWorkflow", {
					taskQueue: CONTROL_QUEUE,
					workflowId,
					args: [order],
					// A running workflow of the id is joined; a finished one is not run again, unless it failed.
					workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
					workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
				});
				return (await handle.result()) as T;
			} catch (error) {
				if ((error as { name?: string } | null)?.name !== "WorkflowExecutionAlreadyStartedError") throw error;
				return (await client.workflow.getHandle(workflowId).result()) as T;
			}
		}, allowed, `machine order ${activity}`, ports.timer);
	};
	return {
		stopExecution: (workerId, orderId, executionId) => run(stopOrderWorkflowId(orderId), "StopExecution", workerId, { executionId }),
		cleanupWorkspace: (workerId, orderId, key, worktreePath) => run(cleanupOrderWorkflowId(orderId, key), "CleanupWorkspace", workerId, { worktreePath }),
		sweepExecutionFolders: (workerId, sweepId, executionIds, endedBefore) => run(sweepOrderWorkflowId(workerId, sweepId), "SweepExecutionFolders", workerId, { executionIds: [...executionIds], endedBefore: endedBefore.toISOString() }),
	};
};
