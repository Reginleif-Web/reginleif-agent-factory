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
import { createCaseLoadMeter, readLoads, recordLoad, topProcesses, type CpuTimes, type ProcSnapshot } from "../measure/case-load.ts";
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
	it("refuses battery power and another test or measurement run, and names what runs", () => {
		assert.match(judge({ ...quiet, onBattery: true }).reasons.join(), /battery/);
		for (const command of ["node --test --test-concurrency=1 tests/a.test.ts", "node measure/main.ts --out x", "node measure/live/main.ts --out y", "tsc --noEmit"]) {
			const other = judge({ ...quiet, processes: [{ name: "node.exe", pid: 99, command }] });
			assert.equal(other.ok, false, command);
			assert.match(other.running.join(), /pid 99/);
		}
	});
	it("does not refuse working load: a busy CPU, a peak, an emulator or an engine only go into the record", () => {
		const loaded = judge({
			...quiet,
			cpuLoads: [60, 85, 70],
			busiest: [{ name: "qemu-system-x86_64", pid: 7, command: "qemu-system-x86_64 -avd x", cpuPercent: 40 }],
			processes: [...quiet.processes, { name: "qemu-system-x86_64.exe", pid: 7, command: "qemu-system-x86_64.exe -avd Pixel -no-snapshot" }, { name: "Unity.exe", pid: 8, command: "Unity.exe -projectPath x" }, { name: "UnrealEditor.exe", pid: 9, command: "UnrealEditor.exe x.uproject" }],
		}, DEFAULT_POLICY, new Set([10]));
		assert.equal(loaded.ok, true);
		assert.deepEqual(loaded.reasons, []);
		assert.deepEqual(loaded.background.programs, ["qemu-system-x86_64.exe (pid 7)", "Unity.exe (pid 8)", "UnrealEditor.exe (pid 9)"]);
		assert.match(loaded.background.busyProcesses.join(), /qemu-system-x86_64 \(pid 7\) 40 percent/);
		assert.equal(loaded.background.peakCpuPercent, 85);
		assert.ok(Math.abs(loaded.background.meanCpuPercent - 71.666) < 0.01);
		assert.equal(judge({ ...quiet, cpuLoads: [] }, DEFAULT_POLICY, new Set([10])).ok, true);
	});
	it("does not count the launcher shell of the run, nor the processes below it, as another run; its other children still count", () => {
		const processes = [
			{ name: "powershell.exe", pid: 20, ppid: 1, command: "powershell -Command node measure/main.ts --out x" },
			{ name: "node.exe", pid: 21, ppid: 20, command: "node measure/main.ts --out x" },
			{ name: "node.exe", pid: 22, ppid: 21, command: "node measure/main.ts child" },
			{ name: "node.exe", pid: 30, ppid: 1, command: "node measure/main.ts --out other" },
		];
		const verdict = judge({ ...quiet, processes }, DEFAULT_POLICY, new Set([21]));
		assert.equal(verdict.ok, false);
		assert.deepEqual(verdict.running, ["pid 30 node measure/main.ts --out other"]);
		assert.equal(judge({ ...quiet, processes: processes.slice(0, 3) }, DEFAULT_POLICY, new Set([21])).ok, true);
	});
});

describe("load of a case", () => {
	const snap = (atMs: number, procs: { pid: number; ppid: number; name: string; cpuSeconds: number }[]): ProcSnapshot => ({ atMs, procs: procs.map((p) => ({ ...p, command: `${p.name} cmd` })) });
	it("reports the machine's CPU mean and peak and the five busiest processes outside the run's tree", async () => {
		const readings: CpuTimes[] = [{ idle: 0, total: 0 }, { idle: 90, total: 100 }, { idle: 100, total: 200 }, { idle: 150, total: 300 }];
		const snapshots = [
			snap(0, [{ pid: 1, ppid: 0, name: "run.exe", cpuSeconds: 1 }, { pid: 2, ppid: 1, name: "spin.exe", cpuSeconds: 0 }, { pid: 10, ppid: 0, name: "qemu.exe", cpuSeconds: 100 }, { pid: 11, ppid: 0, name: "idle.exe", cpuSeconds: 5 }]),
			snap(10_000, [{ pid: 1, ppid: 0, name: "run.exe", cpuSeconds: 3 }, { pid: 2, ppid: 1, name: "spin.exe", cpuSeconds: 10 }, { pid: 10, ppid: 0, name: "qemu.exe", cpuSeconds: 120 }, { pid: 11, ppid: 0, name: "idle.exe", cpuSeconds: 5 }, { pid: 12, ppid: 0, name: "new.exe", cpuSeconds: 4 }]),
		];
		const meter = createCaseLoadMeter({ cpuTimes: () => readings.shift() as CpuTimes, procs: async () => snapshots.shift() as ProcSnapshot, cores: 4, rootPid: 1 });
		await meter.start();
		meter.sample();
		meter.sample();
		const load = await meter.finish();
		assert.equal(load.cpuSamples, 3);
		assert.equal(load.cpuMaxPercent, 90);
		assert.ok(Math.abs(load.cpuMeanPercent - (1 - 150 / 300) * 100) < 1e-9);
		// Outside the run: qemu used 20 s and new.exe 4 s over 10 s on 4 cores, the run's own run.exe and spin.exe not counted.
		assert.deepEqual(load.top.map((item) => [item.name, Number(item.cpuPercent.toFixed(1))]), [["qemu.exe", 50], ["new.exe", 10]]);
		assert.ok(Math.abs(load.otherMeanPercent - 60) < 1e-9);
	});
	it("takes the five busiest and leaves the rest", () => {
		const before = snap(0, Array.from({ length: 8 }, (_, i) => ({ pid: 100 + i, ppid: 0, name: `p${i}.exe`, cpuSeconds: 0 })));
		const after = snap(1000, Array.from({ length: 8 }, (_, i) => ({ pid: 100 + i, ppid: 0, name: `p${i}.exe`, cpuSeconds: i + 1 })));
		const { top } = topProcesses(before, after, 1, new Set());
		assert.deepEqual(top.map((item) => item.name), ["p7.exe", "p6.exe", "p5.exe", "p4.exe", "p3.exe"]);
	});
	it("never counts the System Idle Process (pid 0, the CPU's idle time) as a busy process", () => {
		const before = snap(0, [{ pid: 0, ppid: 0, name: "System Idle Process", cpuSeconds: 0 }, { pid: 5, ppid: 0, name: "work.exe", cpuSeconds: 0 }]);
		const after = snap(10_000, [{ pid: 0, ppid: 0, name: "System Idle Process", cpuSeconds: 200 }, { pid: 5, ppid: 0, name: "work.exe", cpuSeconds: 10 }]);
		const { top, otherPercent } = topProcesses(before, after, 24, new Set());
		assert.deepEqual(top.map((item) => item.name), ["work.exe"]);
		assert.ok(Math.abs(otherPercent - (10 / 10 / 24) * 100) < 1e-9);
	});
	it("records and reads back the loads of cases", async () => {
		const file = join(await dir(), "loads.jsonl");
		const load = { cpuMeanPercent: 12, cpuMaxPercent: 30, cpuSamples: 4, otherMeanPercent: 5, top: [] };
		recordLoad(file, { label: "A", regime: "busy", from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T00:00:01.000Z", load });
		assert.deepEqual(readLoads(file).map((record) => [record.label, record.load.cpuMaxPercent]), [["A", 30]]);
	});
	it("the report states the working load, lists the load of each case and names a case with a spread above 3", async () => {
		const base = await dir();
		const files = { samples: join(base, "s.jsonl"), windows: join(base, "w.jsonl"), findings: join(base, "f.log"), loads: join(base, "l.jsonl"), preflight: join(base, "p.jsonl") };
		const sink = createSampleSink(files.samples);
		for (let i = 0; i < 20; i++) sink.add({ key: "PrepareTask", kind: "S", seconds: i === 19 ? 1 : 0.1, regime: "busy", at: "2026-01-01T00:00:01.000Z" });
		recordWindow(files.windows, { case: "PrepareTask", regime: "busy", from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T00:00:02.000Z" });
		recordLoad(files.loads, { label: "PrepareTask", regime: "busy", from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T00:00:02.000Z", load: { cpuMeanPercent: 41, cpuMaxPercent: 77, cpuSamples: 1, otherMeanPercent: 22, top: [{ name: "qemu-system-x86_64.exe", pid: 7, cpuPercent: 18.5, command: "" }] } });
		const verdict = judge({ cpuLoads: [10, 20], busiest: [], processes: [{ name: "qemu-system-x86_64.exe", pid: 7, command: "" }], onBattery: false, cores: 16 });
		writeFileSync(files.preflight, `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", ok: true, reasons: [], background: verdict.background })}\n`);
		const inputs = buildInputs(files, join(base, "factory"), { heartbeatMs: 15000, monitorPollMs: 2000, checkHeartbeatMs: 5000, checkTimeoutSeconds: 1800 });
		const text = renderReport({ reportId: "t2", values: computeValues(inputs), inputs, files, stack: { postgres: "16", temporalNamespace: "ns" } });
		assert.match(text, /normal working load/);
		assert.match(text, /include this load/);
		assert.match(text, /qemu-system-x86_64\.exe \(pid 7\)/);
		assert.match(text, /\| PrepareTask \| busy \| 41% \| 77% \| 22\.0% \| qemu-system-x86_64\.exe 18\.5% \|/);
		assert.match(text, /PrepareTask S, busy: max 1 s against median 0\.100 s \(10\.0 times\)\. Load of the case: CPU mean 41%/);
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
		assert.deepEqual([inputs.gateTimeoutMs, inputs.gpuMaxSeconds, inputs.maxRunSecondsCeiling], [5000, 7200, 7200], "the owner's decision of 2 Dec is an input of every report");
		const values = computeValues(inputs);
		const prepareTask = values.find((result) => result.key === "act.PrepareTask.S");
		assert.equal(prepareTask?.status, "measured");
		writeFileSync(files.findings, "a finding\n");
		const text = renderReport({ reportId: "t1", values, inputs, files, stack: { postgres: "16", temporalNamespace: "ns" } });
		for (const result of values) assert.ok(text.includes(`\`${result.key}\``), `the report names ${result.key}`);
		assert.match(text, /measure:t1/);
		assert.match(text, /- a finding/);
		assert.match(text, /no handler for `POST \/runs\/\{run_id\}\/artifacts`/);
		assert.doesNotMatch(text, /## Live runs/, "no live section without live runs");
	});

	it("carries the live section and the live values into the report when live runs are given", async () => {
		const base = await dir();
		const files = { samples: join(base, "s.jsonl"), windows: join(base, "w.jsonl"), findings: join(base, "f.log") };
		// The whole activities timed in the machine world land in machineS (never in the local samples), where the rules read them.
		const sink = createSampleSink(files.samples);
		for (const name of ["StartAgentExecution", "CollectResults"]) {
			for (let i = 0; i < 100; i++) sink.add({ key: name, kind: "S", seconds: 1 + i / 100, regime: "busy", at: "2026-01-01T00:00:01.000Z" });
			recordWindow(files.windows, { case: name, regime: "busy", from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T00:00:02.000Z" });
		}
		const inputs = { ...buildInputs(files, join(base, "factory"), { heartbeatMs: 15000, monitorPollMs: 2000, checkHeartbeatMs: 5000, checkTimeoutSeconds: 1800 }), live: { AdapterStart: [3, 4] } };
		assert.equal(inputs.machineS.CollectResults?.length, 100);
		assert.equal(inputs.localS.CollectResults, undefined);
		const values = computeValues(inputs);
		assert.equal(values.find((result) => result.key === "act.StartAgentExecution.S")?.status, "measured");
		assert.equal(values.find((result) => result.key === "act.CollectResults.S")?.status, "measured");
		const text = renderReport({ reportId: "t3", values, inputs, files, stack: { postgres: "16", temporalNamespace: "ns" }, liveLines: ["## Live runs", "", "a live line"] });
		assert.match(text, /## Live runs\n\na live line/);
	});
});

void mkdtempSync;
void tmpdir;
