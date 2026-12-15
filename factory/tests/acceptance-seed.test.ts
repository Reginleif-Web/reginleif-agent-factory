import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acceptanceSettings, reportSettings } from "../measure/accept/compose.ts";
import { invalidTimeoutKeys } from "../control/activity-catalog.ts";
import { fakeAcceptanceSettings } from "./acceptance-settings-fixture.ts";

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
