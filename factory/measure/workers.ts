// The driver's own Temporal worker and the way a sample is started. The worker runs the `MeasureOnce` workflow on queue `measure-driver`
// and ALSO serves the real local activities (the same functions createControlActivities builds for the Control Worker, bound to the same
// kind of repository as af_control), with the S recorder on them. A local activity runs inside the workflow task of this worker, as in the
// Control Worker; a machine activity goes to the machine's queue and is served by the real executor process.
import { fileURLToPath } from "node:url";
import { Worker } from "@temporalio/worker";
import { WorkflowFailedError } from "@temporalio/client";
import { randomUUID } from "node:crypto";
import type { MeasureStack } from "./stack.ts";
import { activityRecorder, type RegimeSource } from "./recorder.ts";
import type { SampleSink } from "./samples.ts";
import type { MeasureCall } from "./workflows/index.ts";

export const DRIVER_QUEUE = "measure-driver";
const WORKFLOWS_PATH = fileURLToPath(new URL("./workflows/index.ts", import.meta.url)).replaceAll("\\", "/");

export interface MeasureWorkers {
	/** Runs one local activity once through Temporal; resolves with its result. */
	local(activity: string, input: unknown): Promise<unknown>;
	/** Runs one machine activity once on the machine's queue. */
	machine(queue: string, activity: string, input: unknown, options?: { startToCloseSeconds?: number; heartbeatSeconds?: number }): Promise<unknown>;
	close(): Promise<void>;
}

/** Every local activity is bounded by the workflow task timeout (10 s), so a measuring call to one never waits longer than 9 s: a slower activity is a finding. */
const LOCAL_BOUND_SECONDS = 9;

export const createMeasureWorkers = async (stack: MeasureStack, localActivities: Record<string, (input: never) => Promise<unknown>>, sink: SampleSink, regime: RegimeSource): Promise<MeasureWorkers> => {
	const worker = await Worker.create({
		connection: stack.native,
		namespace: stack.namespace,
		taskQueue: DRIVER_QUEUE,
		workflowsPath: WORKFLOWS_PATH,
		activities: localActivities,
		enableNonLocalActivities: false,
		interceptors: { activity: [activityRecorder(sink, regime)] },
	});
	const running = worker.run();
	running.catch(() => undefined);
	const start = async (call: MeasureCall): Promise<unknown> => {
		const handle = await stack.client.workflow.start("MeasureOnce", { taskQueue: DRIVER_QUEUE, workflowId: `measure-${randomUUID()}`, args: [call] });
		try {
			return await handle.result();
		} catch (error) {
			if (error instanceof WorkflowFailedError) throw new Error(`${call.activity}: ${error.cause?.message ?? error.message}`, { cause: error });
			throw error;
		}
	};
	return {
		local: (activity, input) => start({ place: "local", activity, input, startToCloseSeconds: LOCAL_BOUND_SECONDS }),
		machine: (queue, activity, input, options = {}) => start({ place: "machine", activity, input, taskQueue: queue, startToCloseSeconds: options.startToCloseSeconds ?? 600, ...(options.heartbeatSeconds === undefined ? {} : { heartbeatSeconds: options.heartbeatSeconds }) }),
		close: async () => {
			// Idempotent: a phase closes its worker, and the stack's cleanups close it again.
			if (worker.getState() === "RUNNING") worker.shutdown();
			await running.catch(() => undefined);
		},
	};
};
