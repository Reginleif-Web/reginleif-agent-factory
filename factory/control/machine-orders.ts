// How the relay's outbox orders reach a machine through Temporal (temporal.md "Orders of the outbox"): the relay is a client, so it
// starts MachineOrderWorkflow, which runs the one machine activity (StopExecution, CleanupWorkspace) on the queue of the machine.
// The workflow id is stable per order, so a repeated delivery attaches to the same workflow: a running one is waited for, a finished
// one returns its stored answer, and only a failed one is started again. One order is one activity run, however often it is delivered.
import { WorkflowIdConflictPolicy, WorkflowIdReusePolicy, type Client } from "@temporalio/client";
import type { SettingsReader } from "../db/repo/settings.ts";
import { MACHINE_NON_RETRYABLE } from "../workflows/task-lifecycle.ts";
import type { MachineOrderActivity, MachineOrderInput } from "../workflows/machine-order.ts";
import { ACTIVITIES, createActivityCatalog, settingKey, type ActivityName } from "./activity-catalog.ts";
import { CONTROL_QUEUE } from "./workflow-client.ts";

export interface MachineOrders {
	/** Runs StopExecution on the machine of the run. Rejects when Temporal or the machine does not answer, or the end is not confirmed. */
	readonly stopExecution: (machineId: string, orderId: string, executionId: string) => Promise<{ readonly confirmed: boolean }>;
	/** Runs CleanupWorkspace on the machine; `key` names the one worktree of the order. */
	readonly cleanupWorkspace: (machineId: string, orderId: string, key: string, worktreePath: string) => Promise<{ readonly status: "removed" | "kept" }>;
}

export const stopOrderWorkflowId = (orderId: string): string => `stop-order-${orderId}`;
export const cleanupOrderWorkflowId = (orderId: string, key: string): string => `cleanup-order-${orderId}-${key}`;

export const createMachineOrders = (client: Client, settings: SettingsReader): MachineOrders => {
	const run = async <T>(workflowId: string, activity: MachineOrderActivity, machineId: string, input: Record<string, unknown>): Promise<T> => {
		const name: ActivityName = activity;
		const keys = ACTIVITIES[name].kinds.map((kind) => settingKey(name, kind));
		const timeouts = createActivityCatalog(await settings.snapshot(keys)).timeouts(name);
		if (timeouts.S === undefined) throw new Error(`setting ${settingKey(name, "S")} must be a positive number of seconds`);
		const order: MachineOrderInput = { activity, queue: `machine-${machineId}`, input, timeouts: { S: timeouts.S, ...(timeouts.Q === undefined ? {} : { Q: timeouts.Q }), ...(timeouts.C === undefined ? {} : { C: timeouts.C }) }, nonRetryable: MACHINE_NON_RETRYABLE };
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
	};
	return {
		stopExecution: (machineId, orderId, executionId) => run(stopOrderWorkflowId(orderId), "StopExecution", machineId, { executionId }),
		cleanupWorkspace: (machineId, orderId, key, worktreePath) => run(cleanupOrderWorkflowId(orderId, key), "CleanupWorkspace", machineId, { worktreePath }),
	};
};
