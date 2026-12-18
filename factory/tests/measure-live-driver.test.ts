// Tests of the live driver on a FAKE adapter and a virtual clock: no real claude or codex, no real wait.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { BUDGET_LIMIT, BudgetExhausted, openBudget } from "../measure/live/budget.ts";
import { budgetPathOf, LiveRefused, progressPathOf, resultPathOf, stepsPathOf } from "../measure/live/driver.ts";
import { writeJsonAtomic } from "../measure/live/files.ts";
import { LIVE_RUNS } from "../measure/live/runs.ts";
import type { RunResult, StepTiming } from "../measure/live/types.ts";
import { WATCHDOG_MS } from "../measure/live/watchdog.ts";
import { makeHarness, runsById, type Harness } from "./measure-live-helpers.ts";

const readResult = (h: Harness, id: string): RunResult => JSON.parse(readFileSync(resultPathOf(h.outDir, id), "utf8")) as RunResult;
const readSteps = (h: Harness): StepTiming[] =>
	readFileSync(stepsPathOf(h.outDir), "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as StepTiming);
const progressLines = (h: Harness): string[] =>
	readFileSync(progressPathOf(h.outDir), "utf8")
		.split("\n")
		.filter((line) => line !== "");
const TERMINAL = /\b(DONE|FAILED|WATCHDOG|BUDGET)\b/u;

describe("live driver", () => {
	let h: Harness;
	beforeEach(async () => {
		h = await makeHarness();
	});
	afterEach(async () => {
		await h.cleanup();
	});

	describe("refusals before anything is spent", () => {
		for (const value of [undefined, "0", "true", ""]) {
			it(`refuses when FACTORY_LIVE is ${JSON.stringify(value)}`, async () => {
				await assert.rejects(h.drive({ env: { FACTORY_LIVE: value } }), (error: unknown) => error instanceof LiveRefused && /FACTORY_LIVE/u.test(error.message));
				assert.equal(h.adapter.calls.length, 0);
				assert.equal(existsSync(budgetPathOf(h.outDir)), false);
				assert.equal(existsSync(progressPathOf(h.outDir)), false);
			});
		}

		it("refuses the engineer runs without an engineer model, and spends nothing", async () => {
			for (const engineer of [undefined, "", "  "]) {
				await assert.rejects(h.drive({ models: { haiku: "haiku-test", engineer } }), (error: unknown) => error instanceof LiveRefused && /engineer model/u.test(error.message));
			}
			assert.equal(h.adapter.calls.length, 0);
			assert.deepEqual(h.engineer.asked, []);
			assert.equal(existsSync(budgetPathOf(h.outDir)), false);
		});

		it("takes no engineer model for runs that are not engineer runs", async () => {
			const summary = await h.drive({ runs: runsById(["I1"]), models: { haiku: "haiku-test" } });
			assert.equal(summary.final.I1, "finished");
		});

		it("refuses the engineer runs while the engineer port is not wired, before any spend", async () => {
			h.engineer.wired = false;
			await assert.rejects(h.drive(), (error: unknown) => error instanceof LiveRefused && /not wired/u.test(error.message));
			assert.equal(h.adapter.calls.length, 0);
			assert.equal(existsSync(budgetPathOf(h.outDir)), false);
		});

		it("refuses a damaged budget file instead of starting over", async () => {
			await writeJsonAtomic(budgetPathOf(h.outDir), { nothing: true });
			await assert.rejects(h.drive({ runs: runsById(["I1"]) }), /not a budget/u);
			assert.equal(h.adapter.calls.length, 0);
		});
	});

	describe("a full pass", () => {
		it("runs the 12 runs, saves one result each and one line per step with the right family and seconds", async () => {
			h.adapter.runningPolls = 20;
			h.adapter.durationMs.validateEnvironment = 50;
			h.adapter.durationMs.start = 1500;
			h.adapter.durationMs.getStatus = 300;
			h.adapter.durationMs.collectResult = 700;
			h.adapter.durationMs.cleanup = 100;
			const summary = await h.drive();
			assert.equal(summary.stoppedBy, null);
			assert.equal(summary.results.length, 12);
			assert.equal(summary.budgetSpent, 12);
			assert.deepEqual(Object.values(summary.final), Array(12).fill("finished"));

			const i1 = readResult(h, "I1");
			assert.equal(i1.status, "finished");
			assert.equal(i1.executionId, "measure-I1-a1");
			assert.equal(i1.model, "haiku-test");
			assert.equal(i1.statusCalls, 21);
			assert.deepEqual(i1.usage, { provider: "fake", model: "fake-model", source: "estimated", wallSeconds: 12.5, tokensIn: 1000, tokensOut: 200, costEstimate: 0.01 });
			const kinds = i1.steps.map((step) => step.kind);
			assert.deepEqual(kinds.slice(0, 2), ["validate", "start"]);
			assert.deepEqual(kinds.slice(-2), ["collect", "cleanup"]);
			assert.equal(kinds.filter((kind) => kind === "status").length, 21);
			const only = (kind: string) => i1.steps.filter((step) => step.kind === kind);
			// The driver times adapter calls, which are one part of the worker's activities of those names (the activity also fetches the brief,
			// holds the Git gate, commits the leftovers): no adapter call is labeled with an activity, so none can become a sample of one.
			assert.deepEqual(only("start").map((step) => [step.family, step.seconds, step.ok]), [[null, 1.5, true]]);
			assert.deepEqual(only("collect").map((step) => [step.family, step.seconds]), [[null, 0.7]]);
			assert.deepEqual(only("validate").map((step) => [step.family, step.seconds]), [[null, 0.05]]);
			assert.ok(only("status").every((step) => step.family === null && step.seconds === 0.3));
			// A run's wall time covers its whole span: validate, start, 21 looks, 20 waits of 2 s, collect, cleanup.
			assert.ok(Math.abs(i1.wallSeconds - (0.05 + 1.5 + 21 * 0.3 + 20 * 2 + 0.7 + 0.1)) < 1e-6);

			// The engineer runs take their model from the argument and their steps from the port, under their own family.
			assert.deepEqual(h.engineer.asked, ["right:engineer-test", "right:engineer-test", "block:engineer-test", "block:engineer-test"]);
			const c1 = readResult(h, "C1");
			assert.equal(c1.model, "engineer-test");
			assert.deepEqual(c1.steps.map((step) => [step.kind, step.family, step.seconds]), [["start", "AskChiefEngineer", 1.25], ["status", "AskChiefEngineer", 0.5], ["collect", "AskChiefEngineer", 0.75]]);
			assert.ok(readResult(h, "C3").steps.every((step) => step.family === "AnswerBlock"));

			// steps.jsonl holds exactly the steps of all results, line by line, in order.
			const lines = readSteps(h);
			assert.deepEqual(lines, summary.results.flatMap((result) => result.steps));
			for (const line of lines) {
				assert.deepEqual(Object.keys(line).sort(), ["at", "family", "kind", "ok", "runId", "seconds"]);
				assert.match(line.at, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u);
			}
			assert.equal(lines.filter((line) => line.kind === "start" && line.family === null).length, 8);
			assert.equal(lines.filter((line) => ["StartAgentExecution", "MonitorExecution", "CollectResults", "StopExecution"].includes(String(line.family))).length, 0);

			const progress = progressLines(h);
			assert.match(progress[progress.length - 1] as string, /^\S+ DONE finished=12\/12 skipped=0$/u);
			assert.equal(progress.filter((line) => TERMINAL.test(line)).length, 1);
		});

		it("leaves no temporary file next to a result and removes the worktrees of finished runs", async () => {
			const summary = await h.drive({ runs: runsById(["I1", "I2"]) });
			// Besides the results, `runs` holds the evidence folder of this call (evidence.ts); nothing else.
			assert.deepEqual(readdirSync(join(h.outDir, "runs")).sort(), ["I1.json", "I2.json", basename(summary.runFolder)].sort());
			assert.deepEqual(readdirSync(h.outDir).filter((name) => name.endsWith(".tmp")), []);
			assert.deepEqual(h.workspace.disposed, ["I1", "I2"]);
		});

		it("saves what the agent changed in its worktree, read before the worktree is removed; an unreadable worktree is null, an engineer run has none", async () => {
			h.workspace.changed = ["calc.js", "calc.test.js"];
			await h.drive({ runs: runsById(["I1", "C1"]) });
			assert.deepEqual(readResult(h, "I1").changedFiles, ["calc.js", "calc.test.js"]);
			assert.equal(readResult(h, "C1").changedFiles, null);
			h.workspace.changed = null;
			await h.drive({ runs: runsById(["I2"]) });
			assert.equal(readResult(h, "I2").changedFiles, null);
			assert.equal(readResult(h, "I2").status, "finished");
		});

		it("an engineer run that gives no answer is saved as failed, its steps kept (the failed one is no healthy sample)", async () => {
			h.engineer.failure = "the engineer gave no answer: engineer_unavailable";
			const summary = await h.drive({ runs: runsById(["C1"]) });
			assert.equal(summary.stoppedBy, "failed");
			const c1 = readResult(h, "C1");
			assert.equal(c1.status, "failed");
			assert.equal(c1.error, "the engineer gave no answer: engineer_unavailable");
			assert.deepEqual(c1.steps.map((step) => [step.kind, step.ok]), [["start", true], ["status", true], ["collect", false]]);
		});

		it("writes a result atomically: a failed rename leaves the old file and no temporary one", async () => {
			const target = join(h.outDir, "runs", "X.json");
			await writeJsonAtomic(target, { version: 1 });
			// A directory in the place of the target makes the rename itself fail (no check beforehand): the temporary file must go.
			const blocked = join(h.outDir, "runs", "Y.json");
			mkdirSync(blocked, { recursive: true });
			await assert.rejects(writeJsonAtomic(blocked, { version: 2 }));
			assert.deepEqual(readdirSync(join(h.outDir, "runs")).filter((name) => name.endsWith(".tmp")), []);
			assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { version: 1 });
		});
	});

	describe("budget", () => {
		it("starts at most 12 runs: the 13th is refused, nothing is started for it, the file shows 12", async () => {
			const thirteenth = { ...(LIVE_RUNS[0] as (typeof LIVE_RUNS)[number]), id: "X13" };
			const summary = await h.drive({ runs: [...LIVE_RUNS, thirteenth] });
			assert.equal(BUDGET_LIMIT, 12);
			assert.equal(summary.stoppedBy, "budget");
			assert.equal(summary.results.length, 12);
			assert.equal(summary.final.X13, "missing");
			assert.equal(openBudget(budgetPathOf(h.outDir)).spent(), 12);
			assert.equal(openBudget(budgetPathOf(h.outDir)).startsOf("X13"), 0);
			assert.equal(h.adapter.starts.some((start) => start.executionId.startsWith("measure-X13")), false);
			assert.equal(h.workspace.prepared.includes("X13"), false);
			const last = progressLines(h).pop() as string;
			assert.match(last, /BUDGET spent=12 limit=12 next=X13/u);
		});

		it("counts and persists a start before it, and throws BudgetExhausted on the 13th", async () => {
			const budget = openBudget(budgetPathOf(h.outDir));
			for (let i = 1; i <= 12; i += 1) assert.equal(await budget.spend(`R${i}`, "2026-01-01T00:00:00.000Z"), 1);
			assert.equal(budget.left(), 0);
			const before = readFileSync(budgetPathOf(h.outDir), "utf8");
			await assert.rejects(budget.spend("R13", "2026-01-01T00:00:01.000Z"), (error: unknown) => error instanceof BudgetExhausted && error.spent === 12 && error.limit === 12);
			assert.equal(readFileSync(budgetPathOf(h.outDir), "utf8"), before);
		});

		it("a budget file may carry a lower cap for a rerun (its own allowance), and never a higher one; the cap survives every start", async () => {
			await writeJsonAtomic(budgetPathOf(h.outDir), { version: 1, limit: 2, started: [] });
			const summary = await h.drive({ runs: runsById(["I1", "I2", "I3"]) });
			assert.equal(summary.stoppedBy, "budget");
			assert.equal(summary.results.length, 2);
			assert.equal(openBudget(budgetPathOf(h.outDir)).limit(), 2);
			assert.equal(openBudget(budgetPathOf(h.outDir)).left(), 0);
			assert.equal(h.adapter.starts.some((start) => start.executionId.startsWith("measure-I3")), false);
			await writeJsonAtomic(budgetPathOf(h.outDir), { version: 1, limit: 99, started: [] });
			assert.equal(openBudget(budgetPathOf(h.outDir)).limit(), BUDGET_LIMIT);
			await writeJsonAtomic(budgetPathOf(h.outDir), { version: 1, limit: -1, started: [] });
			assert.throws(() => openBudget(budgetPathOf(h.outDir)).limit(), /not a whole number/u);
		});

		it("spends the budget before the run starts: a crash inside start still counts", async () => {
			h.adapter.hang.add("start");
			let seenAtStart = -1;
			const original = h.adapter.start.bind(h.adapter);
			h.adapter.start = (input) => {
				seenAtStart = openBudget(budgetPathOf(h.outDir)).spent();
				return original(input);
			};
			await h.drive({ runs: runsById(["I1"]) });
			assert.equal(seenAtStart, 1);
		});

		it("resumes: a rerun on the same folder starts nothing that already has a result and spends nothing for it", async () => {
			await h.drive({ runs: runsById(["I1", "I2"]) });
			assert.equal(openBudget(budgetPathOf(h.outDir)).spent(), 2);
			const second = await h.drive();
			assert.deepEqual(second.skipped, ["I1", "I2"]);
			assert.equal(second.results.length, 10);
			assert.equal(second.budgetSpent, 12);
			assert.equal(h.adapter.starts.filter((start) => start.executionId.startsWith("measure-I1-")).length, 1);
			assert.equal(h.adapter.starts.filter((start) => start.executionId.startsWith("measure-I2-")).length, 1);
			// A third pass has nothing to do and starts nothing.
			const callsBefore = h.adapter.calls.length;
			const third = await h.drive();
			assert.equal(third.results.length, 0);
			assert.equal(third.skipped.length, 12);
			assert.equal(h.adapter.calls.length, callsBefore);
			assert.equal(third.budgetSpent, 12);
		});

		it("reports a started run without a result as interrupted and refuses until the option is given", async () => {
			await openBudget(budgetPathOf(h.outDir)).spend("I2", "2026-01-01T00:00:00.000Z");
			await assert.rejects(h.drive({ runs: runsById(["I1", "I2"]) }), (error: unknown) => error instanceof LiveRefused && /interrupted/u.test(error.message) && /I2/u.test(error.message));
			assert.equal(h.adapter.calls.length, 0);
			assert.equal(openBudget(budgetPathOf(h.outDir)).spent(), 1);

			const summary = await h.drive({ runs: runsById(["I1", "I2"]), retryInterrupted: true });
			assert.equal(summary.stoppedBy, null);
			assert.equal(openBudget(budgetPathOf(h.outDir)).startsOf("I2"), 2);
			assert.equal(readResult(h, "I2").attempt, 2);
			assert.equal(readResult(h, "I2").executionId, "measure-I2-a2");
			assert.equal(summary.budgetSpent, 3);
		});

		it("refuses to run an interrupted run again when no budget is left", async () => {
			const budget = openBudget(budgetPathOf(h.outDir));
			for (let i = 0; i < 12; i += 1) await budget.spend("I2", "2026-01-01T00:00:00.000Z");
			const summary = await h.drive({ runs: runsById(["I2"]), retryInterrupted: true });
			assert.equal(summary.stoppedBy, "budget");
			assert.equal(h.adapter.calls.length, 0);
			assert.equal(openBudget(budgetPathOf(h.outDir)).spent(), 12);
		});
	});

	describe("a failed run", () => {
		it("is saved with its message, keeps what was measured, stops the driver and is not run again by a plain rerun", async () => {
			h.adapter.fail.set("start", "boom");
			const first = await h.drive({ runs: runsById(["I1", "I2"]) });
			assert.equal(first.stoppedBy, "failed");
			const failed = readResult(h, "I1");
			assert.equal(failed.status, "failed");
			assert.equal(failed.error, "boom");
			assert.deepEqual(failed.steps.map((step) => [step.kind, step.ok]), [["validate", true], ["start", false]]);
			assert.equal(existsSync(resultPathOf(h.outDir, "I2")), false);
			assert.equal(h.workspace.disposed.includes("I1"), true);
			assert.match(progressLines(h).pop() as string, /FAILED run=I1 reason=boom/u);

			h.adapter.fail.clear();
			const plain = await h.drive({ runs: runsById(["I1", "I2"]) });
			assert.deepEqual(plain.skipped, ["I1"]);
			assert.equal(readResult(h, "I1").status, "failed");
		});

		it("is run again with the option, and the old result is kept aside", async () => {
			h.adapter.fail.set("start", "boom");
			await h.drive({ runs: runsById(["I1"]) });
			h.adapter.fail.clear();
			const again = await h.drive({ runs: runsById(["I1"]), retryInterrupted: true });
			assert.equal(again.final.I1, "finished");
			assert.equal(readResult(h, "I1").attempt, 2);
			assert.equal((JSON.parse(readFileSync(join(h.outDir, "runs-old", "I1.a1-failed.json"), "utf8")) as RunResult).error, "boom");
			assert.equal(openBudget(budgetPathOf(h.outDir)).spent(), 2);
		});

		it("fails the run when the environment check fails, and names the check", async () => {
			h.adapter.checks = [{ name: "claude-version", status: "fail", detail: "too old" }];
			await h.drive({ runs: runsById(["I1"]) });
			assert.match(readResult(h, "I1").error as string, /claude-version \(too old\)/u);
			assert.equal(h.adapter.starts.length, 0);
		});

		it("cancels a run that goes on past its limit and saves it as failed", async () => {
			const run = { ...(runsById(["I1"])[0] as (typeof LIVE_RUNS)[number]), maxSeconds: 10 };
			h.adapter.runningPolls = 1_000_000;
			const summary = await h.drive({ runs: [run] });
			assert.equal(summary.stoppedBy, "failed");
			assert.match(readResult(h, "I1").error as string, /did not end within maxSeconds/u);
			assert.deepEqual(h.adapter.cancelled, ["measure-I1-a1"]);
			assert.equal(h.clock.nowMs() - Date.UTC(2026, 0, 1) >= 130_000, true);
		});
	});

	describe("watchdog", () => {
		it("abandons a call at exactly 6 minutes of clock time, saves the run as watchdog and does not start the next run", async () => {
			assert.equal(WATCHDOG_MS, 360_000);
			h.adapter.hang.add("start");
			const summary = await h.drive({ runs: runsById(["I1", "I2"]) });
			const startedAt = h.adapter.callsOf("start")[0]?.atMs as number;
			assert.equal(h.clock.nowMs() - startedAt, 360_000);
			assert.equal(summary.stoppedBy, "watchdog");
			const saved = readResult(h, "I1");
			assert.equal(saved.status, "watchdog");
			assert.equal(saved.watchdogCall, "start");
			assert.deepEqual(saved.steps.map((step) => [step.kind, step.ok, step.seconds]), [["validate", true, 0], ["start", false, 360]]);
			assert.equal(h.adapter.callsOf("start").length, 1);
			assert.equal(existsSync(resultPathOf(h.outDir, "I2")), false);
			assert.equal(openBudget(budgetPathOf(h.outDir)).startsOf("I2"), 0);
			// The worktree of the hung run stays for the lead to look at.
			assert.equal(h.workspace.disposed.length, 0);
			assert.ok(saved.workspacePath !== null);
		});

		it("lets a call that answers just inside 6 minutes finish", async () => {
			h.adapter.durationMs.collectResult = WATCHDOG_MS - 1000;
			const summary = await h.drive({ runs: runsById(["I1"]) });
			assert.equal(summary.stoppedBy, null);
			assert.equal(readResult(h, "I1").status, "finished");
		});

		it("asks a hung launched run to stop, once, and gives up on that after 60 s", async () => {
			h.adapter.hang.add("getStatus");
			h.adapter.hang.add("cancel");
			const summary = await h.drive({ runs: runsById(["I1"]) });
			assert.equal(summary.stoppedBy, "watchdog");
			assert.equal(readResult(h, "I1").watchdogCall, "getStatus");
			assert.equal(h.adapter.callsOf("cancel").length, 1);
			const statusAt = h.adapter.callsOf("getStatus")[0]?.atMs as number;
			assert.equal(h.clock.nowMs() - statusAt, 360_000 + 60_000);
			assert.deepEqual(readResult(h, "I1").steps.map((step) => step.kind).slice(-2), ["status", "cancel"]);
		});

		it("writes a progress line every 30 s while it waits, and one greppable terminal line", async () => {
			h.adapter.hang.add("start");
			await h.drive({ runs: runsById(["I1"]) });
			const lines = progressLines(h);
			const ticks = lines.filter((line) => / PROGRESS /u.test(line));
			assert.ok(ticks.length >= 10);
			const times = ticks.map((line) => Date.parse(line.split(" ")[0] as string));
			for (let i = 1; i < times.length; i += 1) assert.equal((times[i] as number) - (times[i - 1] as number), 30_000);
			assert.equal(lines.filter((line) => TERMINAL.test(line)).length, 1);
			assert.match(lines[lines.length - 1] as string, /^\S+ WATCHDOG run=I1 call=start limit=360s$/u);
			assert.ok(ticks.every((line) => /run=I1 step=start/u.test(line)));
		});
	});

	describe("stop injection", () => {
		it("calls the stop about 20 s of clock time after the start returned, and times the stop step", async () => {
			h.adapter.runningPolls = 1000;
			h.adapter.durationMs.start = 1500;
			h.stop.stopMs = 800;
			const summary = await h.drive({ runs: runsById(["I4"]) });
			assert.equal(summary.stoppedBy, null);
			const startReturnedAt = (h.adapter.callsOf("start")[0]?.atMs as number) + 1500;
			assert.deepEqual(h.stop.calls.map((call) => call.atMs - startReturnedAt), [20_000]);
			const result = readResult(h, "I4");
			assert.deepEqual(result.stop, { afterSeconds: 20, seconds: 0.8, endConfirmed: true });
			assert.equal(result.stopMissed, false);
			assert.deepEqual(result.steps.filter((step) => step.kind === "stop").map((step) => [step.family, step.seconds, step.ok]), [[null, 0.8, true]]);
			assert.deepEqual(h.adapter.cancelled, ["measure-I4-a1"]);
			assert.ok(readSteps(h).some((line) => line.kind === "stop" && line.family === null));
		});

		it("does not stop other runs, and notes a stop-injected run that ended before the stop", async () => {
			h.adapter.runningPolls = 2;
			const summary = await h.drive({ runs: runsById(["I1", "I4"]) });
			assert.equal(summary.stoppedBy, null);
			assert.equal(h.stop.calls.length, 0);
			assert.equal(readResult(h, "I1").stopMissed, false);
			assert.equal(readResult(h, "I4").stopMissed, true);
			assert.equal(readResult(h, "I4").stop, null);
		});
	});
});
