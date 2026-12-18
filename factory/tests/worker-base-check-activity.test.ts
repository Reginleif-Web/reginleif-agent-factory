// CheckBaseMerge at the level of the worker's activities (contracts/machine-activities.ts): the answer of the Git layer reaches the contract
// unchanged, nothing is stored under a key (the target moves), a transient Git cause is a failure the lifecycle retries, never a result.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { ActivityError, CONTRACT_VERSION, MACHINE_CONTRACTS } from "../contracts/machine-activities.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import { toActivityError } from "../worker/activities/wrap.ts";
import { GitLayerError } from "../worker/git/index.ts";
import { briefOf, makeWorld, REPO_URL } from "./worker-helpers.ts";

const V = CONTRACT_VERSION;

const prepared = async (t: Parameters<typeof makeWorld>[0]) => {
	const world = await makeWorld(t);
	const id = "exec-base";
	const acts = createMachineActivities(world.machine().deps);
	world.api.briefs.set(id, briefOf(id));
	await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" });
	return { world, id, acts };
};

describe("CheckBaseMerge", () => {
	test("a clean answer and a conflict reach the contract as Git gave them, for the branch and the target of the call", async (t) => {
		const { world, id, acts } = await prepared(t);
		const input = { contractVersion: V, branch: `task/${id}`, target: "main" };
		assert.deepEqual(await acts.CheckBaseMerge(input), { status: "clean", tip: "tip-1" });
		world.git.baseCheck = { status: "conflict", tip: "tip-2", paths: ["a.txt", "dir/b.txt"] };
		assert.deepEqual(await acts.CheckBaseMerge(input), { status: "conflict", tip: "tip-2", paths: ["a.txt", "dir/b.txt"] });
		assert.deepEqual(world.git.baseChecks, [{ branch: `task/${id}`, target: "main" }, { branch: `task/${id}`, target: "main" }]);
	});

	test("nothing is remembered: the same call asks Git again, because the target has moved on", async (t) => {
		const { world, id, acts } = await prepared(t);
		const input = { contractVersion: V, branch: `task/${id}`, target: "main" };
		await acts.CheckBaseMerge(input);
		await acts.CheckBaseMerge(input);
		assert.equal(world.git.baseChecks.length, 2);
		assert.equal(MACHINE_CONTRACTS.CheckBaseMerge.remember, null);
		assert.equal(MACHINE_CONTRACTS.CheckBaseMerge.key({} as never), undefined);
	});

	test("a branch no worktree of this machine holds is a machine condition: retried, never an invalid-input kind", async (t) => {
		const { acts } = await prepared(t);
		await assert.rejects(acts.CheckBaseMerge({ contractVersion: V, branch: "task/unknown", target: "main" }), (e: unknown) => e instanceof ActivityError && e.kind === "HeartbeatTimeout" && e.errorClass !== "invalid" && e.retryable);
	});

	test("a remote that cannot be read is a retried failure of the activity (the class of every transient Git cause), never an answer", async (t) => {
		const { world, id, acts } = await prepared(t);
		world.git.baseCheck = new GitLayerError("GitFailed", "git fetch failed (128): could not read from the remote repository");
		await assert.rejects(acts.CheckBaseMerge({ contractVersion: V, branch: `task/${id}`, target: "main" }), (e: unknown) => e instanceof ActivityError && e.kind === "HeartbeatTimeout" && e.retryable);
		assert.ok(toActivityError("CheckBaseMerge", new GitLayerError("GitFailed", "x")) instanceof ActivityError);
	});

	test("a conflict without a path is not a valid answer of the contract", () => {
		assert.equal(MACHINE_CONTRACTS.CheckBaseMerge.output.safeParse({ status: "conflict", tip: "t", paths: [] }).success, false);
		assert.equal(MACHINE_CONTRACTS.CheckBaseMerge.output.safeParse({ status: "conflict", tip: "t", paths: ["a"] }).success, true);
		assert.equal(MACHINE_CONTRACTS.CheckBaseMerge.output.safeParse({ status: "unreadable", tip: "t" }).success, false);
	});
});
