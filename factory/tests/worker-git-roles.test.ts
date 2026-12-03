// The worktrees of the roles (temporal.md "Runs, their roles and their ids"): a read-only role (review, settle) has its own worktree,
// detached at the commit that holds the implementer's result, and the implementer's result is committed on its branch before anyone
// reads it. Real Git, a scratch repository (tests/scratch.ts).
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	GitLayerError,
	type GitLayerPaths,
	cleanupWorktree,
	commitLeftovers,
	createDetachedWorktree,
	createWorktree,
	resolveWorktree,
} from "../worker/git/index.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import type { OwnedDir } from "../deploy/owned.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
const fwd = (p: string): string => p.replaceAll("\\", "/");
const IDENTITY = { message: "Agent Factory: test", authorName: "Agent Factory", authorEmail: "agent-factory@localhost" };

let root: string;
let scratch: OwnedDir;
let paths: GitLayerPaths;
let base: string;

beforeEach(async () => {
	scratch = await makeScratch("af-roles-");
	root = fs.realpathSync(scratch.path);
	const repo = path.join(root, "repo");
	const remote = path.join(root, "remote.git");
	fs.mkdirSync(repo);
	g(repo, "init", "-q", "-b", "main");
	g(repo, "config", "user.name", "t");
	g(repo, "config", "user.email", "t@example.invalid");
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	g(repo, "add", ".");
	g(repo, "commit", "-q", "-m", "base");
	base = g(repo, "rev-parse", "HEAD");
	g(root, "init", "-q", "--bare", remote);
	g(repo, "remote", "add", "origin", fwd(remote));
	paths = { repoRoot: repo, worktreesRoot: path.join(root, "wt"), sealRoot: path.join(root, "seal"), remotes: { origin: fwd(remote) } };
});

afterEach(async () => {
	await disposeScratch(scratch);
});

describe("commit of the implementer's result", () => {
	test("what the agent left uncommitted becomes one commit by the worker; its own files stay out; a second call commits nothing", async () => {
		const wt = await createWorktree(paths, { key: "impl-1", branch: "task/one", baseRef: "main" });
		fs.writeFileSync(path.join(wt.worktreePath, "a.txt"), "changed\n");
		fs.writeFileSync(path.join(wt.worktreePath, "new.txt"), "new\n");
		fs.mkdirSync(path.join(wt.worktreePath, ".claude"));
		fs.writeFileSync(path.join(wt.worktreePath, ".claude", "settings.local.json"), "{}\n");
		const first = await commitLeftovers(paths, wt.worktreePath, IDENTITY);
		assert.equal(first.committed, true);
		assert.equal(g(wt.worktreePath, "rev-parse", "HEAD"), first.head);
		assert.deepEqual(g(wt.worktreePath, "show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["a.txt", "new.txt"]);
		assert.equal(g(wt.worktreePath, "log", "-1", "--format=%an <%ae>"), "Agent Factory <agent-factory@localhost>");
		assert.equal(g(wt.worktreePath, "rev-list", "--count", `${base}..HEAD`), "1");
		const second = await commitLeftovers(paths, wt.worktreePath, IDENTITY);
		assert.deepEqual(second, { committed: false, head: first.head });
	});

	test("an agent that committed everything itself gets no extra commit", async () => {
		const wt = await createWorktree(paths, { key: "impl-2", branch: "task/two", baseRef: "main" });
		fs.writeFileSync(path.join(wt.worktreePath, "b.txt"), "b\n");
		g(wt.worktreePath, "add", "b.txt");
		g(wt.worktreePath, "commit", "-q", "-m", "mine");
		const head = g(wt.worktreePath, "rev-parse", "HEAD");
		assert.deepEqual(await commitLeftovers(paths, wt.worktreePath, IDENTITY), { committed: false, head });
	});

	test("a detached worktree is refused: a read-only role commits nothing", async () => {
		const own = await createDetachedWorktree(paths, { key: "rev-1", commit: base });
		await assert.rejects(commitLeftovers(paths, own.worktreePath, IDENTITY), (e: unknown) => e instanceof GitLayerError && e.code === "WorktreeMismatch");
	});
});

describe("the own worktree of a read-only role", () => {
	test("detached at the implementer's commit while the implementer's worktree holds the branch: no branch conflict, no shared directory", async () => {
		const impl = await createWorktree(paths, { key: "impl-1", branch: "task/one", baseRef: "main" });
		fs.writeFileSync(path.join(impl.worktreePath, "result.txt"), "result\n");
		const { head } = await commitLeftovers(paths, impl.worktreePath, IDENTITY);
		const own = await createDetachedWorktree(paths, { key: "rev-1", commit: head });
		assert.notEqual(own.worktreePath, impl.worktreePath);
		assert.equal(own.created, true);
		assert.equal(own.baseline.branch, null, "no branch");
		assert.equal(g(own.worktreePath, "rev-parse", "HEAD"), head);
		assert.equal(fs.readFileSync(path.join(own.worktreePath, "result.txt"), "utf8"), "result\n");
		assert.equal((await resolveWorktree(paths, own.worktreePath))?.branch, null);
		assert.equal(g(paths.repoRoot, "branch", "--list", "detached/*"), "", "the label is not a branch of the repository");
	});

	test("a repeat with the same key and commit finds the worktree; another commit is refused; a branch name is not a commit", async () => {
		const first = await createDetachedWorktree(paths, { key: "rev-1", commit: base });
		const again = await createDetachedWorktree(paths, { key: "rev-1", commit: base });
		assert.equal(again.created, false);
		assert.equal(again.worktreePath, first.worktreePath);
		const impl = await createWorktree(paths, { key: "impl-1", branch: "task/one", baseRef: "main" });
		fs.writeFileSync(path.join(impl.worktreePath, "x.txt"), "x\n");
		const { head } = await commitLeftovers(paths, impl.worktreePath, IDENTITY);
		await assert.rejects(createDetachedWorktree(paths, { key: "rev-1", commit: head }), (e: unknown) => e instanceof GitLayerError && e.code === "WorktreeMismatch");
		await assert.rejects(createDetachedWorktree(paths, { key: "rev-2", commit: "main" }), (e: unknown) => e instanceof GitLayerError && e.code === "BadInput");
	});

	test("cleanup removes a clean one, refuses one with edits, and leaves the implementer's worktree and branch", async () => {
		const impl = await createWorktree(paths, { key: "impl-1", branch: "task/one", baseRef: "main" });
		const clean = await createDetachedWorktree(paths, { key: "rev-1", commit: base });
		assert.deepEqual(await cleanupWorktree(paths, clean.worktreePath, "origin"), { status: "removed" });
		assert.equal(fs.existsSync(clean.worktreePath), false);
		assert.equal(g(paths.repoRoot, "config", "--local", "--list").includes("factoryworktree.rev-1"), false, "its recorded identity goes with it");
		assert.equal(fs.existsSync(impl.worktreePath), true);
		const dirty = await createDetachedWorktree(paths, { key: "rev-2", commit: base });
		fs.writeFileSync(path.join(dirty.worktreePath, "stray.txt"), "s\n");
		await assert.rejects(cleanupWorktree(paths, dirty.worktreePath, "origin"), (e: unknown) => e instanceof GitLayerError && e.code === "UnpublishedWork");
		assert.equal(fs.existsSync(dirty.worktreePath), true);
	});
});
