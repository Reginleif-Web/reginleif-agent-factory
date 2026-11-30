// History pressure (temporal.md "Continue-As-New" and "Waiting out an infrastructure outage"): one definition of "the history is
// too long" for everything that decides by it. Workflow-side module: it imports only @temporalio/workflow, so it bundles with the
// workflow code.
import { workflowInfo } from "@temporalio/workflow";

/** Global settings key: the history length (events) at which the workflow continues as new; absent means only the server's suggestion counts. */
export const HISTORY_MAX_EVENTS_KEY = "history.maxEvents";

/** The settings bound as a positive number, else null (only the server's suggestion counts). */
export const maxEventsOf = (settings: Readonly<Record<string, unknown>> | null): number | null => {
	const bound = settings?.[HISTORY_MAX_EVENTS_KEY];
	return typeof bound === "number" && Number.isFinite(bound) && bound > 0 ? bound : null;
};

/**
 * True when the history is long enough that the workflow should start a new run: the server suggests it (about 4,096 events or 4 MB, well
 * below the hard limit of 51,200 events or 50 MB that terminates the execution) or the settings bound is reached. The one predicate of
 * Continue-As-New (task.ts) and of the stretch of an infrastructure wait (task-lifecycle.ts): a wait that cannot be followed by
 * Continue-As-New spends the rest of the history slowly instead.
 */
export const historyPressed = (maxEvents: number | null): boolean => {
	const info = workflowInfo();
	return info.continueAsNewSuggested || (maxEvents !== null && info.historyLength >= maxEvents);
};

/** Patch id of the stretch (patch-gate.ts): a history recorded before kept the capped pace however long the history grew. */
export const INFRA_STRETCH_PATCH = "infra-stretch";

/**
 * Doublings of an infrastructure wait beyond its cap once the history is pressed, then constant. Source: after the pressure begins (the
 * server suggests at about 4,096 events) about 47,000 events remain to the 51,200 limit, at 6 events per failed round (measured, see
 * task-infra-outage-unbounded.test.ts); the 20 doublings cost about 120 events and make the wait 2^20 times the capped one (more than
 * 190 days at the 1 s pace floor), after which one round per such wait cannot spend the rest in any lifetime of a task. The constant
 * tail replaces an unbounded exponent (a timer is a 64-bit count of milliseconds).
 */
export const STRETCH_MAX_DOUBLINGS = 20;
