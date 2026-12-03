// A gate that lets at most `limit` calls run at once; the others wait their turn, in the order they asked.
// Why: a tool that fans out one process per check (verify-init: about 25 `docker exec` at once) must not start them all together.
// Each live docker client is a process on a Windows host with its own console host, and several such tools run side by side (the
// test suite's run guard counts them: tests/suite-limits.ts). The gate bounds the fan-out in the tool itself, not in the guard.
export type CallGate = <T>(call: () => Promise<T>) => Promise<T>;

export const createCallGate = (limit: number): CallGate => {
	if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`the gate limit must be a positive integer, got ${String(limit)}`);
	let running = 0;
	const waiting: Array<() => void> = [];
	// A slot is handed straight to the first waiter (running stays as it is), so a new caller can never overtake it.
	const acquire = async (): Promise<void> => {
		if (running < limit) { running += 1; return; }
		await new Promise<void>((resolve) => waiting.push(resolve));
	};
	const release = (): void => {
		const next = waiting.shift();
		if (next) next(); else running -= 1;
	};
	return async (call) => {
		await acquire();
		try { return await call(); } finally { release(); }
	};
};
