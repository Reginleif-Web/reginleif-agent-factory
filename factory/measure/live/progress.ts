// The progress file of a live run, written for a Monitor that tails it: one line every PROGRESS_INTERVAL_MS while a run is going
// (words PROGRESS only), and ONE terminal line at the end, starting with a greppable word: DONE, FAILED, WATCHDOG or BUDGET.
// No progress line contains a terminal word, so `grep -E 'DONE|FAILED|WATCHDOG|BUDGET'` matches terminal states only.
// Line shape: `<ISO time> <WORD> key=value ...`. The timer is the injected clock's.
import type { LiveClock } from "./clock.ts";
import { isoOf } from "./clock.ts";
import { appendLine } from "./files.ts";

/** A progress line every 30 s: the measurement-runs rule (progress line every 30 s to a file a Monitor watches). */
export const PROGRESS_INTERVAL_MS = 30_000;

export type TerminalWord = "DONE" | "FAILED" | "WATCHDOG" | "BUDGET";

export interface Progress {
	/** Names what the driver is doing now; the next tick prints it. */
	note(update: { runId?: string | null; step?: string; finished?: number; total?: number }): void;
	/** Starts the periodic line; call `stop` (or `terminal`) when the driver ends. */
	start(): void;
	stop(): void;
	/** Writes the one terminal line and stops the timer. */
	terminal(word: TerminalWord, detail: string): void;
}

const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

export function createProgress(options: { readonly clock: LiveClock; readonly file: string; readonly intervalMs?: number }): Progress {
	const { clock, file } = options;
	const intervalMs = options.intervalMs ?? PROGRESS_INTERVAL_MS;
	let runId: string | null = null;
	let step = "idle";
	let finished = 0;
	let total = 0;
	let runStartedMs = clock.nowMs();
	let cancel: (() => void) | null = null;

	const arm = (): void => {
		cancel = clock.after(intervalMs, () => {
			const now = clock.nowMs();
			appendLine(file, `${isoOf(now)} PROGRESS run=${runId ?? "-"} step=${step} elapsed=${Math.round((now - runStartedMs) / 1000)}s finished=${finished}/${total}`);
			arm();
		});
	};

	return {
		note(update) {
			if (update.runId !== undefined && update.runId !== runId) {
				runId = update.runId;
				runStartedMs = clock.nowMs();
			}
			if (update.step !== undefined) step = update.step;
			if (update.finished !== undefined) finished = update.finished;
			if (update.total !== undefined) total = update.total;
		},
		start() {
			if (cancel === null) arm();
		},
		stop() {
			cancel?.();
			cancel = null;
		},
		terminal(word, detail) {
			this.stop();
			appendLine(file, `${isoOf(clock.nowMs())} ${word} ${oneLine(detail)}`);
		},
	};
}
