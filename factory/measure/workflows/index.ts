// The one workflow of the measuring stack: it calls ONE activity once, as the real workflows do (a local activity inside the workflow
// task, or an activity on a machine queue), and returns the answer. The driver starts it per sample; the time of the call is taken by
// the interceptor inside the activity's own process, so the workflow adds nothing to a sample. Retries are off: a failed call is a
// finding, not something to hide behind a second attempt.
import { proxyActivities, proxyLocalActivities } from "@temporalio/workflow";

export interface MeasureCall {
	readonly place: "local" | "machine";
	readonly activity: string;
	readonly input: unknown;
	/** Queue of a machine activity. */
	readonly taskQueue?: string;
	/** Upper bounds of THIS measuring call, not the values being measured. */
	readonly startToCloseSeconds: number;
	readonly heartbeatSeconds?: number;
}

export async function MeasureOnce(call: MeasureCall): Promise<unknown> {
	const retry = { maximumAttempts: 1 } as const;
	const run =
		call.place === "local"
			? proxyLocalActivities<Record<string, (input: unknown) => Promise<unknown>>>({ startToCloseTimeout: `${call.startToCloseSeconds} seconds`, retry })
			: proxyActivities<Record<string, (input: unknown) => Promise<unknown>>>({
					taskQueue: call.taskQueue as string,
					startToCloseTimeout: `${call.startToCloseSeconds} seconds`,
					...(call.heartbeatSeconds === undefined ? {} : { heartbeatTimeout: `${call.heartbeatSeconds} seconds` }),
					retry,
				});
	const fn = run[call.activity];
	if (fn === undefined) throw new Error(`no activity ${call.activity}`);
	return fn(call.input);
}
