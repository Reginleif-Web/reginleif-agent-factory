// The sample file of the measuring phase (package 11): one JSON line per real call, written as it happens, so a rerun resumes and a
// crash loses nothing. Every number in a report is read back from such a file; nothing is kept only in memory.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/** What was timed. S: one attempt of an activity. Q: wait for a worker (observed only, the Temporal server's clock is in a container). gap: time between two heartbeats of an activity. jitter: arrival gap of a worker heartbeat minus its nominal. order: an order to its confirmation. kill: kill-and-verify of a process tree. restart: restart of a worker to its first poll. */
export type SampleKind = "S" | "Q" | "gap" | "jitter" | "order" | "kill" | "restart";
export type Regime = "idle" | "busy";

export interface Sample {
	/** Activity name for S, Q and gap; a metric name otherwise (`liveness`, `order:activity`, `order:heartbeat`, `kill`, `restart`). */
	readonly key: string;
	readonly kind: SampleKind;
	readonly seconds: number;
	readonly regime: Regime;
	/** ISO time the sample was taken. */
	readonly at: string;
	readonly attempt?: number;
	/** Size of the input in bytes where it matters (an upload, a transcript). */
	readonly inputSize?: number;
	readonly tag?: string;
}

/** Appends samples to one JSONL file. Synchronous on purpose: a sample is written before the caller goes on, also in a child that is killed next. */
export interface SampleSink {
	readonly file: string;
	add(sample: Omit<Sample, "at"> & { at?: string }): void;
}

export const createSampleSink = (file: string, now: () => Date = () => new Date()): SampleSink => {
	mkdirSync(dirname(file), { recursive: true });
	return {
		file,
		add: (sample) => {
			if (!Number.isFinite(sample.seconds) || sample.seconds < 0) throw new RangeError(`a sample of ${sample.key} is not a duration: ${sample.seconds}`);
			appendFileSync(file, `${JSON.stringify({ ...sample, at: sample.at ?? now().toISOString() })}\n`);
		},
	};
};

/** Reads every sample of a file; a missing file is an empty list, a damaged line is an error naming it (never skipped). */
export const readSamples = (file: string): Sample[] => {
	if (!existsSync(file)) return [];
	const out: Sample[] = [];
	for (const [index, line] of readFileSync(file, "utf8").split("\n").entries()) {
		if (line.trim() === "") continue;
		try {
			out.push(JSON.parse(line) as Sample);
		} catch {
			throw new Error(`${file} line ${index + 1} is not a sample`);
		}
	}
	return out;
};

/** The seconds of the samples of one metric, in file order. */
export const secondsOf = (samples: readonly Sample[], key: string, kind: SampleKind, regime?: Regime): number[] =>
	samples.filter((sample) => sample.key === key && sample.kind === kind && (regime === undefined || sample.regime === regime)).map((sample) => sample.seconds);
