import { ACTIVITIES, invalidTimeoutKeys, placeHasQueue, settingKey, type ActivityName, type TimeoutKind } from "../control/activity-catalog.ts";
import { ATTEMPTS, LIVE_FACTOR, MACHINE_FLOOR_S } from "../measure/rules.ts";
import { stubSettings } from "./temporal/task-stub.ts";

/**
 * The slowest CollectResults of an implementer run seen on a loaded machine: 13.812 s (e2e-lifecycle test, Windows, 24 logical cores, 22 CPU
 * spinners running; the call commits what the agent left and reads the changes from Git). Another run in the same load took 2.1 s (the planner's,
 * nothing to commit). StartAgentExecution is far quicker (0.16 s in the same runs), so one S for the pending machine activities stays above both.
 */
export const LOADED_COLLECT_RESULTS_SECONDS = 13.812;

const keyOf = (key: string): { name: ActivityName; kind: TimeoutKind } => {
	const [, name, kind] = /^act\.([A-Za-z]+)\.([SQHC])$/u.exec(key) ?? [];
	return { name: name as ActivityName, kind: kind as TimeoutKind };
};

/**
 * Fake agents only: fill the report's pending rows. The values follow the same rules as a live measurement (measure/rules.ts), never a flat filler:
 *  - a local activity keeps the bench S (the stubs never wait, and it stays below the workflow task timeout), C = 3 x S (R-C);
 *  - a machine activity does real work (Git, files), so its S is R-S-live over the slowest loaded sample above: max(10, ceil(3 x sample)),
 *    and its C is R-C: Q + 3 x S (Q is the report's, the queue wait that C includes).
 * A flat 7 s for S and C left no room for a retry (C - S = 0) and was shorter than the queue wait Q, so a CollectResults that took 13.8 s under load
 * ended as "Not enough time to schedule next retry before activity ScheduleToClose timeout".
 * The engineer is not run in this lifecycle; its required ceiling uses the bench S of AskChiefEngineer. Real acceptance gets no fallback for missing
 * live measurements.
 */
export const fakeAcceptanceSettings = (report: Readonly<Record<string, unknown>>): Record<string, unknown> => {
	const bench = stubSettings();
	const machineS = Math.max(MACHINE_FLOOR_S, Math.ceil(LIVE_FACTOR * LOADED_COLLECT_RESULTS_SECONDS));
	const sOf = (name: ActivityName): number => (!placeHasQueue(ACTIVITIES[name].place) ? (bench[settingKey(name, "S")] as number) : machineS);
	const missing: Record<string, unknown> = {};
	for (const key of invalidTimeoutKeys(report)) {
		const { name, kind } = keyOf(key);
		if (kind === "S") missing[key] = sOf(name);
		else if (kind === "C") {
			const queue = !placeHasQueue(ACTIVITIES[name].place) ? 0 : (report[settingKey(name, "Q")] ?? bench[settingKey(name, "Q")]);
			missing[key] = (queue as number) + ATTEMPTS * sOf(name);
		} else missing[key] = bench[key];
	}
	// CollectResults is set whatever the report holds. The report's sample timed only the adapter's collectResult (measure/live/driver.ts), while the
	// activity also verifies the run's unit three times behind the Git gate, commits what the implementer left and reads the changes: 5.7 s alone, 9.5 s
	// with two other git-heavy test files running (e2e-lifecycle, Windows, 24 logical cores). The report's S of 10 s was crossed three attempts in a row in
	// the full suite, so the activity ran four times for one run ("one collect per run").
	const collectQueue = (report[settingKey("CollectResults", "Q")] ?? bench[settingKey("CollectResults", "Q")]) as number;
	const collect = { [settingKey("CollectResults", "S")]: machineS, [settingKey("CollectResults", "C")]: collectQueue + ATTEMPTS * machineS };
	return { ...missing, ...collect, ...(report["chiefEngineer.maxSeconds"] === undefined ? { "chiefEngineer.maxSeconds": report["act.AskChiefEngineer.S"] ?? bench["act.AskChiefEngineer.S"] } : {}) };
};
