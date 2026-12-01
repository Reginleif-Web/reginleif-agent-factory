// F7 (the worker is killed in the middle of a run), F8 (the machine reboots, simulated), F9 (the runner alone is killed) and the
// repeated start, over the real runner and the stand-in agent as real processes: the runner outlives the worker, a restarted
// worker attaches to the same agent, one start marker, one result, a repeated start never launches a second agent.
import assert from "node:assert/strict";
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";

import { CONTRACT_VERSION } from "../contracts/machine-activities.ts";
import { systemProcessControl, systemProcessTable } from "../runner/identity.ts";
import { createMachineActivities, type MachineActivities } from "../worker/activities/index.ts";
import { recoverExecutions } from "../worker/executor.ts";
import { createResultStore } from "../worker/state.ts";
import { briefOf, makeWorld, REPO_URL, writeGate, type World } from "./worker-helpers.ts";
import { eventuallyDead, isAlive, untilFile } from "./runner-wait.ts";

const input = (executionId: string) => ({
	prepare: { contractVersion: CONTRACT_VERSION, executionId, repo: REPO_URL, baseRef: "main" },
	start: (worktreePath: string) => ({ contractVersion: CONTRACT_VERSION, executionId, worktreePath, role: "implement" as const, agentId: "agent-1" }),
	monitor: { contractVersion: CONTRACT_VERSION, executionId, logOffset: 0 },
	collect: { contractVersion: CONTRACT_VERSION, executionId },
});

const begin = async (world: World, acts: MachineActivities, executionId: string, steps: unknown[]): Promise<{ worktreePath: string; launchId: string }> => {
	world.api.briefs.set(executionId, briefOf(executionId));
	world.script(executionId, steps);
	const prepared = (await acts.PrepareWorkspace(input(executionId).prepare)) as { worktreePath: string };
	const started = (await acts.StartAgentExecution(input(executionId).start(prepared.worktreePath))) as { launchId: string };
	return { worktreePath: prepared.worktreePath, launchId: started.launchId };
};

const folderOf = (world: World, executionId: string) => world.machine().deps.open(executionId).folder;
const noLog = (): void => undefined;

describe("F7: the worker is killed in the middle of a run", () => {
	test("the restarted worker attaches to the same agent: one start marker, one result, one launch", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-f7";
		const pidFile = join(world.root.path, "agent.pid");
		const gate = join(world.root.path, "gate");
		const first = createMachineActivities(world.machine().deps);
		const { worktreePath, launchId } = await begin(world, first, id, [{ pid: pidFile }, { waitFor: gate }, { out: "finished\n" }]);
		const agentPid = Number(await untilFile(pidFile, (text) => text !== ""));
		const folder = folderOf(world, id);
		await untilFile(folder.unitPath, (text) => text.endsWith("}"));
		const markerBefore = await readFile(folder.markerPath, "utf8");

		// The worker is gone (nothing of the first machine is used again). The next worker has lost the stored answers of its
		// predecessor, so a repeated start must be stopped by the lookup table and not by the stored result.
		const restarted = world.machine({ results: createResultStore(join(world.root.path, "lost-answers")) });
		const second = createMachineActivities(restarted.deps);
		const counts = await recoverExecutions(restarted, noLog);
		assert.equal(counts.attach, 1, "startup recovery finds the live run");
		const again = (await second.StartAgentExecution(input(id).start(worktreePath))) as { launchId: string };
		assert.equal(again.launchId, launchId, "the repeated start answers with the run that is there");
		assert.equal(world.launcher.launchesOf(id), 1, "no second agent is launched");

		const monitor = second.MonitorExecution(input(id).monitor);
		await writeGate(gate);
		assert.equal(((await monitor) as { state: string }).state, "exited");
		const collected = (await second.CollectResults(input(id).collect)) as { status: string; report: { changedFiles: string[]; commits: { hash: string }[] } };
		assert.equal(collected.status, "collected");
		assert.deepEqual(collected.report.changedFiles, ["a.txt"], "changed files come from Git, not from the agent's claim");
		assert.deepEqual(collected.report.commits.map((commit) => commit.hash), ["c1"]);

		assert.equal(await readFile(folder.markerPath, "utf8"), markerBefore, "one start marker, the same one");
		assert.equal(await readFile(pidFile, "utf8"), String(agentPid), "the same agent process wrote its pid once");
		const result = await folder.readResult();
		assert.equal(result.kind, "ok");
		assert.equal((await folder.readExit()).kind, "ok");
		assert.equal(world.launcher.launchesOf(id), 1);
		// The unit of the finished run is gone: the Git call of the collect ran after it was verified.
		assert.equal(isAlive(agentPid), false);
	});

	test("a repeated start with the stored answer returns it without a lookup or a launch", { timeout: 60_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-f7-stored";
		const acts = createMachineActivities(world.machine().deps);
		const { worktreePath, launchId } = await begin(world, acts, id, [{ out: "x\n" }]);
		const again = (await acts.StartAgentExecution(input(id).start(worktreePath))) as { launchId: string };
		assert.equal(again.launchId, launchId);
		assert.equal(world.launcher.launchesOf(id), 1);
	});

	test("two starts at the same moment launch one agent", { timeout: 60_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-f7-race";
		const acts = createMachineActivities(world.machine().deps);
		world.api.briefs.set(id, briefOf(id));
		world.script(id, [{ out: "x\n" }]);
		const prepared = (await acts.PrepareWorkspace(input(id).prepare)) as { worktreePath: string };
		const [a, b] = (await Promise.all([acts.StartAgentExecution(input(id).start(prepared.worktreePath)), acts.StartAgentExecution(input(id).start(prepared.worktreePath))])) as { launchId: string }[];
		assert.equal(a?.launchId, b?.launchId);
		assert.equal(world.launcher.launchesOf(id), 1);
	});
});

describe("F8: the machine reboots (every process of the run is gone, nothing wrote an end)", () => {
	test("the restarted worker sees a died run, reports it, and never starts the same execution again; a new attempt runs", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-f8";
		const pidFile = join(world.root.path, "agent.pid");
		const gate = join(world.root.path, "gate");
		const before = createMachineActivities(world.machine().deps);
		const { worktreePath, launchId } = await begin(world, before, id, [{ pid: pidFile }, { waitFor: gate }]);
		const agentPid = Number(await untilFile(pidFile, (text) => text !== ""));
		const folder = folderOf(world, id);
		await untilFile(folder.unitPath, (text) => text.endsWith("}"));
		const marker = await folder.readMarker();
		const leader = await folder.unitLeader();
		assert.ok(marker.kind === "ok" && leader !== null);

		// The reboot: the runner and the unit's leader (with the agent below it) end, by pid.
		for (const pid of [marker.value.pid, leader.pid]) await systemProcessControl.killTree(pid);
		for (const pid of [marker.value.pid, leader.pid, agentPid]) assert.ok(await eventuallyDead(pid));

		const restarted = world.machine({ results: createResultStore(join(world.root.path, "lost-answers")) });
		const acts = createMachineActivities(restarted.deps);
		const counts = await recoverExecutions(restarted, noLog);
		assert.equal(counts.died, 1);
		assert.equal(((await acts.MonitorExecution(input(id).monitor)) as { state: string }).state, "lost");
		assert.deepEqual(await acts.CollectResults(input(id).collect), { status: "died", reason: "the runner is gone", usage: { source: "estimated", provider: "test", model: null, startedAt: null, endedAt: null, wallSeconds: null } });
		const again = (await acts.StartAgentExecution(input(id).start(worktreePath))) as { launchId: string };
		assert.equal(again.launchId, launchId);
		assert.equal(world.launcher.launchesOf(id), 1, "a died run is not started again under the same execution id");

		const next = "exec-f8-attempt-2";
		const second = await begin(world, acts, next, [{ out: "second attempt\n" }]);
		assert.notEqual(second.launchId, launchId);
		await acts.MonitorExecution({ ...input(next).monitor });
		assert.equal(((await acts.CollectResults(input(next).collect)) as { status: string }).status, "collected");
		assert.equal(world.launcher.launchesOf(next), 1);
	});

	test("a pid reused by a stranger after the reboot is never killed (identity-recycle)", { timeout: 60_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-f8-recycle";
		const acts = createMachineActivities(world.machine().deps);
		await begin(world, acts, id, [{ out: "x\n" }]);
		const folder = folderOf(world, id);
		await untilFile(folder.exitPath, (text) => text.endsWith("}"));
		// The record names a stranger process (a sleeping program of this test) with the creation time of another process: a stranger holds that pid now.
		const stranger = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1 << 30)"], { stdio: "ignore", windowsHide: true });
		assert.ok(stranger.pid !== undefined);
		t.after(async () => {
			stranger.kill();
		});
		const { writeFileAtomic } = await import("../deploy/owned-write.ts");
		await writeFileAtomic(folder.unitPath, JSON.stringify({ executionId: id, kind: "job", leader: { pid: stranger.pid, createdAt: "not-this-process" }, preparedAt: "2030-01-01T00:00:00.000Z" }));
		const { ensureUnitDead } = await import("../worker/recovery.ts");
		const end = await ensureUnitDead(folder, systemProcessTable, systemProcessControl);
		assert.deepEqual(end, { dead: true, killed: false });
		assert.ok(isAlive(stranger.pid), "the stranger was left alone");
	});
});

describe("F9: the runner alone is killed while the agent lives", () => {
	test("recovery calls the run died, kills what is left of its unit and verifies it before Git is called", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-f9";
		const pidFile = join(world.root.path, "agent.pid");
		const gate = join(world.root.path, "gate");
		const machine = world.machine();
		const acts = createMachineActivities(machine.deps);
		const { worktreePath } = await begin(world, acts, id, [{ pid: pidFile }, { waitFor: gate }]);
		const agentPid = Number(await untilFile(pidFile, (text) => text !== ""));
		const folder = folderOf(world, id);
		await untilFile(folder.unitPath, (text) => text.endsWith("}"));
		const marker = await folder.readMarker();
		assert.ok(marker.kind === "ok");
		// The runner process only (by pid, no tree): the agent and its launcher go on.
		process.kill(marker.value.pid, "SIGKILL");
		assert.ok(await eventuallyDead(marker.value.pid));
		assert.ok(isAlive(agentPid), "the agent outlived its runner");

		// A Git call (the inspection of the worktree) is refused until the unit is dead, then it runs: the kill comes first.
		world.git.events.length = 0;
		await acts.InspectWorkspace({ contractVersion: CONTRACT_VERSION, worktreePath });
		assert.ok(await eventuallyDead(agentPid), "the agent was killed with its unit");
		const kill = world.git.events.findIndex((event) => event.startsWith("kill:"));
		const git = world.git.events.findIndex((event) => event.startsWith("git:baseline"));
		assert.ok(kill >= 0 && git > kill, `the kill (${kill}) comes before the Git call (${git}): ${world.git.events.join(", ")}`);
	});
});
