// The check before a publication (temporal.md "The base moved", governance.md): do the task's commits merge cleanly onto the current tip
// of the target branch of the remote? Real Git in throwaway repositories, as worker-git.test.ts. The check fetches the tip and merges in
// memory (`git merge-tree --write-tree`): it never touches a worktree, a branch, the index or the remote, and it never resets or forces.
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { GitLayerError, baseRefOf, checkBaseMerge, createWorktree, publishBranch, runShellGit, type GitLayerPaths } from "../worker/git/index.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import type { OwnedDir } from "../deploy/owned.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
const fwd = (p: string): string => p.replaceAll("\\", "/");

let root: string;
let scratch: OwnedDir;
let paths: GitLayerPaths;
let remote: string;

beforeEach(async () => {
	scratch = await makeScratch("af-base-");
	root = fs.realpathSync(scratch.path);
	const repo = path.join(root, "repo");
	remote = path.join(root, "remote.git");
	fs.mkdirSync(repo);
	g(repo, "init", "-q", "-b", "main");
	g(repo, "config", "user.name", "t");
	g(repo, "config", "user.email", "t@example.invalid");
	fs.writeFileSync(path.join(repo, "shared.txt"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\n");
	fs.writeFileSync(path.join(repo, "other.txt"), "other\n");
	g(repo, "add", ".");
	g(repo, "commit", "-q", "-m", "base");
	g(root, "init", "-q", "--bare", remote);
	g(repo, "remote", "add", "origin", fwd(remote));
	g(repo, "push", "-q", "origin", "main");
	paths = { repoRoot: repo, worktreesRoot: path.join(root, "wt"), sealRoot: path.join(root, "seal"), remotes: { origin: fwd(remote) } };
});

afterEach(async () => {
	await disposeScratch(scratch);
});

const task = (name: string) => createWorktree(paths, { key: `exec-${name}`, branch: `task/${name}`, baseRef: "main" });
const commitIn = (wt: string, file: string, text: string): string => {
	fs.writeFileSync(path.join(wt, file), text);
	g(wt, "add", file);
	g(wt, "commit", "-q", "-m", `edit ${file}`);
	return g(wt, "rev-parse", "HEAD");
};
const check = (name: string, wt: string, target = "main") => checkBaseMerge(paths, { worktreePath: wt, branch: `task/${name}`, target, remote: "origin" });
const remoteMain = (): string => g(root, "--git-dir", fwd(remote), "rev-parse", "main");
const snapshot = (wt: string) => ({ head: g(wt, "rev-parse", "HEAD"), status: g(wt, "status", "--porcelain"), branches: g(paths.repoRoot, "for-each-ref", "refs/heads", "--format=%(refname) %(objectname)"), remote: remoteMain() });

/** The first task is published and its pull request merged: the remote's main moves to its head (what the owner's merge does, by a fast-forward). */
const publishAndMerge = async (name: string, wt: string): Promise<string> => {
	await publishBranch(paths, { worktreePath: wt, branch: `task/${name}`, target: "origin" });
	const head = g(wt, "rev-parse", "HEAD");
	g(root, "--git-dir", fwd(remote), "update-ref", "refs/heads/main", head);
	return head;
};

describe("the base check: do the task's commits merge onto the current tip of the target?", () => {
	test("two tasks change the same lines of one file: after the first is published and merged, the second is a conflict that names the file and the tip", async () => {
		const a = await task("a");
		const b = await task("b");
		commitIn(a.worktreePath, "shared.txt", "one\ntwo\nA\nfour\nfive\nsix\nseven\n");
		commitIn(b.worktreePath, "shared.txt", "one\ntwo\nB\nfour\nfive\nsix\nseven\n");
		assert.deepEqual(await check("b", b.worktreePath), { status: "clean", tip: remoteMain() }, "before the first one is merged the base has not moved: clean");
		const tip = await publishAndMerge("a", a.worktreePath);

		const before = snapshot(b.worktreePath);
		const aBefore = snapshot(a.worktreePath);
		assert.deepEqual(await check("b", b.worktreePath), { status: "conflict", tip, paths: ["shared.txt"] });

		// Nothing was overwritten, reset or lost: both worktrees, every local branch and the remote are as they were.
		assert.deepEqual(snapshot(b.worktreePath), before);
		assert.deepEqual(snapshot(a.worktreePath), aBefore);
		assert.equal(fs.readFileSync(path.join(b.worktreePath, "shared.txt"), "utf8"), "one\ntwo\nB\nfour\nfive\nsix\nseven\n");
		// The tip is kept under a ref of the factory, so the implementer can merge it without a network of its own.
		assert.equal(baseRefOf("task/b"), "refs/factory/base/task/b");
		assert.equal(g(paths.repoRoot, "rev-parse", baseRefOf("task/b")), tip);
		assert.equal(g(paths.repoRoot, "cat-file", "-t", tip), "commit");
	});

	test("a change that does not overlap merges cleanly, in another file and in other lines of the same file", async () => {
		const a = await task("a");
		const b = await task("b");
		const c = await task("c");
		commitIn(a.worktreePath, "shared.txt", "ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n");
		commitIn(b.worktreePath, "other.txt", "other, changed\n");
		commitIn(c.worktreePath, "shared.txt", "one\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n");
		const tip = await publishAndMerge("a", a.worktreePath);
		const before = [snapshot(b.worktreePath), snapshot(c.worktreePath)];
		assert.deepEqual(await check("b", b.worktreePath), { status: "clean", tip });
		assert.deepEqual(await check("c", c.worktreePath), { status: "clean", tip });
		assert.deepEqual([snapshot(b.worktreePath), snapshot(c.worktreePath)], before);
		assert.throws(() => g(paths.repoRoot, "rev-parse", "--verify", "--quiet", baseRefOf("task/b")), "a clean result leaves no ref behind");
	});

	test("a file the target changed and the task deleted is a conflict too, and every conflicting path is named once", async () => {
		const a = await task("a");
		const b = await task("b");
		commitIn(a.worktreePath, "other.txt", "changed by a\n");
		commitIn(a.worktreePath, "shared.txt", "A\ntwo\nthree\nfour\nfive\nsix\nseven\n");
		// The task deletes the file from its tree (the index entry goes, the commit records the deletion): no file-system delete in a test.
		g(b.worktreePath, "update-index", "--force-remove", "other.txt");
		g(b.worktreePath, "commit", "-q", "-m", "delete other");
		commitIn(b.worktreePath, "shared.txt", "B\ntwo\nthree\nfour\nfive\nsix\nseven\n");
		const tip = await publishAndMerge("a", a.worktreePath);
		assert.deepEqual(await check("b", b.worktreePath), { status: "conflict", tip, paths: ["other.txt", "shared.txt"] });
	});

	test("a target the task already contains, or has not moved from, is clean", async () => {
		const b = await task("b");
		commitIn(b.worktreePath, "other.txt", "b\n");
		const result = await check("b", b.worktreePath);
		assert.equal(result.status, "clean");
		const head = await publishAndMerge("b", b.worktreePath);
		assert.deepEqual(await check("b", b.worktreePath), { status: "clean", tip: head });
	});

	test("a remote that cannot be read is a Git failure (retried), never a conflict and never a clean answer", async () => {
		const b = await task("b");
		commitIn(b.worktreePath, "other.txt", "b\n");
		// The remote goes out of reach by a move inside the scratch folder (the scratch's own disposal removes it afterwards), not by a delete.
		fs.renameSync(remote, `${remote}.moved`);
		await assert.rejects(check("b", b.worktreePath), (error: unknown) => error instanceof GitLayerError && error.code === "GitFailed" && error.retry === "infra");
	});

	test("a target branch the remote does not have is a Git failure too, not a clean answer", async () => {
		const b = await task("b");
		commitIn(b.worktreePath, "other.txt", "b\n");
		await assert.rejects(check("b", b.worktreePath, "no-such-branch"), (error: unknown) => error instanceof GitLayerError && error.code === "GitFailed");
	});

	test("inputs are validated: a worktree on another branch, a bad target name and an unconfigured remote are refused", async () => {
		const b = await task("b");
		await assert.rejects(checkBaseMerge(paths, { worktreePath: b.worktreePath, branch: "task/other", target: "main", remote: "origin" }), (e: unknown) => e instanceof GitLayerError && e.code === "WorktreeMismatch");
		await assert.rejects(check("b", b.worktreePath, "--upload-pack=x"), (e: unknown) => e instanceof GitLayerError && e.code === "BadInput");
		await assert.rejects(checkBaseMerge(paths, { worktreePath: b.worktreePath, branch: "task/b", target: "main", remote: "nowhere" }), (e: unknown) => e instanceof GitLayerError && e.code === "RemoteMissing" && e.retry === "infra");
	});

	test("parallel checks of several tasks do not disturb each other", async () => {
		const names = ["p1", "p2", "p3"];
		const trees = await Promise.all(names.map((name) => task(name)));
		const a = await task("a");
		commitIn(a.worktreePath, "shared.txt", "one\ntwo\nA\nfour\nfive\nsix\nseven\n");
		trees.forEach((tree, i) => commitIn(tree.worktreePath, i % 2 === 0 ? "shared.txt" : "other.txt", i % 2 === 0 ? `one\ntwo\nP${i}\nfour\nfive\nsix\nseven\n` : `p${i}\n`));
		await publishAndMerge("a", a.worktreePath);
		const results = await Promise.all(names.map((name, i) => check(name, trees[i]!.worktreePath)));
		assert.deepEqual(results.map((r) => r.status), ["conflict", "clean", "conflict"]);
	});

	test("the shell Git of the check runs only the two calls it needs, never a writer of the repository", async () => {
		for (const args of [["gc"], ["reset", "--hard"], ["update-ref", "refs/heads/main", "HEAD"], ["checkout", "main"]]) {
			await assert.rejects(runShellGit(args, { policy: paths }), (e: unknown) => e instanceof GitLayerError && e.code === "ForbiddenGitOperation", args.join(" "));
		}
	});
});
