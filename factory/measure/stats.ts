// Pure statistics of the measurement harness (plan: p4-measure-plan.md section 2, "Common statistics"). Percentiles are
// nearest-rank (no interpolation): the value at rank ceil(p x n / 100) of the sorted sample, so a percentile is always an
// observed value. p99 needs n >= 100 to be more than "the second largest"; where n < 100 the rules use the maximum.
// An empty sample is a programmer error here (callers report "pending" for a missing sample set before calling).

/** n at and above which p99 is a percentile; below it the rules take the maximum (plan section 2). */
export const P99_MIN_SAMPLES = 100;

const sortedCopy = (values: readonly number[]): number[] => {
	if (values.length === 0) throw new Error("statistic of an empty sample");
	for (const v of values) if (!Number.isFinite(v)) throw new Error(`non-finite sample value: ${String(v)}`);
	return [...values].sort((a, b) => a - b);
};

/** Nearest-rank percentile, p in (0, 100]. The rank is computed on integers (p x n / 100) so no float rounding moves it. */
export const percentile = (values: readonly number[], p: number): number => {
	if (!(p > 0 && p <= 100)) throw new Error(`percentile p must be in (0, 100], got ${String(p)}`);
	const sorted = sortedCopy(values);
	const rank = Math.max(1, Math.ceil(Math.round(p * sorted.length * 1e6) / 1e8));
	return sorted[rank - 1] as number;
};

export const maximum = (values: readonly number[]): number => sortedCopy(values).at(-1) as number;

export interface Summary {
	readonly n: number;
	readonly min: number;
	readonly median: number;
	readonly p95: number;
	readonly p99: number;
	readonly max: number;
	readonly mean: number;
}

/** The report line of one sample set. `p99` here is the plain nearest-rank value; rules use `p99OrMax`. */
export const summarize = (values: readonly number[]): Summary => {
	const sorted = sortedCopy(values);
	const sum = sorted.reduce((a, b) => a + b, 0);
	return {
		n: sorted.length,
		min: sorted[0] as number,
		median: percentile(sorted, 50),
		p95: percentile(sorted, 95),
		p99: percentile(sorted, 99),
		max: sorted.at(-1) as number,
		mean: sum / sorted.length,
	};
};

/** The statistic the rules use for "p99": the maximum when n < 100, the nearest-rank p99 otherwise. */
export const p99OrMax = (values: readonly number[]): number =>
	values.length < P99_MIN_SAMPLES ? maximum(values) : percentile(values, 99);

/** Text for the report: which statistic `p99OrMax` took over n samples. */
export const p99Label = (n: number): string => (n < P99_MIN_SAMPLES ? `max of ${n}` : `p99 of ${n}`);
