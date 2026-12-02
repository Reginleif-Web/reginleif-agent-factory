// The command line of the live driver on fake ports: refusals, the cost statement before anything starts, exit codes.
// `compose` is a fake: the real composition (compose.ts) is never imported by a test.
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { openBudget } from "../measure/live/budget.ts";
import { EXIT_BUDGET, EXIT_FAILED, EXIT_OK, EXIT_REFUSED, EXIT_WATCHDOG, runCli, type CliPorts } from "../measure/live/cli.ts";
import { budgetPathOf } from "../measure/live/driver.ts";
import { makeHarness, type Harness } from "./measure-live-helpers.ts";

describe("live driver command line", () => {
	let h: Harness;
	let printed: string[];
	let composed: { factoryRoot: string; workDir: string; models: readonly string[]; engineerModel?: string }[];
	let closed: number;
	beforeEach(async () => {
		h = await makeHarness();
		printed = [];
		composed = [];
		closed = 0;
	});
	afterEach(async () => {
		await h.cleanup();
	});

	const ports = (env: Record<string, string | undefined> = { FACTORY_LIVE: "1" }): CliPorts => ({
		env,
		clock: h.clock,
		print: (line) => printed.push(line),
		compose: (options) => {
			composed.push(options);
			return { adapter: h.adapter, engineer: h.engineer, workspace: h.workspace, stop: h.stop, close: async () => void (closed += 1) };
		},
	});
	const args = (...extra: string[]): string[] => ["--out", h.outDir, "--factory-root", h.dir, ...extra];

	it("refuses without FACTORY_LIVE=1, before composing anything", async () => {
		assert.equal(await h.clock.drive(runCli(args("--engineer-model", "m"), ports({}))), EXIT_REFUSED);
		assert.match(printed.join("\n"), /FACTORY_LIVE/u);
		assert.deepEqual(composed, []);
		assert.equal(h.adapter.calls.length, 0);
	});

	it("refuses the engineer runs without --engineer-model", async () => {
		assert.equal(await h.clock.drive(runCli(args(), ports())), EXIT_REFUSED);
		assert.match(printed.join("\n"), /--engineer-model is required/u);
		assert.deepEqual(composed, []);
	});

	it("refuses an unknown run id and an unknown option", async () => {
		assert.equal(await h.clock.drive(runCli(args("--only", "Z9"), ports())), EXIT_REFUSED);
		assert.equal(await h.clock.drive(runCli(args("--nonsense"), ports())), EXIT_REFUSED);
		assert.equal(await h.clock.drive(runCli(["--out", h.outDir], ports())), EXIT_REFUSED);
		assert.deepEqual(composed, []);
	});

	it("prints the cost statement and the budget left before it starts, then exits 0 and cleans up", async () => {
		const code = await h.clock.drive(runCli(args("--engineer-model", "engineer-test", "--haiku-model", "haiku-test"), ports()));
		assert.equal(code, EXIT_OK);
		assert.match(printed[0] as string, /^Cost: 12 short live runs on the cheapest model/u);
		assert.ok(printed.some((line) => line === "Budget: 12 of 12 starts left in this package."));
		assert.deepEqual(composed, [{ factoryRoot: h.dir, workDir: join(h.outDir, "work"), models: ["haiku-test", "engineer-test"], engineerModel: "engineer-test" }]);
		assert.equal(openBudget(budgetPathOf(h.outDir)).spent(), 12);
		assert.equal(closed, 1);
	});

	it("runs only what --only names and can leave the engineer runs out", async () => {
		assert.equal(await h.clock.drive(runCli(args("--only", "I1,R1"), ports())), EXIT_OK);
		assert.deepEqual(h.workspace.prepared, ["I1", "R1"]);
		assert.deepEqual(composed[0]?.models, ["haiku"]);
		h.workspace.prepared.length = 0;
		assert.equal(await h.clock.drive(runCli(args("--without-engineer"), ports())), EXIT_OK);
		assert.equal(h.engineer.asked.length, 0);
		assert.equal(h.workspace.prepared.length, 6);
	});

	it("exits 1 for a failed run, 3 for a watchdog, 4 for an exhausted budget, 2 for an interrupted run", async () => {
		h.adapter.fail.set("start", "boom");
		assert.equal(await h.clock.drive(runCli(args("--only", "I1"), ports())), EXIT_FAILED);
		assert.equal(closed, 0);
		h.adapter.fail.clear();
		h.adapter.hang.add("start");
		assert.equal(await h.clock.drive(runCli(args("--only", "I2"), ports())), EXIT_WATCHDOG);
		h.adapter.hang.clear();

		const budget = openBudget(budgetPathOf(h.outDir));
		for (let i = 0; budget.left() > 0; i += 1) await budget.spend("I3", "2026-01-01T00:00:00.000Z");
		assert.equal(await h.clock.drive(runCli(args("--only", "I1", "--retry-interrupted"), ports())), EXIT_BUDGET);
		assert.equal(await h.clock.drive(runCli(args("--only", "I3"), ports())), EXIT_REFUSED);
		assert.match(printed.join("\n"), /interrupted runs \(spent, no saved result\): I3/u);
	});
});
