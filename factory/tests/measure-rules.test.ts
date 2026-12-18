// Tests of the measurement harness rules (measure/stats.ts, measure/rules.ts). Expected numbers are computed by hand from
// the plan's formulas (p4-measure-plan.md section 2); the helper `withP99` builds a sample whose nearest-rank p99 (or
// maximum, n < 100) is exactly the wanted value, so the arithmetic of each row can be checked on paper.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { allTimeoutKeys } from "../control/activity-catalog.ts";
import { OWNER_INPUTS, OWNER_SOURCE, OWNER_SOURCE_DEC2, checkInvariants, computeValues, sourceOf } from "../measure/rules.ts";
import type { InvariantOptions, KeyResult, MeasuredInputs } from "../measure/rules.ts";
import { p99OrMax, percentile, summarize } from "../measure/stats.ts";

/** n values; every rank from ceil(0.99 n) up is `v`, the rest is 0.001 (so p99 is v for n >= 100 and the maximum is v). */
const withP99 = (n: number, v: number): number[] => {
	const first = Math.ceil((99 * n) / 100);
	return Array.from({ length: n }, (_, i) => (i + 1 >= first ? v : 0.001));
};

const LOCAL_MEASURED = [
	"PrepareTask", "ResolveDependencies", "SelectAgent", "ReadDecision", "RecordDecisionOutcome", "PersistTaskEvent", "NotifyUser",
	"CreateChildTasks", "RequestReview", "RecordRun", "RecordReview", "LoadSettings", "RecordPrecedent", "ReadBlockFacts", "ChooseBlockHandler",
	"CaptureRegulationVersion", "MachineLiveness",
];
const MACHINE_MEASURED = [
	"PrepareWorkspace", "InspectWorkspace", "StopExecution", "UploadResults", "PublishArtifacts", "CheckBaseMerge", "CleanupWorkspace",
	"SweepExecutionFolders", "ReconcileMachine",
];

const fullInputs = (): MeasuredInputs => {
	const localS: Record<string, number[]> = {};
	for (const name of LOCAL_MEASURED) localS[name] = withP99(200, 0.1);
	localS.PrepareTask = withP99(200, 0.5);
	localS.RecordPrecedent = withP99(100, 1.7);
	localS.AskQuestionGate = withP99(100, 0.049);
	const machineS: Record<string, number[]> = {};
	for (const name of MACHINE_MEASURED) machineS[name] = withP99(100, 0.5);
	machineS.PrepareWorkspace = withP99(100, 1.2);
	machineS.UploadResults = withP99(100, 3.0);
	machineS.StartAgentExecution = withP99(100, 0.5);
	machineS.CollectResults = withP99(100, 4);
	return {
		factoryRoot: join("base", "factory-root"),
		localS,
		machineS,
		beatGapS: { MonitorExecution: withP99(300, 3), RunAutomatedChecks: withP99(300, 4) },
		livenessJitterS: withP99(300, 0.4),
		stopOrderS: { activityPath: [1, 2, 3.5], heartbeatPath: [9, 10.5], killAndVerify: [2, 2.5] },
		restartToFirstPollS: [4, 5, 6, 7, 8, 9, 9, 9, 10, 10],
		worker: { heartbeatMs: 15000, monitorPollMs: 2000, checkHeartbeatMs: 5000, checkTimeoutSeconds: 1800 },
		gateTimeoutMs: 5000,
		gpuMaxSeconds: 7200,
		maxRunSecondsCeiling: 3600,
		live: {
			AdapterStart: [4, 6, 8, 5],
			AskChiefEngineer: [1.0, 1.5, 2.0],
			AnswerBlock: [0.3],
			chiefEngineerRunS: [20, 30, 41],
		},
	};
};

const byKey = (results: readonly KeyResult[]): Map<string, KeyResult> => new Map(results.map((r) => [r.key, r]));
const valueOf = (results: readonly KeyResult[], key: string): number | string | null | undefined => byKey(results).get(key)?.value;

test("stats: nearest-rank percentile, summarize, p99OrMax", () => {
	const ten = [5, 1, 4, 2, 3, 10, 9, 8, 7, 6];
	assert.equal(percentile(ten, 50), 5);
	assert.equal(percentile(ten, 95), 10);
	assert.equal(percentile(ten, 10), 1);
	assert.deepEqual(summarize([1, 2, 3, 4]), { n: 4, min: 1, median: 2, p95: 4, p99: 4, max: 4, mean: 2.5 });
	const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
	assert.equal(p99OrMax(hundred), 99, "n = 100: nearest-rank p99 is the 99th value");
	assert.equal(p99OrMax(hundred.slice(0, 99)), 99, "n = 99: the maximum");
	assert.equal(p99OrMax([...hundred.slice(0, 98), 500]), 500, "n = 99: the maximum is an outlier, not a percentile");
	assert.throws(() => p99OrMax([]));
	assert.throws(() => summarize([]));
	assert.throws(() => percentile([1], 0));
});

test("rules: local S, machine S, H, liveness, stop, Q, C with hand-computed values", () => {
	const r = computeValues(fullInputs());
	const expected: Array<[string, number]> = [
		// R-S-local: clamp(ceil(5 x p99), 2, 9). 5 x 0.1 = 0.5 -> floor 2; 5 x 0.5 = 2.5 -> 3; 5 x 1.7 = 8.5 -> 9
		["act.ResolveDependencies.S", 2], ["act.PrepareTask.S", 3], ["act.RecordPrecedent.S", 9],
		// R-C local: 3 x S
		["act.ResolveDependencies.C", 6], ["act.PrepareTask.C", 9], ["act.RecordPrecedent.C", 27], ["act.PersistTaskEvent.C", 6],
		// R-S-machine: max(10, ceil(5 x p99)). 6 -> 10; 2.5 -> 3 -> 10; 15 -> 15
		["act.PrepareWorkspace.S", 10], ["act.InspectWorkspace.S", 10], ["act.UploadResults.S", 15],
		// R-liveness: max(3 x 15 = 45, 15 + 5 x 0.4 = 17) = 45; interval = ceil(45 / 3) = 15
		["liveness.silenceSeconds", 45], ["liveness.intervalSeconds", 15],
		// R-Q: max(2 x 45 = 90, ceil(3 x 10) = 30) = 90
		["act.PrepareWorkspace.Q", 90], ["act.RunGpuJob.Q", 90], ["act.MonitorExecution.Q", 90], ["act.ReconcileMachine.S", 10],
		// R-C machine: Q + 3 x S
		["act.PrepareWorkspace.C", 120], ["act.UploadResults.C", 135],
		// R-H: max(15, ceil(5 x 3)) = 15; max(15, ceil(5 x 4)) = 20
		["act.MonitorExecution.H", 15], ["act.RunAutomatedChecks.H", 20],
		// R-stop: ceil(3 x max(3.5, 10.5)) = 32; floor 15 + 2.5 = 17.5 -> 18
		["stop.orderSeconds", 32],
		// R-S-live: factor 3 on the max, floor 10 for what the workflow task timeout does not bound; the chief engineer's steps (place loop, no queue) get R-C = 3 x S
		["act.AskChiefEngineer.S", 10], ["act.AskChiefEngineer.C", 30], ["act.AnswerBlock.S", 10], ["act.AnswerBlock.C", 30],
		// StartAgentExecution: the whole activity in the machine world ceil(5 x 0.5) = 3, plus the real adapter's start ceil(3 x max 8) = 24: max(10, 27) = 27; C = 90 + 3 x 27
		["act.StartAgentExecution.S", 27], ["act.StartAgentExecution.C", 171],
		// CollectResults: the whole activity in the machine world, R-S-machine over p99 4: max(10, ceil(5 x 4)) = 20; C = 90 + 60
		["act.CollectResults.S", 20], ["act.CollectResults.C", 150],
		// R-derived-by-setting: gate 5 + ceil(5 x 0.049 = 0.245) = 6, C 18; Monitor ceiling; checks 1800 + 10; gpu 7200 + 10, H max(15, 20)
		["act.AskQuestionGate.S", 6], ["act.AskQuestionGate.C", 18], ["act.MonitorExecution.S", 3600], ["act.RunAutomatedChecks.S", 1810],
		["act.RunGpuJob.S", 7210], ["act.RunGpuJob.H", 20],
		// chiefEngineer.maxSeconds = max(120, ceil(5 x 41)) = 205
		["chiefEngineer.maxSeconds", 205],
	];
	for (const [key, value] of expected) assert.equal(valueOf(r, key), value, key);
	assert.equal(byKey(r).get("act.PrepareTask.S")?.rule, "R-S-local");
	assert.equal(byKey(r).get("act.PrepareWorkspace.S")?.rule, "R-S-machine");
	assert.equal(byKey(r).get("act.StartAgentExecution.S")?.rule, "R-S-machine+adapter");
	assert.equal(byKey(r).get("act.CollectResults.S")?.rule, "R-S-machine");
	assert.equal(byKey(r).get("act.PrepareTask.S")?.statistic, "p99 of 200");
	assert.equal(byKey(r).get("act.PrepareTask.S")?.regime, "busy");
	assert.match(byKey(r).get("act.PrepareTask.S")?.detail ?? "", /2\.5/);
	assert.equal(r.find((x) => x.key === "invariants"), undefined);
});

test("rules: the factors and floors that need a second row (R-Q restart, R-stop floor, chief floor, liveness jitter)", () => {
	const a = fullInputs();
	a.restartToFirstPollS = [10, 20, 40];
	// R-Q: ceil(3 x 40) = 120 beats 2 x 45 = 90
	assert.equal(valueOf(computeValues(a), "act.PrepareWorkspace.Q"), 120);
	assert.equal(valueOf(computeValues(a), "act.PrepareWorkspace.C"), 150);
	const b = fullInputs();
	b.stopOrderS = { activityPath: [1, 2, 3.5], heartbeatPath: [1, 2], killAndVerify: [2, 2.5] };
	// ceil(3 x 3.5 = 10.5) = 11 < floor ceil(15 + 2.5) = 18
	assert.equal(valueOf(computeValues(b), "stop.orderSeconds"), 18);
	const c = fullInputs();
	c.live = { ...c.live, chiefEngineerRunS: [10, 20] };
	assert.equal(valueOf(computeValues(c), "chiefEngineer.maxSeconds"), 120, "5 x 20 = 100 < floor 120");
	const d = fullInputs();
	d.livenessJitterS = withP99(300, 6);
	// max(45, 15 + 5 x 6 = 45) = 45; with 7: 15 + 35 = 50 -> interval ceil(50 / 3) = 17
	assert.equal(valueOf(computeValues(d), "liveness.silenceSeconds"), 45);
	d.livenessJitterS = withP99(300, 7);
	const rd = computeValues(d);
	assert.equal(valueOf(rd, "liveness.silenceSeconds"), 50);
	assert.equal(valueOf(rd, "liveness.intervalSeconds"), 17);
});

test("rules: n < 100 uses the maximum, n >= 100 the nearest-rank p99", () => {
	const a = fullInputs();
	// 99 samples: 98 tiny values and one outlier 1.0 -> the maximum 1.0 -> 5 x 1.0 = 5 -> S 5. As a percentile it would be the tiny value.
	a.localS.NotifyUser = [...Array.from({ length: 98 }, () => 0.001), 1.0];
	const r = computeValues(a);
	assert.equal(valueOf(r, "act.NotifyUser.S"), 5);
	assert.equal(byKey(r).get("act.NotifyUser.S")?.statistic, "max of 99");
	// 100 samples with one outlier at rank 100: p99 is the 99th value, the outlier is ignored -> S = floor 2
	a.localS.NotifyUser = [...Array.from({ length: 99 }, () => 0.001), 1.0];
	const r2 = computeValues(a);
	assert.equal(valueOf(r2, "act.NotifyUser.S"), 2);
	assert.equal(byKey(r2).get("act.NotifyUser.S")?.statistic, "p99 of 100");
});

test("rules: a local S of 10 s or more is a violation, never clamped", () => {
	const cases: Array<[number, number | null]> = [[1.8, 9], [1.9, 9], [2.0, null], [3.0, null]];
	for (const [p99, expectedS] of cases) {
		const a = fullInputs();
		a.localS.PrepareTask = withP99(200, p99);
		const r = byKey(computeValues(a));
		const s = r.get("act.PrepareTask.S");
		assert.equal(s?.value, expectedS, `p99 ${p99}`);
		if (expectedS === null) {
			assert.equal(s?.status, "violation");
			assert.match(s?.blockedBy ?? "", /too slow for local/);
			assert.equal(r.get("act.PrepareTask.C")?.status, "pending", "C of a violating S is not computed");
		} else assert.equal(s?.status, "measured");
	}
});

// The chief engineer's steps are called by a Control Worker loop, never inside a workflow task, and one call spawns programs, so under the
// machine's working load 3 x the slowest call passes the workflow task timeout. That is no violation for them (place `loop`): the samples
// of the first live measurement (max 3.712 s and 6.508 s, docs/reports/act-measurement.md) give S 12 and 20 and C = 3 x S (no queue).
test("rules: a chief engineer step whose 3 x max is above the workflow task timeout is measured, not a violation", () => {
	const live = fullInputs();
	live.live = { ...live.live, AskChiefEngineer: [0.575, 3.712], AnswerBlock: [0.616, 6.508] };
	const r = byKey(computeValues(live));
	for (const [key, value] of [["act.AskChiefEngineer.S", 12], ["act.AskChiefEngineer.C", 36], ["act.AnswerBlock.S", 20], ["act.AnswerBlock.C", 60]] as const) {
		assert.equal(r.get(key)?.value, value, key);
		assert.notEqual(r.get(key)?.status, "violation", key);
	}
	assert.equal(r.get("act.AnswerBlock.S")?.status, "measured");
	assert.equal(r.get("act.AnswerBlock.S")?.rule, "R-S-live");
	assert.equal(r.get("act.AnswerBlock.C")?.rule, "R-C");
	assert.match(r.get("act.AnswerBlock.C")?.detail ?? "", /^3 x S 20 = 60/);
	assert.equal(r.has("act.AnswerBlock.Q"), false, "no queue, no queue wait");
	assert.equal(r.get("invariants"), undefined, "S 20 of a step is no broken invariant");
});

test("rules: the invariants hold a loop step to C >= S but not to the workflow task timeout", () => {
	assert.deepEqual(checkInvariants({ "act.AnswerBlock.S": 20, "act.AnswerBlock.C": 60 }), []);
	assert.deepEqual(checkInvariants({ "act.AnswerBlock.S": 20, "act.AnswerBlock.C": 10 }), ["act.AnswerBlock.C (10) must be >= act.AnswerBlock.S (20)"]);
	assert.deepEqual(checkInvariants({ "act.PrepareTask.S": 20, "act.PrepareTask.C": 60 }), ["act.PrepareTask.S must be below 10"]);
});

test("rules: no live samples -> pending with what is missing; machine Q stays computed", () => {
	const a = fullInputs();
	delete a.live;
	const r = byKey(computeValues(a));
	const pendingKeys = [...r.values()].filter((x) => x.status === "pending").map((x) => x.key).sort();
	assert.deepEqual(pendingKeys, [
		"act.AnswerBlock.C", "act.AnswerBlock.S", "act.AskChiefEngineer.C", "act.AskChiefEngineer.S", "act.StartAgentExecution.C",
		"act.StartAgentExecution.S", "chiefEngineer.maxSeconds",
	]);
	assert.match(r.get("act.StartAgentExecution.S")?.blockedBy ?? "", /live samples of the real adapter's start call/);
	assert.match(r.get("act.AnswerBlock.S")?.blockedBy ?? "", /live samples of AnswerBlock/);
	assert.match(r.get("act.StartAgentExecution.C")?.blockedBy ?? "", /act\.StartAgentExecution\.S is pending/);
	assert.equal(r.get("act.StartAgentExecution.Q")?.value, 90, "Q depends on silence and restart only");
	assert.equal(r.get("act.CollectResults.S")?.status, "measured", "CollectResults needs no live sample: the whole activity is timed in the machine world");
	assert.equal(r.get("act.StartAgentExecution.S")?.value, null);
});

test("rules: a live adapter call never stands in for a whole activity (CollectResults and StartAgentExecution need the machine world's samples)", () => {
	const a = fullInputs();
	delete a.machineS.CollectResults;
	delete a.machineS.StartAgentExecution;
	const r = byKey(computeValues(a));
	assert.equal(r.get("act.CollectResults.S")?.status, "pending");
	assert.match(r.get("act.CollectResults.S")?.blockedBy ?? "", /busy-regime samples of CollectResults/);
	assert.equal(r.get("act.StartAgentExecution.S")?.status, "pending");
	assert.match(r.get("act.StartAgentExecution.S")?.blockedBy ?? "", /whole StartAgentExecution activity/);
});

test("rules: unset settings -> pending (gateTimeoutMs, gpu.maxSeconds, max_run_seconds ceiling)", () => {
	const a = fullInputs();
	delete a.gateTimeoutMs;
	delete a.gpuMaxSeconds;
	delete a.maxRunSecondsCeiling;
	const r = byKey(computeValues(a));
	for (const key of ["act.AskQuestionGate.S", "act.AskQuestionGate.C", "act.MonitorExecution.S", "act.RunGpuJob.S", "act.RunGpuJob.H"]) {
		assert.equal(r.get(key)?.status, "pending", key);
	}
	assert.match(r.get("act.AskQuestionGate.S")?.blockedBy ?? "", /registry\.gateTimeoutMs is unset/);
	assert.match(r.get("act.RunGpuJob.S")?.blockedBy ?? "", /gpu\.maxSeconds is unset/);
	assert.match(r.get("act.MonitorExecution.S")?.blockedBy ?? "", /max_run_seconds ceiling/);
	assert.equal(r.get("act.RunGpuJob.Q")?.value, 90, "RunGpuJob.Q is still computed by R-Q");
	assert.equal(r.get("act.MonitorExecution.Q")?.value, 90);
	assert.equal(r.get("act.MonitorExecution.H")?.value, 15);
});

test("rules: the owner's three settings of 2 Dec are owner values with their own source, and the dependent keys derive from them", () => {
	assert.deepEqual(OWNER_INPUTS, { gateTimeoutMs: 5000, gpuMaxSeconds: 7200, maxRunSecondsCeiling: 7200 });
	assert.equal(OWNER_SOURCE_DEC2, "owner:2026-12-02");
	const r = byKey(computeValues({ ...fullInputs(), ...OWNER_INPUTS }));
	assert.equal(r.get("registry.gateTimeoutMs")?.value, 5000);
	assert.equal(r.get("gpu.maxSeconds")?.value, 7200);
	for (const key of ["registry.gateTimeoutMs", "gpu.maxSeconds"]) {
		assert.equal(r.get(key)?.status, "owner", key);
		assert.equal(sourceOf(r.get(key) as KeyResult, "rep1"), "owner:2026-12-02", key);
	}
	assert.equal(sourceOf(r.get("attempt.max") as KeyResult, "rep1"), "owner:2026-12-01", "the earlier owner values keep their source");
	assert.equal(r.get("act.MonitorExecution.S")?.value, 7200);
	assert.equal(r.get("act.RunGpuJob.S")?.value, 7210);
	for (const key of ["act.AskQuestionGate.S", "act.AskQuestionGate.C", "act.RunGpuJob.H", "act.MonitorExecution.S"]) assert.notEqual(r.get(key)?.status, "pending", key);
	assert.equal(r.get("invariants"), undefined, "the consistency checks pass");
	const without = fullInputs();
	delete without.gateTimeoutMs;
	delete without.gpuMaxSeconds;
	assert.equal(byKey(computeValues(without)).get("registry.gateTimeoutMs"), undefined, "no input, no owner row");
});

test("rules: a too-large gateTimeoutMs, missing samples and invalid samples report instead of throwing", () => {
	const a = fullInputs();
	a.gateTimeoutMs = 9000; // 9 + 1 = 10 >= 10
	assert.equal(byKey(computeValues(a)).get("act.AskQuestionGate.S")?.status, "violation");
	const b = fullInputs();
	delete b.localS.SelectAgent;
	delete b.livenessJitterS;
	b.machineS.UploadResults = [1, Number.NaN];
	const r = byKey(computeValues(b));
	assert.equal(r.get("act.SelectAgent.S")?.status, "pending");
	assert.equal(r.get("act.SelectAgent.C")?.status, "pending");
	assert.equal(r.get("liveness.silenceSeconds")?.status, "pending");
	assert.equal(r.get("liveness.intervalSeconds")?.status, "pending");
	assert.equal(r.get("act.PrepareWorkspace.Q")?.status, "pending", "Q needs the silence value");
	assert.equal(r.get("act.UploadResults.S")?.status, "violation");
	const c = fullInputs();
	c.worker.heartbeatMs = 0;
	assert.equal(byKey(computeValues(c)).get("liveness.silenceSeconds")?.status, "violation");
});

test("rules: owner values, source labels, artifacts.root", () => {
	const inputs = fullInputs();
	const r = byKey(computeValues(inputs));
	assert.equal(r.get("chiefEngineer.model")?.value, "claude-opus-5-5");
	assert.equal(r.get("attempt.max")?.value, 5);
	assert.equal(r.get("rework.maxRounds")?.value, 5);
	assert.equal(r.get("autoFix.max")?.value, 2);
	assert.equal(r.get("retention.logSeconds")?.value, 2592000);
	assert.equal(r.get("retention.artifactSeconds")?.value, 7776000);
	assert.equal(r.get("retention.executionSeconds")?.value, 604800);
	assert.equal(r.get("retention.sweepSeconds")?.value, 3600);
	assert.equal(r.get("artifacts.root")?.value, join("base", "factory-root", "artifacts"));
	assert.equal(r.get("artifacts.maxBytes")?.value, 268435456);
	assert.equal(sourceOf(r.get("artifacts.maxBytes") as KeyResult, "rep1"), "owner:2026-12-01");
	assert.equal(OWNER_SOURCE, "owner:2026-12-01");
	assert.equal(sourceOf(r.get("attempt.max") as KeyResult, "rep1"), "owner:2026-12-01");
	assert.equal(sourceOf(r.get("act.PrepareTask.S") as KeyResult, "rep1"), "measure:rep1");
	assert.equal(sourceOf(r.get("act.PrepareTask.C") as KeyResult, "rep1"), "measure:rep1");
	const pendingResult = computeValues({ ...inputs, live: undefined }).find((x) => x.status === "pending") as KeyResult;
	assert.throws(() => sourceOf(pendingResult, "rep1"));
});

test("completeness: every catalog key and every start-required key has a result; counts by kind match the plan", () => {
	const r = computeValues(fullInputs());
	const map = byKey(r);
	for (const key of allTimeoutKeys()) assert.ok(map.has(key), `no result for ${key}`);
	assert.equal(allTimeoutKeys().length, 73);
	const startRequired = [
		...allTimeoutKeys(), "liveness.silenceSeconds", "liveness.intervalSeconds", "stop.orderSeconds", "chiefEngineer.model",
		"chiefEngineer.maxSeconds", "attempt.max", "rework.maxRounds", "autoFix.max",
	];
	assert.equal(startRequired.length, 81);
	for (const key of startRequired) assert.ok(map.has(key), `no result for ${key}`);
	for (const key of ["retention.logSeconds", "retention.artifactSeconds", "retention.executionSeconds", "retention.sweepSeconds", "artifacts.root", "artifacts.maxBytes"]) {
		assert.ok(map.has(key), `no result for ${key}`);
	}
	assert.equal(r.length, 89, "81 start-required + 6 owner keys + registry.gateTimeoutMs and gpu.maxSeconds (owner decision of 2 Dec)");
	const startResults = startRequired.map((k) => map.get(k) as KeyResult);
	const count = (status: string): number => startResults.filter((x) => x.status === status).length;
	// plan section 3.5: T 30 (28, ReadBlockFacts, the read split off ChooseBlockHandler, and CheckBaseMerge) + L 5 measured, D 42 derived (CheckBaseMerge.Q and .C), O 4 owner; all full inputs, nothing pending
	assert.equal(count("measured"), 35);
	assert.equal(count("derived"), 42);
	assert.equal(count("owner"), 4);
	assert.equal(count("pending") + count("violation"), 0);
	assert.equal(r.filter((x) => x.status === "owner").length, 12, "4 start-required + 6 owner keys + the 2 settings of the owner's decision of 2 Dec");
	// every numeric result passes the invariants on its own
	const values: Record<string, unknown> = {};
	for (const x of r) values[x.key] = x.value;
	assert.deepEqual(checkInvariants(values), []);
});

// ---- invariants: one mutation per invariant ----

const goodValues = (): Record<string, unknown> => {
	const values: Record<string, unknown> = {};
	for (const x of computeValues(fullInputs())) values[x.key] = x.value;
	return values;
};
const goodOptions = (): InvariantOptions => ({
	heartbeatMs: 15000,
	p99Gap: { MonitorExecution: 3, RunAutomatedChecks: 4 },
	maxGap: { MonitorExecution: 3, RunAutomatedChecks: 4 },
	gateTimeoutMs: 5000,
	p99KillAndVerify: 2.5,
});

test("invariants: the correct map breaks none", () => {
	assert.deepEqual(checkInvariants(goodValues(), goodOptions()), []);
});

const mutations: Array<{ name: string; change: Record<string, unknown>; message: RegExp }> = [
	{ name: "C >= S", change: { "act.PrepareTask.C": 1 }, message: /act\.PrepareTask\.C \(1\) must be >= act\.PrepareTask\.S \(3\)/ },
	{ name: "Q + S <= C", change: { "act.PrepareWorkspace.Q": 200 }, message: /act\.PrepareWorkspace\.Q \+ act\.PrepareWorkspace\.S \(210\) must be <= act\.PrepareWorkspace\.C \(120\)/ },
	{ name: "local S below the workflow task timeout", change: { "act.PrepareTask.S": 10, "act.PrepareTask.C": 30 }, message: /act\.PrepareTask\.S must be below 10/ },
	{ name: "H above the SDK throttle point", change: { "act.MonitorExecution.H": 14 }, message: /act\.MonitorExecution\.H \(14\): H - min\(0\.8 x H, 60\) = 2\.8 must be >= p99 beat gap 3/ },
	{ name: "H above the maximum gap", change: { "act.RunAutomatedChecks.H": 4 }, message: /act\.RunAutomatedChecks\.H \(4\) must be above the maximum beat gap 4/ },
	{ name: "interval below silence", change: { "liveness.intervalSeconds": 45 }, message: /liveness\.intervalSeconds \(45\) must be below liveness\.silenceSeconds \(45\)/ },
	{ name: "gate S covers the gate timeout", change: { "act.AskQuestionGate.S": 4 }, message: /act\.AskQuestionGate\.S \(4\) must be >= registry\.gateTimeoutMs \/ 1000 \(5\)/ },
	{ name: "stop order covers heartbeat + kill-and-verify", change: { "stop.orderSeconds": 17 }, message: /stop\.orderSeconds \(17\) must be >= heartbeatMs \/ 1000 \+ p99 kill-and-verify \(17\.5\)/ },
	{ name: "PersistTaskEvent.C >= 1", change: { "act.PersistTaskEvent.C": 0.5, "act.PersistTaskEvent.S": 0.4 }, message: /act\.PersistTaskEvent\.C \(0\.5\) must be >= 1/ },
];
for (const m of mutations) {
	test(`invariants: broken only "${m.name}" is reported`, () => {
		const lines = checkInvariants({ ...goodValues(), ...m.change }, goodOptions());
		assert.ok(lines.some((l) => m.message.test(l)), `expected ${String(m.message)} in ${JSON.stringify(lines)}`);
	});
}

test("invariants: options-based checks are skipped without options, keys absent are not checked", () => {
	assert.deepEqual(checkInvariants({ "act.MonitorExecution.H": 1 }), []);
	assert.deepEqual(checkInvariants({}, goodOptions()), []);
});
