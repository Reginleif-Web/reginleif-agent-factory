// MachineOrderWorkflow (temporal.md "Orders of the outbox"): the one machine activity of an outbox order, run on the queue of the
// machine that holds the run. The outbox relay (a client, not a workflow) cannot schedule an activity itself, so it starts this
// workflow, whose id is stable per order: a repeated delivery of the same order meets the same workflow, never a second activity.
// `StopExecution` of a `stop_run` order, `CleanupWorkspace` of a `cleanup` order and `SweepExecutionFolders` of a retention order are
// the three it carries.
//
// Workflow code: imports only `@temporalio/workflow` and types; no clock, randomness, network or env.
import { ApplicationFailure, proxyActivities, type ActivityOptions } from "@temporalio/workflow";
import { CONTRACT_VERSION } from "./task-state.ts";

export type MachineOrderActivity = "StopExecution" | "CleanupWorkspace" | "SweepExecutionFolders";

export interface MachineOrderInput {
	readonly activity: MachineOrderActivity;
	/** The queue of the machine, `machine-<id>` (the catalog's own rule, control/activity-catalog.ts). */
	readonly queue: string;
	/** The activity's input without the contract version. */
	readonly input: Readonly<Record<string, unknown>>;
	/** Seconds, from the settings `act.<name>.S|Q|C` (read by the relay when it starts the workflow). */
	readonly timeouts: { readonly S: number; readonly Q?: number; readonly C?: number };
	/** Failure types the machine activities never retry (the same list as the task lifecycle's). */
	readonly nonRetryable: readonly string[];
}

/** The failure type of a stop that was not confirmed: the workflow ends failed, so a repeated delivery of the order starts it again. */
export const STOP_NOT_CONFIRMED = "StopNotConfirmed";

export async function MachineOrderWorkflow(order: MachineOrderInput): Promise<unknown> {
	const options: ActivityOptions = {
		taskQueue: order.queue,
		startToCloseTimeout: Math.round(order.timeouts.S * 1000),
		...(order.timeouts.Q === undefined ? {} : { scheduleToStartTimeout: Math.round(order.timeouts.Q * 1000) }),
		...(order.timeouts.C === undefined ? {} : { scheduleToCloseTimeout: Math.round(order.timeouts.C * 1000) }),
		retry: { nonRetryableErrorTypes: [...order.nonRetryable] },
	};
	const proxy = proxyActivities<Record<string, (input: unknown) => Promise<unknown>>>(options);
	const result = await proxy[order.activity]!({ contractVersion: CONTRACT_VERSION, ...order.input });
	if (order.activity === "StopExecution" && (result as { confirmed?: boolean }).confirmed !== true) {
		throw ApplicationFailure.create({ type: STOP_NOT_CONFIRMED, message: "the end of the run is not confirmed", nonRetryable: true });
	}
	return result;
}
