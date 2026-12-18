import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acceptanceSettings, reportSettings } from "../measure/accept/compose.ts";
import { ACTIVITIES, invalidTimeoutKeys, settingKey, WORKFLOW_TASK_TIMEOUT_SECONDS, type ActivityName, type TimeoutKind } from "../control/activity-catalog.ts";
import { ATTEMPTS, LIVE_FACTOR } from "../measure/rules.ts";
import { fakeAcceptanceSettings, LOADED_COLLECT_RESULTS_SECONDS } from "./acceptance-settings-fixture.ts";
import { stubSettings } from "./temporal/task-stub.ts";

const releaseDir = fileURLToPath(new URL("../..", import.meta.url));

/** The two CollectResults timeouts the fake-agent lifecycle sets itself, whatever the report holds (see the test below). */
const COLLECT_KEYS: readonly string[] = ["act.CollectResults.S", "act.CollectResults.C"];

/** The report with the S and C of every activity taken out: what a report with every live measurement still pending looks like (Q, H and the owner's values stay). */
const withEveryLiveKeyPending = (report: Readonly<Record<string, unknown>>): Record<string, unknown> =>
	Object.fromEntries(Object.entries(report).filter(([key]) => !/^act\.[A-Za-z]+\.[SC]$/u.test(key) && key !== "chiefEngineer.maxSeconds"));

/**
 * What the fixture's values must keep, for whatever the report holds: for each activity whose S the report leaves pending, C follows R-C (Q + 3 x S), a full retry
 * still fits after an attempt that used its whole S, and a local S stays below the workflow task timeout; a CollectResults left pending covers 3 x the slowest
 * loaded sample. A measured key is the report's and is never checked here (the rules own it).
 */
const roomProblems = (report: Readonly<Record<string, unknown>>, fixture: Readonly<Record<string, unknown>>): string[] => {
	const pending = invalidTimeoutKeys(report);
	const filled = { ...report, ...fixture };
	const problems: string[] = [];
	for (const name of Object.keys(ACTIVITIES) as ActivityName[]) {
		const kinds: readonly TimeoutKind[] = ACTIVITIES[name].kinds;
		if (!kinds.includes("S") || !kinds.includes("C") || !pending.includes(settingKey(name, "S"))) continue;
		const s = filled[settingKey(name, "S")] as number;
		const c = filled[settingKey(name, "C")] as number;
		const q = kinds.includes("Q") ? (filled[settingKey(name, "Q")] as number) : 0;
		// R-C: C = Q + 3 x S. So the queue wait and every one of the 3 attempts fit, and an attempt that used its whole S can be retried.
		if (c !== q + ATTEMPTS * s) problems.push(`${name}: C ${c} does not follow R-C (Q ${q} + ${ATTEMPTS} x S ${s})`);
		if (!(c - q - s >= s)) problems.push(`${name}: after one attempt that ran out its S ${s}, a full retry does not fit before C ${c}`);
		if (ACTIVITIES[name].place === "local" && !(s < WORKFLOW_TASK_TIMEOUT_SECONDS)) problems.push(`${name}: a local S ${s} is not below the workflow task timeout`);
	}
	// A CollectResults of the slowest loaded run (13.8 s) finishes inside the S of the fake-agent settings.
	if (pending.includes("act.CollectResults.S") && !((filled["act.CollectResults.S"] as number) >= LOADED_COLLECT_RESULTS_SECONDS * LIVE_FACTOR)) problems.push("CollectResults: S does not cover 3 x the slowest loaded sample");
	return problems;
};

test("fake-agent acceptance seeds every required timeout without inventing pending live measurements", () => {
	const report = reportSettings(releaseDir);
	const settings = acceptanceSettings({ releaseDir, model: "fake", artifactsRoot: "artifacts", settingsOverrides: fakeAcceptanceSettings(report) });
	assert.deepEqual(invalidTimeoutKeys(settings), []);
	// A measured ceiling is the report's; only a missing one falls back to the engineer's S (the engineer is not run in the fake lifecycle).
	assert.equal(settings["chiefEngineer.maxSeconds"], report["chiefEngineer.maxSeconds"] ?? settings["act.AskChiefEngineer.S"]);
	for (const [key, value] of Object.entries(report)) {
		// Model/artifact path are explicit acceptance-run inputs, not timeout overrides.
		if (key !== "chiefEngineer.model" && key !== "artifacts.root" && !COLLECT_KEYS.includes(key)) assert.equal(settings[key], value, key);
	}
	const live = acceptanceSettings({ releaseDir, model: "real", artifactsRoot: "artifacts" });
	assert.equal(live["chiefEngineer.maxSeconds"], report["chiefEngineer.maxSeconds"]);
	for (const key of invalidTimeoutKeys(report)) assert.equal(live[key], undefined, key);
});

// The fixture must follow the report: for a report with every key measured it adds nothing to the timeouts, and for a report with live keys
// still pending (an earlier or a partial run) it fills them by the live rules. Both are checked, so the test is right for any state of the report.
test("fake-agent acceptance fixture fills only what the report leaves pending", () => {
	const report = reportSettings(releaseDir);
	const pending = invalidTimeoutKeys(report);
	const own = fakeAcceptanceSettings(report);
	for (const key of Object.keys(own)) assert.ok(pending.includes(key) || key === "chiefEngineer.maxSeconds" || COLLECT_KEYS.includes(key), `${key} is set by the fixture although the report holds it`);
	if (report["chiefEngineer.maxSeconds"] !== undefined) assert.equal("chiefEngineer.maxSeconds" in own, false, "a measured ceiling is never replaced");
	const bare = withEveryLiveKeyPending(report);
	const bareOwn = fakeAcceptanceSettings(bare);
	assert.deepEqual(invalidTimeoutKeys({ ...bare, ...bareOwn }), [], "every key the report leaves pending is filled");
	assert.equal(bareOwn["chiefEngineer.maxSeconds"], bare["act.AskChiefEngineer.S"] ?? stubSettings()["act.AskChiefEngineer.S"], "a missing ceiling falls back to the engineer's S");
});

// The class behind the e2e-lifecycle flake ("Not enough time to schedule next retry before activity ScheduleToClose timeout"): a pending machine
// activity got the flat bench 7 s for S and for C, so an attempt that ran out its S left no time for a retry, and C was below the queue wait Q.
test("fake-agent acceptance gives every pending activity room for a slow attempt and a retry, the way the live rules do", () => {
	const report = reportSettings(releaseDir);
	assert.deepEqual(roomProblems(report, fakeAcceptanceSettings(report)), []);
	// The same property over a report whose live keys are all pending, so the guard has something to guard whatever the committed report holds.
	const bare = withEveryLiveKeyPending(report);
	assert.ok(invalidTimeoutKeys(bare).includes("act.CollectResults.S") && invalidTimeoutKeys(bare).includes("act.CollectResults.C"), "the stripped report has CollectResults pending");
	assert.deepEqual(roomProblems(bare, fakeAcceptanceSettings(bare)), []);
});

// The class behind the second e2e-lifecycle flake in the full suite ("one collect per run": CollectResults ran 4 times for one implementer run, every
// attempt past the report's S of 10 s). The report's CollectResults sample (max 0.102 s) timed only the adapter's collectResult (measure/live/driver.ts),
// while the activity also verifies the run's unit three times behind the Git gate, commits what the implementer left and reads the changes: 5.7 s
// alone on this machine for the fake lifecycle's implementer, over 10 s with other test files running. So the S of the report is not a bound for
// the work the lifecycle test does, however it is measured or pending; the fake-agent settings give the activity its own S by the live rule.
test("fake-agent acceptance gives CollectResults room for the work of an implementer's collect even when the report holds a smaller S", () => {
	const report = reportSettings(releaseDir);
	const measuredSmall = { ...report, "act.CollectResults.S": 10, "act.CollectResults.C": 350 };
	const settings: Record<string, unknown> = { ...measuredSmall, ...fakeAcceptanceSettings(measuredSmall) };
	const s = settings["act.CollectResults.S"] as number;
	assert.ok(s >= Math.ceil(LOADED_COLLECT_RESULTS_SECONDS * LIVE_FACTOR), `S ${s} does not cover 3 x the slowest loaded sample`);
	assert.equal(settings["act.CollectResults.C"], (settings["act.CollectResults.Q"] as number) + ATTEMPTS * s, "C follows R-C");
	assert.deepEqual(invalidTimeoutKeys(settings), []);
});

// The guard fails on values that break the rules: C of the flat bench (S = C, no room for a retry, below Q) and an S below the loaded sample.
test("the room check fails on values that break R-C or the retry", () => {
	const bare = withEveryLiveKeyPending(reportSettings(releaseDir));
	const good = fakeAcceptanceSettings(bare);
	const flat = { ...good, "act.CollectResults.S": 7, "act.CollectResults.C": 7 };
	const problems = roomProblems(bare, flat);
	assert.ok(problems.some((line) => line.startsWith("CollectResults: C 7 does not follow R-C")), problems.join("; "));
	assert.ok(problems.some((line) => line.includes("a full retry does not fit")), problems.join("; "));
	assert.ok(problems.some((line) => line.includes("does not cover 3 x the slowest")), problems.join("; "));
	const noRetry = { ...good, "act.CollectResults.C": (bare["act.CollectResults.Q"] as number) + (good["act.CollectResults.S"] as number) };
	assert.ok(roomProblems(bare, noRetry).some((line) => line.includes("does not follow R-C")));
});
