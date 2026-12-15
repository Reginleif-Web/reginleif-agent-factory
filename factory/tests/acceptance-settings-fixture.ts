import { invalidTimeoutKeys } from "../control/activity-catalog.ts";
import { stubSettings } from "./temporal/task-stub.ts";

/** Fake agents only: fill pending report rows from the existing Temporal bench's positive timeout fixture.
 * Preserve measured values. The engineer is not run in this lifecycle; its required ceiling uses that same bench S.
 * Real acceptance gets no fallback for missing live measurements. */
export const fakeAcceptanceSettings = (report: Readonly<Record<string, unknown>>): Record<string, unknown> => {
	const bench = stubSettings();
	const missing = Object.fromEntries(invalidTimeoutKeys(report).map(key => [key, bench[key]]));
	return { ...missing, ...(report["chiefEngineer.maxSeconds"] === undefined ? { "chiefEngineer.maxSeconds": report["act.AskChiefEngineer.S"] ?? bench["act.AskChiefEngineer.S"] } : {}) };
};
