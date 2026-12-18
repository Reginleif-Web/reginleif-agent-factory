// Recovery of an execution from its folder (architecture.md, "Execution on the machine", the lookup table; recovery.md):
//
//   found in the folder and the records of `raf exec`                       meaning               action
//   exit file                                                               finished              collect
//   marker, no exit, the runner is alive by identity (pid + creation time)  running               attach
//   marker, no exit, the runner is gone or its pid is another process now   surely died (F9)      died
//   no marker; no live `raf exec` run for the execution id                  never started         start
//   no marker; a live `raf exec` run (the runner is still starting)          starting              attach
//   a folder, a record or the process table cannot be read                  unclear (F10, D16)    read-only inspection first
//
// The decision is a read: nothing here starts, restarts or writes. Two things follow a decision and are separate functions:
// `ensureUnitDead` ends whatever is left of a run that is over and says so only when it checked (the rule of the Git gate,
// git-gate.ts), and `inspectUnclear` is the read-only inspection of an unclear state, which settles it or hands it on.
import type { AgentAdapter } from "../adapters/api.ts";
import type { Provider } from "../contracts/providers.ts";
import { identityReading, killReading, type ProcessControl, type ProcessTable } from "../runner/identity.ts";
import type { ExecutionState, ExecutionStore, RunnerLauncher } from "../adapters/runner-boundary.ts";
import type { ExecutionFolder } from "../runner/execution-folder.ts";

export type RecoveryAction = "collect" | "attach" | "died" | "start" | "unclear";

export interface Recovery {
	readonly action: RecoveryAction;
	readonly state: ExecutionState;
	/** What the read-only inspection saw, for an `unclear` decision; plain facts, never a secret. */
	readonly evidence: readonly string[];
}

export interface RecoveryPorts {
	readonly open: (executionId: string) => ExecutionStore & { readonly folder: ExecutionFolder };
	readonly launcher: RunnerLauncher;
	readonly table: ProcessTable;
	readonly control: ProcessControl;
	/**
	 * The adapters that are set up. A Claude run lives in the runner's execution folder, which this module reads itself. A Codex run
	 * is a job of the supervisor, and only its adapter can tell what became of it: its `attach` is the lookup table, its `cancel`
	 * the kill by identity. Every other provider (the model APIs and the generator run as units of the runner too) is read as Claude's is.
	 */
	readonly adapters?: Readonly<Partial<Record<Provider, AgentAdapter>>>;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Read-only look at an unclear execution: the pieces that can still be read, each on its own. Settles it only when they agree. */
export async function inspectUnclear(ports: RecoveryPorts, executionId: string, reason: string): Promise<Recovery> {
	const store = ports.open(executionId);
	const evidence: string[] = [`state: ${reason}`];
	const marker = await store.readMarker();
	evidence.push(`marker: ${marker.kind}`);
	const exit = await store.readExit();
	evidence.push(`exit: ${exit.kind}`);
	if (exit.kind === "ok") return { action: "collect", state: { state: "finished", exit: exit.value }, evidence };

	let probed: "alive" | "ended" | "none" | "unreadable" = "unreadable";
	try {
		const run = await ports.launcher.probe(executionId);
		probed = run === null ? "none" : run.alive ? "alive" : "ended";
	} catch (error) {
		evidence.push(`raf exec records: ${errorText(error)}`);
	}
	evidence.push(`raf exec run: ${probed}`);
	if (probed === "alive") return { action: "attach", state: { state: "unclear", reason }, evidence };

	if (marker.kind === "ok") {
		const reading = await identityReading(ports.table, { pid: marker.value.pid, createdAt: marker.value.createdAt });
		const identity = reading.state;
		evidence.push(`runner process: ${reading.state === "unreadable" ? `unreadable: ${reading.error}` : reading.state}`);
		// The exit file is read again after the table, whatever the table said: it is the authority (see ExecutionFolder.classify).
		const after = await store.readExit();
		if (after.kind === "ok") return { action: "collect", state: { state: "finished", exit: after.value }, evidence };
		// The exit file must be known to be absent (not merely unreadable) before "gone" means "died".
		if (identity === "alive" && exit.kind === "absent" && after.kind === "absent") return { action: "attach", state: { state: "running", marker: marker.value }, evidence };
		if ((identity === "gone" || identity === "recycled") && exit.kind === "absent" && after.kind === "absent") {
			return { action: "died", state: { state: "died", marker: marker.value, unit: null }, evidence };
		}
	}
	return { action: "unclear", state: { state: "unclear", reason }, evidence };
}

/** The lookup table above, for one execution. Never throws for an unreadable folder or table: that is `unclear`. */
export async function decide(ports: RecoveryPorts, executionId: string, provider: Provider = "claude"): Promise<Recovery> {
	if (provider === "codex") {
		const adapter = ports.adapters?.codex;
		if (adapter === undefined) return { action: "unclear", state: { state: "unclear", reason: "no codex adapter" }, evidence: ["no codex adapter is set up"] };
		try {
			const action = await adapter.attach(executionId);
			return { action, state: { state: "unclear", reason: `codex attach: ${action}` }, evidence: action === "unclear" ? ["the codex job cannot be read"] : [] };
		} catch (error) {
			return { action: "unclear", state: { state: "unclear", reason: errorText(error) }, evidence: [errorText(error)] };
		}
	}
	const store = ports.open(executionId);
	let state: ExecutionState;
	try {
		state = await store.classify();
	} catch (error) {
		return inspectUnclear(ports, executionId, errorText(error));
	}
	switch (state.state) {
		case "finished":
			return { action: "collect", state, evidence: [] };
		case "running":
			return { action: "attach", state, evidence: [] };
		case "died":
			return { action: "died", state, evidence: [] };
		case "unclear":
			return inspectUnclear(ports, executionId, state.reason);
		case "not-started": {
			try {
				const run = await ports.launcher.probe(executionId);
				// A runner that is still starting has no marker yet. One that ended without a marker never ran the agent.
				return { action: run !== null && run.alive ? "attach" : "start", state, evidence: [] };
			} catch (error) {
				return inspectUnclear(ports, executionId, `raf exec records: ${errorText(error)}`);
			}
		}
	}
}

export type UnitEnd = { readonly dead: true; readonly killed: boolean } | { readonly dead: false; readonly reason: string };

/**
 * Ends what is left of a run that is over (its runner finished or died) and verifies it: the containment unit's leader is
 * killed by its identity, and only a leader that is then gone by identity counts as dead. A unit that was never recorded means
 * the runner never released the agent. A unit file that cannot be read, a table that cannot be read, or a kill that did not
 * take is "not verified", never "dead": the caller (the Git gate) then refuses.
 */
export async function ensureUnitDead(folder: ExecutionFolder, table: ProcessTable, control: ProcessControl, wait: Waiter = realWaiter): Promise<UnitEnd> {
	const unit = await folder.readUnit();
	if (unit.kind === "absent") return { dead: true, killed: false };
	if (unit.kind !== "ok") return { dead: false, reason: `unit file ${unit.kind}` };
	const leader = { pid: unit.value.leader.pid, createdAt: unit.value.leader.createdAt };
	// A read that cannot be answered is not an answer: the table is asked again within the bound below, before the kill (nothing is
	// known yet) and after it (a process that is going down can be found in the table and refuse its start time). Both phases
	// draw on one budget of polls, so the whole check stays bounded; the poll that ends the budget keeps the reason of its last read.
	let polls = 0;
	const again = async (): Promise<boolean> => {
		if (polls >= KILL_VERIFY_POLLS) return false;
		polls++;
		await wait(KILL_VERIFY_POLL_MS);
		return true;
	};
	let before = await killReading(table, control, leader);
	while (before.outcome === "unreadable" && (await again())) before = await killReading(table, control, leader);
	if (before.outcome === "unreadable") return { dead: false, reason: `process table unreadable before the kill (${polls + 1} reads): ${before.error}` };
	// The system takes a moment to drop a killed process from its table; the check repeats within this bound.
	let after = await identityReading(table, leader);
	while ((after.state === "alive" || after.state === "unreadable") && (await again())) after = await identityReading(table, leader);
	if (after.state === "gone" || after.state === "recycled") return { dead: true, killed: before.outcome === "killed" };
	if (after.state === "unreadable") return { dead: false, reason: `process table unreadable after the kill (${polls + 1} reads in all): ${after.error}` };
	return { dead: false, reason: "the unit leader is still alive after the kill" };
}

/**
 * True only when the runner's unit leader is seen alive by identity; any doubt (no unit, unreadable unit file, a table that stays
 * unreadable) is false. A table read that is cut off is asked again within the same count-bound as `ensureUnitDead` (KILL_VERIFY_POLLS
 * polls of KILL_VERIFY_POLL_MS through `wait`): under heavy load a live unit is otherwise read as "not live" and the order that ends
 * it reports no kill.
 */
export async function unitIsLive(ports: RecoveryPorts, executionId: string, wait: Waiter = realWaiter): Promise<boolean> {
	const unit = await ports.open(executionId).folder.readUnit();
	if (unit.kind !== "ok") return false;
	const leader = { pid: unit.value.leader.pid, createdAt: unit.value.leader.createdAt };
	let reading = await identityReading(ports.table, leader);
	for (let polls = 0; reading.state === "unreadable" && polls < KILL_VERIFY_POLLS; polls++) {
		await wait(KILL_VERIFY_POLL_MS);
		reading = await identityReading(ports.table, leader);
	}
	return reading.state === "alive";
}

/** `ensureUnitDead` for a run of either provider: the runner's unit for Claude, the adapter's own kill by identity for Codex. */
export async function endUnit(ports: RecoveryPorts, executionId: string, provider: Provider, wait?: Waiter): Promise<UnitEnd> {
	if (provider === "codex") {
		const adapter = ports.adapters?.codex;
		if (adapter === undefined) return { dead: false, reason: "no codex adapter" };
		const result = await adapter.cancel(executionId);
		return result.endConfirmed ? { dead: true, killed: true } : { dead: false, reason: "the codex job's end is not confirmed" };
	}
	return ensureUnitDead(ports.open(executionId).folder, ports.table, ports.control, wait);
}

export type Waiter = (ms: number) => Promise<void>;
const realWaiter: Waiter = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 5 s: what `raf factory stop` gives a kill to show in the process table (src/factory-executor.ts, KILL_VERIFY_MS). */
const KILL_VERIFY_MS = 5000;
const KILL_VERIFY_POLL_MS = 200;
/**
 * The polls of one check: the 5 s above in polls of 200 ms (25). The bound is a count and not a clock: under heavy load one read takes
 * seconds on its own (identity.ts, TABLE_READ_TIMEOUT_MS), and a clock would then leave a single try and no second one.
 */
const KILL_VERIFY_POLLS = KILL_VERIFY_MS / KILL_VERIFY_POLL_MS;
