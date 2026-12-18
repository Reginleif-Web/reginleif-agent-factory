// What every machine activity shares (temporal.md "Retry classes", contracts/machine-activities.ts): the input is parsed with
// the contract's schema, a repeat of an idempotency key returns the stored answer (also after a restart: the answers are on
// disk) and does nothing again, concurrent calls of one key run once, the output is parsed with the contract's schema, and
// every failure is one of the error kinds the contract lists for that activity.
import { ApplicationFailure } from "@temporalio/activity";

import { AdapterError } from "../../adapters/api.ts";
import { ActivityError, ERROR_CLASS_OF, MachineStateError, contractOf, type ActivityErrorKind, type ActivityInput, type ActivityOutput, type MachineActivityName } from "../../contracts/machine-activities.ts";
import { GitGateRefused } from "../git-gate.ts";
import { GitLayerError } from "../git/index.ts";
import { WorkerApiRefused } from "../client.ts";
import type { ResultStore } from "../state.ts";

type Intent = "invalid" | "retry" | "external";

/**
 * The kind of the contract's list that says what happened; when the list has none of that class, the nearest one that is retried
 * (`infra` or `workerLost`, never `external`: the lifecycle does not retry that one, so a transient cause must not land on it).
 */
export function fitKind(name: MachineActivityName, intent: Intent, preferred?: ActivityErrorKind): ActivityErrorKind {
	const listed = contractOf(name).errors;
	if (preferred !== undefined && listed.includes(preferred)) return preferred;
	const of = (wanted: (kind: ActivityErrorKind) => boolean): ActivityErrorKind | undefined => listed.find(wanted);
	if (intent === "invalid") {
		const invalid = of((kind) => ERROR_CLASS_OF[kind] === "invalid");
		if (invalid !== undefined) return invalid;
	}
	if (intent === "external") {
		const external = of((kind) => ERROR_CLASS_OF[kind] === "external");
		if (external !== undefined) return external;
	}
	// A failure the contract has no special kind for is retried like any lost worker (the first step of a retry is a lookup).
	return of((kind) => ERROR_CLASS_OF[kind] === "infra" || ERROR_CLASS_OF[kind] === "workerLost") ?? listed[0] ?? "HeartbeatTimeout";
}

/** Maps what a layer threw to the activity error of the contract; an error of no known layer is rethrown as it is. */
export function toActivityError(name: MachineActivityName, error: unknown): unknown {
	if (error instanceof ActivityError) return error;
	const make = (kind: ActivityErrorKind, message: string): ActivityError => new ActivityError(kind, message);
	// A machine condition (worktree or adapter gone) is retried and blocks the task; it is never the task's own fault.
	if (error instanceof MachineStateError || error instanceof GitGateRefused) return make(fitKind(name, "retry", "HeartbeatTimeout"), error.message);
	if (error instanceof GitLayerError) {
		if (error.retry === "invalid") return make(fitKind(name, "invalid", "ValidationError"), error.message);
		if (error.retry === "external") return make(fitKind(name, "external", "PublishFailed"), error.message);
		return make(fitKind(name, "retry", "HeartbeatTimeout"), error.message);
	}
	if (error instanceof AdapterError) {
		// `EnvironmentFailed`: the machine's own environment (program missing, not signed in) is unusable, not the task's input.
		if (error.code === "Unclear" || error.code === "Busy" || error.code === "EnvironmentFailed") return make(fitKind(name, "retry", "HeartbeatTimeout"), error.message);
		return make(fitKind(name, "invalid", error.activityKind ?? "BadInput"), error.message);
	}
	if (error instanceof WorkerApiRefused) return make(fitKind(name, "retry", "ApiUnavailable"), error.message);
	return error;
}

export type ActivityFn<K extends MachineActivityName> = (input: unknown) => Promise<ActivityOutput<K>>;

export interface WrapDeps {
	readonly results: ResultStore;
}

export interface DefineOptions<K extends MachineActivityName> {
	/**
	 * A fact of the machine that the stored answer is valid for, appended to the contract's key (`<key>#<stamp>`): the answer is found
	 * again only while the fact is the same. PublishArtifacts uses the head commit of the branch, so an answer stored for one head is never
	 * returned for a later one (a re-publish after new commits pushes them). Read before the store is looked at.
	 */
	readonly stamp?: (input: ActivityInput<K>) => Promise<string>;
}

/** One activity under its contract. `impl` gets the parsed input and returns the contract's output. */
export function defineActivity<K extends MachineActivityName>(name: K, deps: WrapDeps, impl: (input: ActivityInput<K>) => Promise<ActivityOutput<K>>, options: DefineOptions<K> = {}): ActivityFn<K> {
	const contract = contractOf(name);
	const running = new Map<string, Promise<unknown>>();

	const run = async (parsed: ActivityInput<K>, key: string | undefined): Promise<ActivityOutput<K>> => {
		const remembered = contract.remember !== null && key !== undefined;
		if (remembered) {
			const stored = await deps.results.get(name, key);
			if (stored !== undefined) return contract.output.parse(stored) as ActivityOutput<K>;
		}
		const output = contract.output.parse(await impl(parsed)) as ActivityOutput<K>;
		if (remembered && contract.remember?.(output) === true) await deps.results.put(name, key, output);
		return output;
	};

	return async (input) => {
		const parsedInput = contract.input.safeParse(input);
		if (!parsedInput.success) throw new ActivityError("BadInput", `${name}: ${parsedInput.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
		const parsed = parsedInput.data as ActivityInput<K>;
		try {
			const base = contract.key(parsed);
			const key = base !== undefined && options.stamp !== undefined && contract.remember !== null ? `${base}#${await options.stamp(parsed)}` : base;
			if (key === undefined || contract.remember === null) return await run(parsed, key);
			// Concurrent calls of one key (a retry racing the first) share one run.
			const flight = running.get(key) ?? run(parsed, key);
			running.set(key, flight);
			try {
				return (await flight) as ActivityOutput<K>;
			} finally {
				if (running.get(key) === flight) running.delete(key);
			}
		} catch (error) {
			throw toActivityError(name, error);
		}
	};
}

/**
 * The failure Temporal sees for an activity error: its kind is the failure type, and only the classes of temporal.md that are
 * not retried are non-retryable (the workflow reads the type to pick its exit).
 */
export function asTemporalFailure(error: unknown): unknown {
	if (error instanceof ActivityError) return ApplicationFailure.create({ type: error.kind, message: error.message, nonRetryable: !error.retryable });
	return error;
}
