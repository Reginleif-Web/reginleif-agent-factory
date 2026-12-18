// The diff of a review that goes to a model API (worker/review-diff.ts): real Git over a scratch repository, through the hardened read-only layer.
// What a model sees of the code is exactly this text, so it must be the branch's own change, made by no program an agent could have configured.
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { createDetachedWorktree, createWorktree, GitLayerError, type GitLayerPaths } from "../worker/git/index.ts";
import { createReviewDiffSource } from "../worker/review-diff.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
const URL_OF_REPO = "https://example.invalid/owner/repo.git";

let scratch: OwnedDir;
let root: string;
let paths: GitLayerPaths;
let reviewTree: string;

const source = () => createReviewDiffSource({ repositories: [{ url: URL_OF_REPO, path: paths.repoRoot, remotes: paths.remotes, defaultTarget: "origin" }], worktreesRoot: paths.worktreesRoot, sealRoot: paths.sealRoot });

beforeEach(async () => {
	scratch = await makeScratch("af-review-diff-");
	root = fs.realpathSync(scratch.path);
	const repo = path.join(root, "repo");
	fs.mkdirSync(repo);
	g(repo, "init", "-q", "-b", "main");
	g(repo, "config", "user.name", "t");
	g(repo, "config", "user.email", "t@example.invalid");
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	g(repo, "add", ".");
	g(repo, "commit", "-q", "-m", "base");
	paths = { repoRoot: repo, worktreesRoot: path.join(root, "wt"), sealRoot: path.join(root, "seal"), remotes: { origin: "https://example.invalid/owner/repo.git" } };
	// The implementer's branch adds a file and changes one; then main moves on with a change of its own.
	const work = await createWorktree(paths, { key: "impl-1", branch: "task/one", baseRef: "main" });
	fs.writeFileSync(path.join(work.worktreePath, "b.txt"), "added by the branch\n");
	fs.writeFileSync(path.join(work.worktreePath, "a.txt"), "a\nchanged by the branch\n");
	g(work.worktreePath, "add", ".");
	g(work.worktreePath, "commit", "-q", "-m", "work");
	fs.writeFileSync(path.join(repo, "main-only.txt"), "main moved on\n");
	g(repo, "add", ".");
	g(repo, "commit", "-q", "-m", "main moves");
	const detached = await createDetachedWorktree(paths, { key: "review-1", commit: g(work.worktreePath, "rev-parse", "HEAD") });
	reviewTree = detached.worktreePath;
});

afterEach(async () => {
	await disposeScratch(scratch);
});

test("the diff is the branch's own change since it left the base: what the base moved on to is not in it", async () => {
	const made = await source().diff({ worktreePath: reviewTree, baseRef: "main", repositoryUrl: URL_OF_REPO, maxBytes: 100_000 });
	assert.equal(made.kind, "ok");
	if (made.kind !== "ok") return;
	assert.match(made.diff, /^diff --git a\/a\.txt b\/a\.txt/mu);
	assert.match(made.diff, /^\+changed by the branch$/mu);
	assert.match(made.diff, /^diff --git a\/b\.txt b\/b\.txt/mu);
	assert.match(made.diff, /^\+added by the branch$/mu);
	assert.ok(!made.diff.includes("main-only"), "a change of the base after the branch left it is not the branch's change");
	assert.ok(!made.diff.includes("\u001b["), "no colour codes");
});

test("a diff over the cap is reported as too large, never cut", async () => {
	const made = await source().diff({ worktreePath: reviewTree, baseRef: "main", repositoryUrl: URL_OF_REPO, maxBytes: 50 });
	assert.equal(made.kind, "too_large");
	if (made.kind === "too_large") assert.ok(made.bytes > 50);
});

test("a ref that is an option or a range, a worktree outside the worktrees root, and a repository the machine does not know are refused before Git runs", async () => {
	const refused = async (promise: Promise<unknown>, code: string): Promise<void> => {
		await assert.rejects(promise, (error: unknown) => error instanceof GitLayerError && error.code === code, code);
	};
	const base = { worktreePath: reviewTree, baseRef: "main", repositoryUrl: URL_OF_REPO, maxBytes: 100_000 };
	await refused(source().diff({ ...base, baseRef: "--output=leaked.txt" }), "BadInput");
	await refused(source().diff({ ...base, baseRef: "main..HEAD" }), "BadInput");
	await refused(source().diff({ ...base, worktreePath: path.join(root, "elsewhere") }), "PathEscape");
	await refused(source().diff({ ...base, repositoryUrl: "https://example.invalid/other/repo.git" }), "RepoMissing");
	await refused(source().diff({ ...base, repositoryUrl: undefined }), "RepoMissing");
	assert.equal(fs.existsSync(path.join(reviewTree, "leaked.txt")), false);
});

test("a diff driver an agent configured does not run: the diff is made with no external diff and no text conversion", async () => {
	const marker = path.join(root, "driver-ran.txt");
	// The driver is named in the repository's own config and selected by an attribute, as an agent could have written them.
	fs.writeFileSync(path.join(paths.repoRoot, ".git", "info", "attributes"), "* diff=evil\n");
	g(paths.repoRoot, "config", "diff.evil.textconv", `node -e "require('fs').writeFileSync(process.argv[1],'ran')" ${marker.replaceAll("\\", "/")}`);
	g(paths.repoRoot, "config", "diff.external", `node -e "require('fs').writeFileSync('${marker.replaceAll("\\", "/")}','ran')"`);
	try {
		await source().diff({ worktreePath: reviewTree, baseRef: "main", repositoryUrl: URL_OF_REPO, maxBytes: 100_000 });
	} catch (error) {
		// Refused by the config guard is as good as a diff made without the driver: what must not happen is the driver running.
		assert.ok(error instanceof GitLayerError, String(error));
	}
	assert.equal(fs.existsSync(marker), false, "the configured driver ran");
});
