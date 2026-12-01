// The machine activities of the executor: one function per name of `MACHINE_ACTIVITY_LIST`, each under its contract.
import { MACHINE_ACTIVITY_NAMES, type MachineActivityName } from "../../contracts/machine-activities.ts";
import type { MachineDeps } from "./deps.ts";
import { executionActivities } from "./execution.ts";
import { resultActivities } from "./results.ts";
import { workspaceActivities } from "./workspace.ts";

export type MachineActivities = { readonly [K in MachineActivityName]: (input: unknown) => Promise<unknown> };

export function createMachineActivities(deps: MachineDeps): MachineActivities {
	const all = { ...workspaceActivities(deps), ...executionActivities(deps), ...resultActivities(deps) } as MachineActivities;
	for (const name of MACHINE_ACTIVITY_NAMES) if (typeof all[name] !== "function") throw new Error(`the machine activity ${name} has no implementation`);
	return all;
}

export type { MachineDeps } from "./deps.ts";
export { asTemporalFailure } from "./wrap.ts";
