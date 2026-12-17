import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acceptanceSettings, reportSettings } from "../measure/accept/compose.ts";
import { ACTIVITIES, invalidTimeoutKeys, settingKey, WORKFLOW_TASK_TIMEOUT_SECONDS, type ActivityName, type TimeoutKind } from "../control/activity-catalog.ts";
import { ATTEMPTS, LIVE_FACTOR } from "../measure/rules.ts";
import { fakeAcceptanceSettings, LOADED_COLLECT_RESULTS_SECONDS } from "./acceptance-settings-fixture.ts";

const releaseDir = fileURLToPath(new URL("../..", import.meta.url));
test("fake-agent acceptance seeds every required timeout without inventing pending live measurements", () => {
	const report = reportSettings(releaseDir);
	const settings = acceptanceSettings({ releaseDir, model: "fake", artifactsRoot: "artifacts", settingsOverrides: fakeAcceptanceSettings(report) });
	assert.deepEqual(invalidTimeoutKeys(settings), []);
	assert.equal(settings["chiefEngineer.maxSeconds"], settings["act.AskChiefEngineer.S"]);
	for (const [key, value] of Object.entries(report)) {
		// Model/artifact path are explicit acceptance-run inputs, not timeout overrides.
		if (key !== "chiefEngineer.model" && key !== "artifacts.root") assert.equal(settings[key], value, key);
	}
	const live = acceptanceSettings({ releaseDir, model: "real", artifactsRoot: "artifacts" });
	assert.equal(live["chiefEngineer.maxSeconds"], report["chiefEngineer.maxSeconds"]);
	for (const key of invalidTimeoutKeys(report)) assert.equal(live[key], undefined, key);
});

// The class behind the e2e-lifecycle flake ("Not enough time to schedule next retry before activity ScheduleToClose timeout"): a pending machine
// activity got the flat bench 7 s for S and for C, so an attempt that ran out its S left no time for a retry, and C was below the queue wait Q.
test("fake-agent acceptance gives every pending activity room for a slow attempt and a retry, the way the live rules do", () => {
	const report = reportSettings(releaseDir);
	const pending = invalidTimeoutKeys(report);
	assert.ok(pending.some((key) => key === "act.CollectResults.S") && pending.some((key) => key === "act.CollectResults.C"), "the report still has CollectResults pending (else this guard has nothing to guard)");
	const filled = { ...report, ...fakeAcceptanceSettings(report) };
	for (const name of Object.keys(ACTIVITIES) as ActivityName[]) {
		const kinds: readonly TimeoutKind[] = ACTIVITIES[name].kinds;
		if (!kinds.includes("S") || !kinds.includes("C") || !pending.includes(settingKey(name, "S"))) continue;
		const s = filled[settingKey(name, "S")] as number;
		const c = filled[settingKey(name, "C")] as number;
		const q = kinds.includes("Q") ? (filled[settingKey(name, "Q")] as number) : 0;
		// R-C: C = Q + 3 x S. So the queue wait and every one of the 3 attempts fit, and an attempt that used its whole S can be retried.
		assert.equal(c, q + ATTEMPTS * s, `${name}: C follows R-C`);
		assert.ok(c - q - s >= s, `${name}: after one attempt that ran out its S, a full retry still fits before C`);
		if (ACTIVITIES[name].place === "local") assert.ok(s < WORKFLOW_TASK_TIMEOUT_SECONDS, `${name}: a local S stays below the workflow task timeout`);
	}
	// A CollectResults of the slowest loaded run (13.8 s) finishes inside the S of the fake-agent settings.
	assert.ok((filled["act.CollectResults.S"] as number) >= LOADED_COLLECT_RESULTS_SECONDS * LIVE_FACTOR, "S covers 3 x the slowest loaded CollectResults");
});
