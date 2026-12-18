// The merge of the live driver's saved runs into the inputs of the rules and into the report: which steps are samples of which activity,
// what is left out (failed steps, runs that did not finish), and what the report section says. Pure functions over RunResult records and a
// temporary folder; no process and no provider program is started.
import assert from "node:assert/strict";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { liveDirsOf, liveLoadLines, liveSamples, liveSection, readLiveResults, readLiveResultsOf } from "../measure/live/merge.ts";
import type { ActivityFamily, RunResult, StepKind, StepTiming, UsageSummary } from "../measure/live/types.ts";
import { computeValues, type MeasuredInputs } from "../measure/rules.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const step = (runId: string, kind: StepKind, family: ActivityFamily | null, seconds: number, ok = true): StepTiming => ({ runId, kind, family, seconds, ok, at: "2026-12-02T10:00:00.000Z" });
const usage = (tokensIn: number, tokensOut: number): UsageSummary => ({ provider: "claude", model: "haiku", source: "reported", wallSeconds: 10, tokensIn, tokensOut });

const agentRun = (id: string, role: RunResult["role"], steps: StepTiming[], overrides: Partial<RunResult> = {}): RunResult => ({
	runId: id, role, status: "finished", attempt: 1, model: "haiku", executionId: `measure-${id}-a1`, startedAt: "2026-12-02T10:00:00.000Z", endedAt: "2026-12-02T10:00:30.000Z",
	wallSeconds: 30, families: ["StartAgentExecution", "MonitorExecution", "CollectResults"], steps, statusCalls: 3, outcome: "collected", usage: usage(100, 20), stop: null, stopMissed: false,
	workspacePath: null, error: null, watchdogCall: null, ...overrides,
});
const engineerRun = (id: string, family: ActivityFamily, steps: StepTiming[], wallSeconds: number, overrides: Partial<RunResult> = {}): RunResult => ({
	...agentRun(id, "chief_engineer", steps, { wallSeconds, families: [family], model: "claude-opus-5-5", executionId: null, statusCalls: 0, outcome: "answered", usage: null }), ...overrides,
});

describe("live merge: samples", () => {
	it("takes the start steps of the agent runs as the adapter's own start (never as StartAgentExecution), no collect step as a sample of anything, every step of an engineer run by its family, and the wall time of an engineer run", () => {
		const live = liveSamples([
			agentRun("I1", "implement", [step("I1", "validate", null, 0.5), step("I1", "start", null, 1.5), step("I1", "status", null, 0.2), step("I1", "collect", null, 0.7), step("I1", "cleanup", null, 0.1)]),
			agentRun("R1", "review", [step("R1", "start", null, 2.5), step("R1", "collect", null, 0.9)]),
			engineerRun("C1", "AskChiefEngineer", [step("C1", "start", "AskChiefEngineer", 3), step("C1", "status", "AskChiefEngineer", 0.4), step("C1", "collect", "AskChiefEngineer", 0.6)], 41),
			engineerRun("C3", "AnswerBlock", [step("C3", "collect", "AnswerBlock", 12)], 13),
		]);
		assert.deepEqual(live.AdapterStart, [1.5, 2.5]);
		assert.deepEqual(Object.keys(live).sort(), ["AdapterStart", "AnswerBlock", "AskChiefEngineer", "chiefEngineerRunS"], "no CollectResults or StartAgentExecution sample comes from a live adapter call");
		assert.deepEqual(live.AskChiefEngineer, [3, 0.4, 0.6]);
		assert.deepEqual(live.AnswerBlock, [12]);
		assert.deepEqual(live.chiefEngineerRunS, [41, 13]);
	});

	it("leaves out failed steps and every step of a run that did not finish; a family with no sample is absent, never empty", () => {
		const live = liveSamples([
			agentRun("I1", "implement", [step("I1", "start", null, 9, false), step("I1", "collect", null, 0.7)]),
			agentRun("I2", "implement", [step("I2", "start", null, 1.1), step("I2", "collect", null, 0.8)], { status: "failed" }),
			agentRun("I3", "implement", [step("I3", "start", null, 2.2)]),
			engineerRun("C2", "AskChiefEngineer", [step("C2", "collect", "AskChiefEngineer", 5)], 6, { status: "watchdog" }),
		]);
		assert.deepEqual(live, { AdapterStart: [2.2] });
	});

	it("feeds the rules: a measured value where samples exist, pending where they do not", () => {
		const inputs = {
			factoryRoot: join("base", "root"), localS: {}, machineS: {}, beatGapS: { MonitorExecution: [], RunAutomatedChecks: [] },
			stopOrderS: { activityPath: [], heartbeatPath: [], killAndVerify: [] }, restartToFirstPollS: [],
			worker: { heartbeatMs: 15000, monitorPollMs: 2000, checkHeartbeatMs: 5000, checkTimeoutSeconds: 1800 },
			live: liveSamples([agentRun("I1", "implement", [step("I1", "start", null, 4), step("I1", "collect", null, 2)]), engineerRun("C1", "AskChiefEngineer", [step("C1", "collect", "AskChiefEngineer", 1)], 40)]),
		} as MeasuredInputs;
		const results = new Map(computeValues(inputs).map((result) => [result.key, result]));
		assert.equal(results.get("act.StartAgentExecution.S")?.status, "pending", "the adapter's start alone is not the activity: the whole-activity samples of the machine world are missing");
		assert.equal(results.get("act.CollectResults.S")?.status, "pending", "no live adapter call stands in for CollectResults");
		assert.equal(results.get("act.AskChiefEngineer.S")?.status, "measured");
		assert.equal(results.get("chiefEngineer.maxSeconds")?.value, 200, "5 x the 40 s run, above the 120 s floor");
		assert.equal(results.get("act.AnswerBlock.S")?.status, "pending");
	});
});

describe("live merge: reading and section", () => {
	let scratch: OwnedDir;
	let dir: string;
	beforeEach(async () => {
		scratch = await makeScratch("live-merge-");
		dir = scratch.path;
	});
	afterEach(async () => {
		await disposeScratch(scratch);
	});

	it("reads runs/<id>.json in the order of the run ids, ignoring other files and the folder of old attempts", async () => {
		await mkdir(join(dir, "runs"), { recursive: true });
		await mkdir(join(dir, "runs-old"), { recursive: true });
		for (const id of ["R1", "I2", "C1"]) await writeFile(join(dir, "runs", `${id}.json`), JSON.stringify(agentRun(id, "implement", [])));
		await writeFile(join(dir, "runs", "notes.txt"), "x");
		await writeFile(join(dir, "runs-old", "I2.a1-failed.json"), JSON.stringify(agentRun("I2", "implement", [])));
		assert.deepEqual(readLiveResults(dir).map((run) => run.runId), ["I2", "R1", "C1"]);
		assert.deepEqual(readLiveResults(join(dir, "nothing")), []);
	});

	it("merges several folders: a later folder wins, a #selection takes only those runs, a failed rerun never brings back the replaced run", async () => {
		const second = join(dir, "second");
		for (const [folder, ids] of [[dir, ["I1", "R1", "C1"]], [second, ["I1"]]] as const) {
			await mkdir(join(folder, "runs"), { recursive: true });
			for (const id of ids) await writeFile(join(folder, "runs", `${id}.json`), JSON.stringify(agentRun(id, "implement", [], { wallSeconds: folder === dir ? 1 : 2, status: folder === second && id === "I1" ? "failed" : "finished" })));
		}
		const both = readLiveResultsOf(`${dir},${second}`);
		assert.deepEqual(both.map((run) => [run.runId, run.wallSeconds]), [["I1", 2], ["R1", 1], ["C1", 1]]);
		const selected = readLiveResultsOf(`${dir}#R1,${second}`);
		assert.deepEqual(selected.map((run) => run.runId), ["I1", "R1"], "only R1 is taken from the first folder");
		assert.equal(selected[0]?.status, "failed", "the old I1 is not brought back by the failed rerun");
		assert.deepEqual(readLiveResultsOf(`${dir}#R1+C1`).map((run) => run.runId), ["R1", "C1"]);
		assert.throws(() => readLiveResultsOf(`${dir}#R9`), /unknown or missing run ids/u);
		assert.throws(() => readLiveResultsOf(`${dir}#`), /unknown or missing run ids/u);
		assert.deepEqual(liveDirsOf(`${dir}#R1,${second}`), [resolve(dir), resolve(second)]);
	});

	it("states the load of the live runs from the watcher's files, and says plainly when there is none", async () => {
		assert.deepEqual(liveLoadLines(dir), ["Load during the live runs: not recorded.", ""]);
		const background = { cores: 16, meanCpuPercent: 30.5, peakCpuPercent: 55, busyProcesses: ["qemu-system-x86_64.exe 12%"], programs: ["qemu-system-x86_64.exe"] };
		await writeFile(join(dir, "preflight.jsonl"), `${JSON.stringify({ at: "2026-12-02T10:00:00.000Z", ok: true, reasons: [], background })}\n`);
		await writeFile(join(dir, "load.jsonl"), [{ cpuPercent: 20, windows: 1 }, { cpuPercent: 60, windows: 3 }].map((record) => JSON.stringify(record)).join("\n"));
		const refused = { ...background, meanCpuPercent: 99.9 };
		await appendFile(join(dir, "preflight.jsonl"), `${JSON.stringify({ at: "2026-12-02T10:01:00.000Z", ok: false, reasons: ["another test run is in progress"], background: refused })}\n`);
		const text = liveLoadLines(dir).join("\n");
		assert.doesNotMatch(text, /99\.9/u, "a refused pre-flight started no run");
		assert.match(text, /16 logical CPUs, CPU mean 30\.5%, peak 55%.*qemu-system-x86_64\.exe/u);
		assert.match(text, /2 readings, mean 40\.0%, highest 60%; most console windows seen at once: 3/u);
	});

	it("lists every run with its model, wall time and tokens, totals the tokens per role, and names a step far above its median with the run it belongs to", () => {
		const lines = liveSection([
			agentRun("I1", "implement", [step("I1", "start", null, 1), step("I1", "collect", null, 1)], { usage: usage(1000, 200) }),
			agentRun("I2", "implement", [step("I2", "start", null, 1), step("I2", "collect", null, 1)], { usage: usage(3000, 400) }),
			agentRun("I3", "implement", [step("I3", "start", null, 9), step("I3", "collect", null, 1)], { usage: { ...usage(2000, 300), tokensOut: undefined } }),
			engineerRun("C1", "AskChiefEngineer", [step("C1", "collect", "AskChiefEngineer", 2)], 20),
		]).join("\n");
		assert.match(lines, /\| I1 \| implement \| haiku \| finished \| 30\.000 \| 1000 \| 200 \|/u);
		assert.match(lines, /\| C1 \| chief_engineer \| claude-opus-5-5 \| finished \| 20\.000 \| not recorded \| not recorded \|/u);
		assert.match(lines, /implement: 3 runs, input 6000, output 600 tokens/u, "the run with no output figure adds nothing and is not counted as zero");
		assert.match(lines, /\| AdapterStart \| 3 \| 1 \| 9 \| 9 \|/u);
		assert.match(lines, /AdapterStart.*9\.0 times.*I3/u);
	});
});
