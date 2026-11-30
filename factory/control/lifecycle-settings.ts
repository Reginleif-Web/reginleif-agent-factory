// Loop bounds of TaskWorkflow's lifecycle (database.md policy columns max_attempts, max_rework_rounds, max_auto_fixes, read as
// settings through LoadSettings). Their numbers are set in the phase that measures them, so no default is set here: the workflow
// fails closed on an absent one (0 allowed runs), and the Control Worker does not start while one is absent, the same rule as for
// `act.*` and `liveness.*` (factory/control/worker.ts). Pure module: the workflow bundle imports the key names from here too.
export const ATTEMPT_MAX_KEY = "attempt.max";
export const REWORK_MAX_ROUNDS_KEY = "rework.maxRounds";
/** How many repair runs of a mandatory check that did not run (D26) before BLOCKED `check_environment`. */
export const AUTO_FIX_MAX_KEY = "autoFix.max";

/** Bounds that must be a positive number: a loop allowed zero rounds never runs. */
export const POSITIVE_LIFECYCLE_KEYS: readonly string[] = [ATTEMPT_MAX_KEY, REWORK_MAX_ROUNDS_KEY];
/** Bounds where 0 is a configured value (`autoFix.max = 0` turns auto-fixing off), so only an absent or negative one is invalid. */
export const NON_NEGATIVE_LIFECYCLE_KEYS: readonly string[] = [AUTO_FIX_MAX_KEY];
export const REQUIRED_LIFECYCLE_KEYS: readonly string[] = [...POSITIVE_LIFECYCLE_KEYS, ...NON_NEGATIVE_LIFECYCLE_KEYS];

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The required lifecycle keys that are absent or out of range (all of them, not the first). */
export const invalidLifecycleKeys = (snapshot: Readonly<Record<string, unknown>>): string[] => [
	...POSITIVE_LIFECYCLE_KEYS.filter((key) => !isNumber(snapshot[key]) || (snapshot[key] as number) <= 0),
	...NON_NEGATIVE_LIFECYCLE_KEYS.filter((key) => !isNumber(snapshot[key]) || (snapshot[key] as number) < 0),
];

/** One problem line naming the invalid lifecycle keys, or none. */
export const lifecycleSettingsProblems = (snapshot: Readonly<Record<string, unknown>>): string[] => {
	const invalid = invalidLifecycleKeys(snapshot);
	return invalid.length > 0 ? [`unset or invalid settings: ${invalid.join(", ")}`] : [];
};
