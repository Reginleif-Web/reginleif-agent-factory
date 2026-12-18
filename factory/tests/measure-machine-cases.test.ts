// The machine cases time the WHOLE activity (the principle behind act.CollectResults.S and act.StartAgentExecution.S): the call that the recorder times is the
// activity itself, and the case leaves the world as production does before it (the implementer's uncommitted leftovers in the worktree, the run's unit ended).
// The driver of the first measurement timed adapter.collectResult alone (max 0.1 s, so S fell to the 10 s floor) while the real activity also runs the Git gate,
// commits the leftovers and reads the changes (13.8 s under load), so the activity timed out and was retried in production.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { ExecutionFolder } from "../runner/execution-folder.ts";
import { layoutOf } from "../worker/settings.ts";
import { COLLECT_CHANGED, COLLECT_NEW, machineCases } from "../measure/machine-cases.ts";
import type { MachineWorld } from "../measure/machine-world.ts";
import type { MeasureWorkers } from "../measure/workers.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

describe("machine cases: whole activities", () => {
	let scratch: OwnedDir;
	before(async () => { scratch = await makeScratch("af-machine-cases-"); });
	after(async () => { await disposeScratch(scratch); });

	const stubWorld = (): { world: MachineWorld; workers: MeasureWorkers; calls: { activity: string; dirty: string[]; script?: unknown }[] } => {
		const factoryRoot = join(scratch.path, "factory-root");
		const layout = layoutOf(factoryRoot);
		mkdirSync(layout.executions, { recursive: true });
		const scripts = new Map<string, unknown>();
		const calls: { activity: string; dirty: string[]; script?: unknown }[] = [];
		const worktree = join(scratch.path, "worktree");
		mkdirSync(join(worktree, "d0"), { recursive: true });
		const world = {
			factoryRoot, queue: "q", base: { agentId: "agent-1" },
			seedExecutions: async (count: number) => Array.from({ length: count }, (_, k) => `exec-${k}`),
			writeScript: async (id: string, script: unknown) => { scripts.set(id, script); },
		} as unknown as MachineWorld;
		const workers = {
			machine: async (_queue: string, activity: string, input: Record<string, unknown>) => {
				calls.push({ activity, dirty: readdirSync(worktree).concat(readdirSync(join(worktree, "d0"))), script: scripts.get(String(input.executionId)) });
				if (activity === "PrepareWorkspace") return { worktreePath: worktree, baseCommit: "c" };
				if (activity === "StartAgentExecution") {
					// The stand-in agent ends at once: the run's exit record is on disk, as the runner writes it.
					const folder = new ExecutionFolder(layout.executions, String(input.executionId));
					mkdirSync(join(layout.executions, String(input.executionId)), { recursive: true });
					writeFileSync(folder.exitPath, "{}");
					return { launchId: "l" };
				}
				return { status: "collected" };
			},
		} as unknown as MeasureWorkers;
		return { world, workers, calls };
	};

	it("CollectResults is timed over the whole activity: called on a worktree with the implementer's leftovers, after the run ended, and a collect that is not `collected` is no sample", async () => {
		const { world, workers, calls } = stubWorld();
		const collect = machineCases(world, workers, { scale: 0.01 }).find((item) => item.name === "CollectResults");
		assert.ok(collect !== undefined, "the machine world has a CollectResults case: the activity is not timed by a sub-call of a driver");
		await collect.prepare();
		await collect.run(0);
		assert.deepEqual(calls.map((call) => call.activity), ["PrepareWorkspace", "StartAgentExecution", "CollectResults"]);
		const last = calls[calls.length - 1]!;
		assert.equal(last.dirty.filter((name) => name.startsWith("new-")).length, COLLECT_NEW, "the new files the agent left are in the worktree when the activity is called");
		assert.equal(last.dirty.filter((name) => /^f\d+\.txt$/u.test(name)).length, COLLECT_CHANGED, "the edited files are in the worktree when the activity is called");
		assert.deepEqual((calls[0]?.script as { report: { finalStatus: string } }).report.finalStatus, "done", "the stand-in agent's report is one the adapter can collect");
		const original = workers.machine;
		(workers as unknown as { machine: unknown }).machine = async (queue: string, activity: string, input: Record<string, unknown>) =>
			activity === "CollectResults" ? { status: "died", reason: "x" } : original(queue, activity, input);
		await assert.rejects(collect.run(1), /ended as died/u);
	});

	it("StartAgentExecution has its own whole-activity case", () => {
		const { world, workers } = stubWorld();
		const names = machineCases(world, workers, { scale: 0.01 }).map((item) => item.name);
		assert.ok(names.includes("StartAgentExecution"));
		assert.equal(new Set(names).size, names.length, "a case name is a window name and is unique");
	});
});
