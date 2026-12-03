// A worker remembers only answers that are final (contracts/machine-activities.ts, `remember`; worker/activities/wrap.ts):
//   - CleanupWorkspace: `kept` (unpublished work) is true for now and is asked again by the next order, after the publish, so a later
//     cleanup removes the worktree; only `removed` is remembered;
//   - PublishArtifacts: an answer is for one head commit of the branch, so a re-publish after new commits pushes them, while a repeat at
//     the same head still does nothing.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { CONTRACT_VERSION } from "../contracts/machine-activities.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import { briefOf, makeWorld, REPO_URL, type World } from "./worker-helpers.ts";

const V = CONTRACT_VERSION;

const prepared = async (world: World, id: string, machine: ReturnType<World["machine"]>) => {
	const acts = createMachineActivities(machine.deps);
	world.api.briefs.set(id, briefOf(id));
	world.script(id, [{ out: "x\n" }]);
	const { worktreePath } = (await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
	return { acts, worktreePath };
};

describe("a worker remembers only final answers", () => {
	test("a `kept` cleanup is asked again: after the publish the later cleanup removes the worktree, and the removal is then remembered", async (t) => {
		const world = await makeWorld(t);
		let published = false;
		const gitOps = Object.assign(Object.create(world.git) as typeof world.git, {
			cleanup: async (_repo: string, worktreePath: string) => { world.git.events.push(`git:cleanup:${worktreePath}`); return published ? { status: "removed" as const } : { status: "kept" as const }; },
		});
		const { acts, worktreePath } = await prepared(world, "exec-kept-later", world.machine({ gitOps }));
		const input = { contractVersion: V, worktreePath };
		assert.deepEqual(await acts.CleanupWorkspace(input), { status: "kept", reason: "unpublishedChanges" });
		published = true; // the work is published; the next cleanup order arrives
		assert.deepEqual(await acts.CleanupWorkspace(input), { status: "removed" }, "the old `kept` was not remembered");
		assert.deepEqual(await acts.CleanupWorkspace(input), { status: "removed" });
		assert.equal(world.git.events.filter((event) => event === `git:cleanup:${worktreePath}`).length, 2, "kept, then removed; the removal is not done a third time");
	});

	test("a re-publish after new commits pushes them; a repeat at the same head pushes nothing", async (t) => {
		const world = await makeWorld(t);
		const id = "exec-republish";
		const { acts } = await prepared(world, id, world.machine());
		const input = { contractVersion: V, branch: `task/${id}`, target: "main" };
		const pushes = (): number => world.git.events.filter((event) => event.startsWith("git:publish")).length;
		await acts.PublishArtifacts(input);
		await acts.PublishArtifacts(input);
		assert.equal(pushes(), 1, "the same head: the stored answer");
		world.git.head = "c2-after-new-commits";
		await acts.PublishArtifacts(input);
		assert.equal(pushes(), 2, "a new head: the new commits are pushed");
		await acts.PublishArtifacts(input);
		assert.equal(pushes(), 2, "and the answer for the new head is remembered in turn");
	});
});
