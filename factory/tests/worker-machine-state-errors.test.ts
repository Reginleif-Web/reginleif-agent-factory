// The class "a missing or unreadable state of the machine is not an invalid input" (temporal.md "Retry classes"): a worktree gone, a
// repository missing, an adapter not set up are machine conditions. They are retried and end a task BLOCKED, never FAILED, so each site
// throws the machine-state type (a retried kind), never `ValidationError`. A wrong argument stays `invalid`. Real Git, a scratch repository.
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { AdapterError } from "../adapters/api.ts";
import { ActivityError, CONTRACT_VERSION, MachineStateError } from "../contracts/machine-activities.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import { toActivityError } from "../worker/activities/wrap.ts";
import { GitLayerError, type GitLayerPaths, checkBaseMerge, commitLeftovers, computeChanges, createWorktree, hasUnpublishedWork, publishBranch } from "../worker/git/index.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { briefOf, makeWorld } from "./worker-helpers.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
const fwd = (p: string): string => p.replaceAll("\\", "/");
const V = CONTRACT_VERSION;

const isMachineState = (code: string) => (error: unknown): boolean => error instanceof GitLayerError && error.code === code && error.retry === "infra";

describe("the Git layer: a missing state of the machine is a retried code", () => {
	let scratch: OwnedDir;
	let root: string;
	let paths: GitLayerPaths;
	beforeEach(async () => {
		scratch = await makeScratch("af-machine-state-");
		root = fs.realpathSync(scratch.path);
		const repo = path.join(root, "repo");
		const remote = path.join(root, "remote.git");
		fs.mkdirSync(repo);
		g(repo, "init", "-q", "-b", "main");
		fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
		g(repo, "add", ".");
		g(repo, "commit", "-q", "-m", "base");
		g(root, "init", "-q", "--bare", remote);
		g(repo, "remote", "add", "origin", fwd(remote));
		paths = { repoRoot: repo, worktreesRoot: path.join(root, "wt"), sealRoot: path.join(root, "seal"), remotes: { origin: fwd(remote) } };
	});
	afterEach(async () => {
		await disposeScratch(scratch);
	});

	test("a worktree gone from disk: every call that needs it says WorktreeMissing (infra)", async () => {
		fs.mkdirSync(paths.worktreesRoot, { recursive: true });
		const gone = path.join(paths.worktreesRoot, "gone");
		const identity = { message: "m", authorName: "a", authorEmail: "a@example.invalid" };
		await assert.rejects(commitLeftovers(paths, gone, identity), isMachineState("WorktreeMissing"));
		await assert.rejects(hasUnpublishedWork(paths, gone, "origin"), isMachineState("WorktreeMissing"));
		await assert.rejects(publishBranch(paths, { worktreePath: gone, branch: "task/x", target: "origin" }), isMachineState("WorktreeMissing"));
		await assert.rejects(checkBaseMerge(paths, { worktreePath: gone, branch: "task/x", target: "main", remote: "origin" }), isMachineState("WorktreeMissing"));
	});

	test("a folder under the worktrees root that is not a worktree of the repository is WorktreeMissing", async () => {
		const stray = path.join(paths.worktreesRoot, "stray");
		fs.mkdirSync(stray, { recursive: true });
		await assert.rejects(commitLeftovers(paths, stray, { message: "m", authorName: "a", authorEmail: "a@example.invalid" }), isMachineState("WorktreeMissing"));
	});

	test("a baseline commit that no longer exists is WorktreeMissing", async () => {
		const wt = await createWorktree(paths, { key: "impl-1", branch: "task/one", baseRef: "main" });
		g(wt.worktreePath, "commit", "-q", "--allow-empty", "-m", "more");
		const baseline = { head: "0".repeat(40), branch: "task/one", porcelain: [], untracked: [] };
		await assert.rejects(computeChanges(wt.worktreePath, baseline, paths), isMachineState("WorktreeMissing"));
	});

	test("a repository that is missing is RepoMissing (infra)", async () => {
		await assert.rejects(createWorktree({ ...paths, repoRoot: path.join(root, "missing") }, { key: "k", branch: "task/k", baseRef: "main" }), isMachineState("RepoMissing"));
	});

	test("a remote the machine settings do not name is RemoteMissing (infra): the repository's defaultTarget is not an argument of the task", async () => {
		const wt = await createWorktree(paths, { key: "impl-2", branch: "task/two", baseRef: "main" });
		g(paths.repoRoot, "remote", "remove", "origin"); // the worker's settings name no remote (the layer refuses a repository that carries its own url)
		const absent = { ...paths, remotes: {} };
		await assert.rejects(checkBaseMerge(absent, { worktreePath: wt.worktreePath, branch: "task/two", target: "main", remote: "origin" }), isMachineState("RemoteMissing"));
		await assert.rejects(publishBranch(absent, { worktreePath: wt.worktreePath, branch: "task/two", target: "origin" }), isMachineState("RemoteMissing"));
		await assert.rejects(hasUnpublishedWork(absent, wt.worktreePath, "origin"), isMachineState("RemoteMissing"));
	});

	test("a wrong argument stays invalid", async () => {
		await assert.rejects(createWorktree(paths, { key: "k", branch: "task/k", baseRef: "no-such-ref" }), (e: unknown) => e instanceof GitLayerError && e.code === "BadInput" && e.retry === "invalid");
		const wt = await createWorktree(paths, { key: "k2", branch: "task/k2", baseRef: "main" });
		await assert.rejects(publishBranch(paths, { worktreePath: wt.worktreePath, branch: "task/k2", target: "bad name" }), (e: unknown) => e instanceof GitLayerError && e.code === "BadInput" && e.retry === "invalid");
	});
});

describe("the activities: a machine condition is a retried kind", () => {
	test("PublishArtifacts and CheckBaseMerge for a branch no worktree holds", async (t) => {
		const world = await makeWorld(t);
		const acts = createMachineActivities(world.machine().deps);
		const retried = (error: unknown): boolean => error instanceof ActivityError && error.errorClass !== "invalid" && error.retryable;
		await assert.rejects(acts.PublishArtifacts({ contractVersion: V, branch: "task/none", target: "main" }), retried);
		await assert.rejects(acts.CheckBaseMerge({ contractVersion: V, branch: "task/none", target: "main" }), retried);
	});

	test("a start for an execution nothing was prepared for", async (t) => {
		const world = await makeWorld(t);
		const acts = createMachineActivities(world.machine().deps);
		world.api.briefs.set("exec-x", briefOf("exec-x"));
		await assert.rejects(acts.StartAgentExecution({ contractVersion: V, executionId: "exec-x", worktreePath: path.join(world.worktrees, "exec-x"), role: "implement", agentId: "agent-1" }),
			(error: unknown) => error instanceof ActivityError && error.errorClass !== "invalid" && error.retryable);
	});

	test("no adapter of the provider on this machine", async (t) => {
		const world = await makeWorld(t);
		const id = "exec-noadapter";
		const acts = createMachineActivities(world.machine({ adapters: {} } as never).deps);
		world.api.briefs.set(id, briefOf(id));
		const prepared = (await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: "https://example.invalid/owner/repo.git", baseRef: "main" })) as { worktreePath: string };
		await assert.rejects(acts.StartAgentExecution({ contractVersion: V, executionId: id, worktreePath: prepared.worktreePath, role: "implement", agentId: briefOf(id).agentId }),
			(error: unknown) => error instanceof ActivityError && error.errorClass !== "invalid" && /adapter set up/u.test(error.message));
	});

	test("the mapping: MachineStateError and an unusable adapter environment are retried; a bad input of an adapter is not", () => {
		for (const cause of [new MachineStateError("x"), new AdapterError("EnvironmentFailed", "x")]) {
			const error = toActivityError("StartAgentExecution", cause);
			assert.ok(error instanceof ActivityError && error.errorClass !== "invalid" && error.retryable);
		}
		const bad = toActivityError("StartAgentExecution", new AdapterError("BadInput", "x"));
		assert.ok(bad instanceof ActivityError && bad.errorClass === "invalid");
	});
});
