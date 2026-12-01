// Which samples belong to which case. The recorders write every execution of an activity, including the ones a case makes only to set
// up another (a StopExecution sample needs a PrepareWorkspace and a StartAgentExecution first). A case therefore writes its time window
// here, and a statistic reads only the samples of an activity that fall inside a window of that activity's own case and regime.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Regime, Sample, SampleKind } from "./samples.ts";

export interface Window {
	readonly case: string;
	readonly regime: Regime;
	readonly from: string;
	readonly to: string;
}

export const recordWindow = (file: string, window: Window): void => {
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, `${JSON.stringify(window)}\n`);
};

export const readWindows = (file: string): Window[] =>
	existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as Window) : [];

/** The seconds of the samples of `key` and `kind` inside a window of the case of that name and regime. */
export const secondsInWindows = (samples: readonly Sample[], windows: readonly Window[], key: string, kind: SampleKind, regime: Regime): number[] => {
	const mine = windows.filter((window) => window.case === key && window.regime === regime);
	return samples
		.filter((sample) => sample.key === key && sample.kind === kind && sample.regime === regime && mine.some((window) => sample.at >= window.from && sample.at <= window.to))
		.map((sample) => sample.seconds);
};

/** Whether a case already has a window in this regime (a resumed run skips it). */
export const hasWindow = (windows: readonly Window[], key: string, regime: Regime): boolean => windows.some((window) => window.case === key && window.regime === regime);
