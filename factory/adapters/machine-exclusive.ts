// Adapter types that allow ONE job at a time on a machine (agent-adapters.md "Routing"). Data only, so that routing (control/routing.ts, which
// never imports adapter code) and the adapter agree on one list. The Codex adapter enforces the rule in `start` (adapters/codex/adapter.ts: the
// login file must not be shared by concurrent jobs); routing reads this list to count the rule as a limit of the machine, so a second Codex task
// is not routed to a machine that holds a Codex job. An adapter type is the provider's name (the `adapters` list a machine registers with).
export const MACHINE_EXCLUSIVE_ADAPTER_TYPES: readonly string[] = ["codex"];

/** Jobs of one machine-exclusive adapter type a machine may hold at once. */
export const MACHINE_EXCLUSIVE_LIMIT = 1;

export const isMachineExclusive = (adapterType: string | null): boolean => adapterType !== null && MACHINE_EXCLUSIVE_ADAPTER_TYPES.includes(adapterType);

/** The claim key of a machine-exclusive adapter on one machine. */
export const exclusiveKey = (adapterType: string, workerId: string): string => `${adapterType}@${workerId}`;
