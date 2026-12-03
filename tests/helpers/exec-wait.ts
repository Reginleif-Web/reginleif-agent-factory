// The wait of the real exec tests for what a run printed. It ends on a fact, not on the clock alone: the text is there, or the
// run is no longer running (it cannot print any more, and waiting out the bound would hide why: the end it recorded is
// returned). The bound only stops a hung start; its value is the caller's, with its source.

export type RunObservation = { state: string; text: string; end: unknown };

export type WaitDependencies = {
	observe: () => Promise<RunObservation>;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
};

export type WaitOutcome = { kind: "found" | "ended" | "bound"; observation: RunObservation };

export const waitForRunText = async (dependencies: WaitDependencies, needle: string, boundMs: number, pollMs: number): Promise<WaitOutcome> => {
	const deadline = dependencies.now() + boundMs;
	for (;;) {
		const observation = await dependencies.observe();
		if (observation.text.includes(needle)) return { kind: "found", observation };
		if (observation.state !== "running") return { kind: "ended", observation };
		if (dependencies.now() >= deadline) return { kind: "bound", observation };
		await dependencies.sleep(pollMs);
	}
};

// The text of a failed wait: what the run looked like when the wait gave up, so a failure names its own cause.
export const describeWait = (needle: string, boundMs: number, outcome: WaitOutcome): string => {
	const { observation } = outcome;
	const why = outcome.kind === "ended" ? "the run left running before it printed it" : outcome.kind === "bound" ? `the run was still running after ${boundMs} ms` : "found";
	return `waiting for ${JSON.stringify(needle)}: ${why}; state ${observation.state}, end ${JSON.stringify(observation.end)}, log ${JSON.stringify(observation.text.slice(0, 300))}`;
};
