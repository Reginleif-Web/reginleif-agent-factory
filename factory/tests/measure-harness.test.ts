// The parts of the measuring harness that need no stack: the sample files and windows, the pre-flight judgement, the recorders (run inside a
// mock activity context of the Temporal SDK), the lateness of a heartbeat, the inputs read back from the files, and the report text.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, after } from "node:test";
import { MockActivityEnvironment } from "@temporalio/testing";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { judge, DEFAULT_POLICY, type PreflightFacts } from "../measure/preflight.ts";
import { activityRecorder, jitterOf, recordingRuntime, regimeFromFile } from "../measure/recorder.ts";
import { createSampleSink, readSamples, secondsOf } from "../measure/samples.ts";
import { hasWindow, readWindows, recordWindow, secondsInWindows } from "../measure/windows.ts";
import { buildInputs } from "../measure/program.ts";
import { renderReport } from "../measure/report.ts";
import { computeValues } from "../measure/rules.ts";
import type { OwnedDir } from "../deploy/owned.ts";

const scratches: OwnedDir[] = [];
const dir = async (): Promise<string> => { const made = await makeScratch("af-measure-test-"); scratches.push(made); return made.path; };
after(async () => { for (const made of scratches) await disposeScratch(made); });

describe("sample files", () => {
	it("writes one line per sample, reads them back, refuses a negative duration and names a damaged line", async () => {
		const file = join(await dir(), "s.jsonl");
		const sink = createSampleSink(file, () => new Date("2026-01-01T00:00:00Z"));
		sink.add({ key: "A", kind: "S", seconds: 0.25, regime: "busy" });
		sink.add({ key: "A", kind: "S", seconds: 0.5, regime: "idle" });
		assert.deepEqual(secondsOf(readSamples(file), "A", "S", "busy"), [0.25]);
		assert.throws(() => sink.add({ key: "A", kind: "S", seconds: -1, regime: "busy" }), RangeError);
		appendFileSync(file, "not json\n");
		assert.throws(() => readSamples(file), /line 3 is not a sample/);
	});

	it("counts only the samples of an activity inside a window of its own case and regime", async () => {
		const base = await dir();
		const samples = join(base, "s.jsonl");
		const windows = join(base, "w.jsonl");
		const sink = createSampleSink(samples);
		sink.add({ key: "Prepare", kind: "S", seconds: 1, regime: "busy", at: "2026-01-01T00:00:05.000Z" }); // setup call inside another case
		sink.add({ key: "Prepare", kind: "S", seconds: 2, regime: "busy", at: "2026-01-01T00:01:05.000Z" }); // its own case
		sink.add({ key: "Prepare", kind: "S", seconds: 3, regime: "idle", at: "2026-01-01T00:01:06.000Z" }); // right time, other regime
		recordWindow(windows, { case: "Stop", regime: "busy", from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T00:00:10.000Z" });
		recordWindow(windows, { case: "Prepare", regime: "busy", from: "2026-01-01T00:01:00.000Z", to: "2026-01-01T00:01:10.000Z" });
		const read = readSamples(samples);
		assert.deepEqual(secondsInWindows(read, readWindows(windows), "Prepare", "S", "busy"), [2]);
		assert.equal(hasWindow(readWindows(windows), "Prepare", "busy"), true);
		assert.equal(hasWindow(readWindows(windows), "Prepare", "idle"), false);
	});
});

describe("pre-flight", () => {
	const quiet: PreflightFacts = { cpuLoads: [3, 5, 4, 6, 2], busiest: [], processes: [{ name: "node.exe", pid: 10, command: "node measure/main.ts --out x" }], onBattery: false, cores: 16 };
	it("accepts a quiet machine and ignores the processes of the run itself", () => {
		assert.equal(judge(quiet, DEFAULT_POLICY, new Set([10])).ok, true);
	});
	it("refuses a busy CPU, a peak, battery, a refused program and another test run, and names what runs", () => {
		assert.match(judge({ ...quiet, cpuLoads: [40, 50, 45] }).reasons.join(), /CPU is busy/);
		assert.match(judge({ ...quiet, cpuLoads: [2, 2, 60, 2] }).reasons.join(), /peaks at 60/);
		assert.match(judge({ ...quiet, onBattery: true }).reasons.join(), /battery/);
		assert.match(judge({ ...quiet, processes: [{ name: "Unity.exe", pid: 7, command: "" }] }).reasons.join(), /Unity\.exe \(pid 7\)/);
		const other = judge({ ...quiet, processes: [{ name: "node.exe", pid: 99, command: "node --test --test-concurrency=1 tests/a.test.ts" }] });
		assert.equal(other.ok, false);
		assert.match(other.running.join(), /pid 99/);
		assert.equal(judge({ ...quiet, cpuLoads: [] }).ok, false);
	});
});

describe("recorders", () => {
	it("records S of an activity (also when it fails) with its regime and attempt", async () => {
		const base = await dir();
		const file = join(base, "s.jsonl");
		const regimeFile = join(base, "regime.txt");
		writeFileSync(regimeFile, "busy");
		const ticks = [10, 10.5];
		const factory = activityRecorder(createSampleSink(file), regimeFromFile(regimeFile), () => ticks.shift() as number);
		const env = new MockActivityEnvironment({ activityType: "Thing", attempt: 2, isLocal: true });
		const inbound = factory(env.context).inbound!;
		await assert.rejects(env.run(async () => inbound.execute!({ args: [], headers: {} }, async () => { throw new Error("boom"); })), /boom/);
		const [sample] = readSamples(file);
		assert.deepEqual([sample?.key, sample?.kind, sample?.seconds, sample?.regime, sample?.attempt], ["Thing", "S", 0.5, "busy", 2]);
	});

	it("records the gap between two heartbeats of one execution and none for the first", async () => {
		const base = await dir();
		const file = join(base, "g.jsonl");
		const beats: unknown[] = [];
		const times = [100, 102, 107];
		const env = new MockActivityEnvironment({ activityType: "MonitorExecution" });
		const runtime = recordingRuntime(() => ({ heartbeat: (details) => beats.push(details), signal: undefined, previousDetails: () => undefined }), createSampleSink(file), () => "idle", () => times.shift() as number);
		await env.run(async () => { const rt = runtime(); rt.heartbeat(1); rt.heartbeat(2); rt.heartbeat(3); });
		assert.deepEqual(beats, [1, 2, 3]);
		assert.deepEqual(secondsOf(readSamples(file), "MonitorExecution", "gap", "idle"), [2, 5]);
	});

	it("turns arrival times into the lateness over the nominal period", () => {
		assert.deepEqual(jitterOf([0, 1, 2.5, 3.5], 1).map((x) => Number(x.toFixed(6))), [0, 0.5, 0]);
		assert.deepEqual(jitterOf([5], 1), []);
	});
});

describe("inputs and report", () => {
	it("reads the inputs for the rules back from the files and renders a report that names every key", async () => {
		const base = await dir();
		const files = { samples: join(base, "s.jsonl"), windows: join(base, "w.jsonl"), findings: join(base, "f.log") };
		const sink = createSampleSink(files.samples);
		for (let i = 0; i < 200; i++) sink.add({ key: "PrepareTask", kind: "S", seconds: 0.01 + i / 100000, regime: "busy", at: "2026-01-01T00:00:01.000Z" });
		recordWindow(files.windows, { case: "PrepareTask", regime: "busy", from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T00:00:02.000Z" });
		for (let i = 0; i < 3; i++) sink.add({ key: "order:activity", kind: "order", seconds: 2, regime: "busy" });
		const inputs = buildInputs(files, join(base, "factory"), { heartbeatMs: 15000, monitorPollMs: 2000, checkHeartbeatMs: 5000, checkTimeoutSeconds: 1800 });
		assert.equal(inputs.localS.PrepareTask?.length, 200);
		assert.deepEqual(inputs.stopOrderS.activityPath, [2, 2, 2]);
		const values = computeValues(inputs);
		const prepareTask = values.find((result) => result.key === "act.PrepareTask.S");
		assert.equal(prepareTask?.status, "measured");
		writeFileSync(files.findings, "a finding\n");
		const text = renderReport({ reportId: "t1", values, inputs, files, stack: { postgres: "16", temporalNamespace: "ns" } });
		for (const result of values) assert.ok(text.includes(`\`${result.key}\``), `the report names ${result.key}`);
		assert.match(text, /measure:t1/);
		assert.match(text, /- a finding/);
		assert.match(text, /no handler for `POST \/runs\/\{run_id\}\/artifacts`/);
	});
});

void mkdtempSync;
void tmpdir;
