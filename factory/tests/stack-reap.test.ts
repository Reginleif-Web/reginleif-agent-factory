// The class "a resource made for one test run outlives that run", closed in three places:
//  1. every start sweeps the stacks of dead owners of ANY worktree (a live owner is kept, a reused pid is dead);
//  2. a process that can still run code when it is told to end takes its stacks down (the reaper it leaves behind);
//  3. a stack that is down holds nothing of the worktree: its container, which carried the bind mounts, is gone.
import assert from "node:assert/strict";
import { spawnSyncHidden as spawnSync } from "../process-hygiene/hidden-process.ts";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { findContainer, newRunId, removeOwned, run, runChecked } from "../deploy/lib.ts";
import { currentOwner, ownerLabel, sweepStale } from "./dead-owners.ts";
import { Cleanups, leftovers, newBenchStackInfo, startBenchStack } from "./helpers.ts";
import { createNetwork } from "./owned-docker.ts";

const OTHER_WORKTREE = "ffffffffffff"; // the key of a worktree that is not this one

const cleanups = new Cleanups();
after(() => cleanups.runAll());

const network = async (owner: string): Promise<string> => {
	const runId = newRunId();
	cleanups.add(() => removeOwned(runId));
	await createNetwork(runId, `af-test-${runId}`, owner);
	return runId;
};

describe("the sweep at the start of a run", () => {
	it("removes the stack of a dead owner of another worktree and of a reused pid, and keeps a live owner", async () => {
		const dead = spawnSync(process.execPath, ["-e", ""]).pid as number; // a process that has ended: its pid is free
		const startOfThis = Number(/^[0-9a-f]{12}:\d+:(\d+)$/.exec(currentOwner())?.[1]);
		const gone = await network(ownerLabel(OTHER_WORKTREE, dead, startOfThis));
		const reused = await network(ownerLabel(OTHER_WORKTREE, process.pid, startOfThis - 3_600_000)); // this pid, but another process made the stack
		const live = await network(ownerLabel(OTHER_WORKTREE, process.pid, startOfThis)); // this process, seen from another worktree
		const unlabelled = await network("not-an-owner");

		const result = await sweepStale();

		assert.ok(result.swept.includes(gone), "dead owner of another worktree");
		assert.ok(result.swept.includes(reused), "reused pid");
		assert.ok(result.kept.includes(live), "live owner");
		assert.deepEqual(await leftovers(gone), []);
		assert.deepEqual(await leftovers(reused), []);
		assert.equal((await leftovers(live)).length, 1, "the live owner's stack is still there");
		assert.equal((await leftovers(unlabelled)).length, 1, "an object whose owner label is not one of ours is never touched");
	});
});

describe("a process that is told to end", () => {
	it("takes its stack down through the reaper it leaves behind", async () => {
		const child = fileURLToPath(new URL("./reap-exit-child.ts", import.meta.url));
		// NODE_TEST_CONTEXT is cleared so that the child is not taken for a test file (it would register the root hook).
		const made = JSON.parse((await runChecked(process.execPath, [child], { env: { NODE_TEST_CONTEXT: "" } })).trim()) as { runId: string };
		cleanups.add(() => removeOwned(made.runId)); // safety net if the reaper does not work
		// The reaper is a separate process that starts after the child is gone: wait for its effect on docker, bounded.
		// Bound: the reaper's own wait for the ended process (30 s at most) plus its sweeps under a loaded docker.
		const deadline = Date.now() + 120_000;
		let left = await leftovers(made.runId);
		while (left.length > 0 && Date.now() < deadline) {
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
			left = await leftovers(made.runId);
		}
		assert.deepEqual(left, [], "the reaper removed the network of the ended process");
	});
});

describe("a stack that is down", () => {
	it("leaves nothing that pins the worktree: while up its container mounts files of the worktree, after dispose the container is gone", async () => {
		const stackCleanups = new Cleanups();
		const info = await stackCleanups.track(newBenchStackInfo(stackCleanups));
		try {
			const container = await startBenchStack(info);
			assert.equal(await findContainer(info.project), container);
			const mounts = JSON.parse(await runChecked("docker", ["inspect", "--format", "{{json .Mounts}}", container])) as Array<{ Type: string; Source: string }>;
			// The factory folder of THIS worktree, from where the test file lies: a worktree can be a sibling folder of the repository or live
			// inside it (.claude/worktrees/<name>), so no folder name is assumed.
			const factoryRoot = `${fileURLToPath(new URL("..", import.meta.url)).replaceAll("\\", "/").replace(/\/+$/u, "")}/`.toLowerCase();
			// Docker Desktop reports a host path as `E:\...` or, depending on its backend, as `/run/desktop/mnt/host/e/...` (also `/host_mnt/e/...`).
			const hostPath = (source: string): string => `${source.replaceAll("\\", "/").replace(/^\/(?:run\/desktop\/mnt\/host|host_mnt)\/([a-z])\//iu, "$1:/")}/`.toLowerCase();
			const fromWorktree = mounts.filter((mount) => mount.Type === "bind" && hostPath(mount.Source).startsWith(factoryRoot));
			assert.ok(fromWorktree.length > 0, `bind mounts from the worktree are what pin its folder: ${JSON.stringify(mounts.map((mount) => mount.Source))}`);
			await stackCleanups.runAll();
			assert.notEqual((await run("docker", ["inspect", container])).code, 0, "the container, with its mounts, no longer exists");
			assert.deepEqual(await leftovers(info.runId), []);
		} finally {
			await stackCleanups.runAll();
		}
	});
});
