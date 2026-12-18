// The settings writer against a real database: each measured, derived or owner value is stored with its source (`settings.source`,
// migration 0018), a pending or violated key is not written, a rewrite replaces the source, and the Control Worker's own start check
// accepts the whole set the rules produce once every key has a value.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { controlSettingsProblems } from "../control/worker.ts";
import { migrate } from "../db/migrate.ts";
import { settingsRepo } from "../db/repo/settings.ts";
import { OWNER_INPUTS, OWNER_SOURCE, computeValues, type MeasuredInputs } from "../measure/rules.ts";
import { readWithSource, writeSettings } from "../measure/settings-writer.ts";
import { connectBench, databaseBench } from "./database-bench.ts";

const bench = databaseBench(import.meta.url);
let sql: ReturnType<typeof connectBench>;

before(async () => {
	const db = await bench;
	await migrate({ url: db.migratorUrl });
	sql = connectBench(db.migratorUrl);
});
after(async () => { await sql?.end(); });

const full = (): MeasuredInputs => {
	const rising = (base: number): number[] => Array.from({ length: 200 }, (_, i) => base + i / 100000);
	const localS: Record<string, number[]> = {};
	for (const name of ["PrepareTask", "ResolveDependencies", "SelectAgent", "ReadDecision", "RecordDecisionOutcome", "PersistTaskEvent", "NotifyUser", "CreateChildTasks", "RequestReview", "RecordRun", "RecordReview", "LoadSettings", "RecordPrecedent", "ReadBlockFacts", "ChooseBlockHandler", "CaptureRegulationVersion", "MachineLiveness"]) localS[name] = rising(0.02);
	const machineS: Record<string, number[]> = {};
	for (const name of ["PrepareWorkspace", "InspectWorkspace", "StopExecution", "UploadResults", "PublishArtifacts", "CheckBaseMerge", "CleanupWorkspace", "SweepExecutionFolders", "ReconcileMachine"]) machineS[name] = rising(0.3);
	return {
		factoryRoot: "C:/factory-root-for-the-test",
		localS,
		machineS,
		beatGapS: { MonitorExecution: rising(2), RunAutomatedChecks: rising(5) },
		livenessJitterS: rising(0.05),
		stopOrderS: { activityPath: rising(1), heartbeatPath: rising(8), killAndVerify: rising(0.5) },
		restartToFirstPollS: rising(3).slice(0, 10),
			...OWNER_INPUTS,
		worker: { heartbeatMs: 15000, monitorPollMs: 2000, checkHeartbeatMs: 5000, checkTimeoutSeconds: 1800 },
	};
};

describe("the settings writer", () => {
	it("stores every writable value with its source and skips the pending ones, naming why", async () => {
		const results = computeValues(full());
		const outcome = await writeSettings(sql, results, "report-1");
		assert.ok(outcome.written.length > 0);
		assert.ok(outcome.skipped.some((item) => item.key === "act.StartAgentExecution.S" && item.status === "pending"), "a live-dependent key is skipped as pending");
		const stored = await readWithSource(sql, ["act.PrepareTask.S", "attempt.max", "chiefEngineer.model", "act.StartAgentExecution.S"]);
		assert.equal(stored["act.PrepareTask.S"]?.source, "measure:report-1");
		assert.equal(stored["attempt.max"]?.source, OWNER_SOURCE);
		assert.equal(stored["attempt.max"]?.value, 5);
		assert.equal(stored["chiefEngineer.model"]?.value, "claude-opus-5-5");
		assert.equal(stored["act.StartAgentExecution.S"], undefined);
			const decided = await readWithSource(sql, ["registry.gateTimeoutMs", "gpu.maxSeconds", "act.RunGpuJob.S", "act.MonitorExecution.S"]);
			assert.deepEqual([decided["registry.gateTimeoutMs"]?.value, decided["registry.gateTimeoutMs"]?.source], [5000, "owner:2026-12-02"]);
			assert.deepEqual([decided["gpu.maxSeconds"]?.value, decided["gpu.maxSeconds"]?.source], [7200, "owner:2026-12-02"]);
			assert.deepEqual([decided["act.RunGpuJob.S"]?.value, decided["act.MonitorExecution.S"]?.value], [7210, 7200], "the dependent keys are derived and written");
	});

	it("replaces the source on a rewrite and leaves the Control Worker's start check with only the pending keys", async () => {
		await writeSettings(sql, computeValues(full()), "report-2");
		assert.equal((await readWithSource(sql, ["act.PrepareTask.S"]))["act.PrepareTask.S"]?.source, "measure:report-2");
		const snapshot = await settingsRepo(drizzle(sql)).snapshot((await sql<{ key: string }[]>`SELECT key FROM settings`).map((row) => row.key));
		const problems = controlSettingsProblems(snapshot).join(" ");
		assert.match(problems, /act\.StartAgentExecution\.S/);
		assert.doesNotMatch(problems, /act\.PrepareTask\.S/);
		assert.doesNotMatch(problems, /liveness\./);
		assert.doesNotMatch(problems, /attempt\.max/);
	});
});
