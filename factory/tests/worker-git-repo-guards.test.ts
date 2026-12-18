// Guards of worker/git/hardening.ts around WHICH repository a call runs in, found without a test by the mutation check of the Git gateway
// (docs/reports/git-gateway-mutation-checks.md). The poisoned-config tests of worker-git.test.ts mask the first one: a redirected `.git` whose
// repository holds a program key is refused for the key, so a redirect to a clean repository was never tried.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";

import type { OwnedDir } from "../deploy/owned.ts";
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import { GitLayerError, resolveInside, runGit, runRemoteGit, type GitPolicy } from "../worker/git/hardening.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

let scratch: OwnedDir;
let root: string;
const fwd = (p: string): string => p.replaceAll("\\", "/");
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const policyFor = (repoRoot: string, name: string): GitPolicy => ({ repoRoot, remotes: {}, sealRoot: path.join(root, `seal-${name}`) });
const rejected = async (call: () => Promise<unknown>): Promise<GitLayerError> => {
	try { await call(); } catch (error) { assert.ok(error instanceof GitLayerError, String(error)); return error; }
	throw new assert.AssertionError({ message: "the call was not refused" });
};
const initRepo = (name: string): string => {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	return dir;
};

before(async () => {
	scratch = await makeScratch("af-git-repo-guards-");
	root = fs.realpathSync(scratch.path);
});
after(async () => { await disposeScratch(scratch); });

describe("which repository a call runs in", () => {
	test("a .git pointer redirected to another repository is refused even when that repository's config is clean", async () => {
		const registered = initRepo("registered");
		const other = initRepo("other");
		const wt = path.join(root, "wt");
		fs.mkdirSync(wt);
		fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${fwd(path.join(other, ".git"))}\n`);
		const error = await rejected(() => runGit(["status", "--porcelain"], { cwd: wt, policy: policyFor(registered, "redirect") }));
		assert.equal(error.code, "UnsafeGitConfig");
		assert.match(error.message, /redirected/u);
	});

	test("a registered repoRoot that is not a top-level repository is refused (runGit)", async () => {
		const repo = initRepo("toplevel");
		const inner = path.join(repo, "sub");
		fs.mkdirSync(inner);
		const error = await rejected(() => runGit(["status", "--porcelain"], { cwd: repo, policy: policyFor(inner, "inner") }));
		assert.equal(error.code, "RepoMissing", "the registered path is a machine setting, not an argument");
		assert.equal(error.retry, "infra");
		assert.match(error.message, /top-level/u);
	});

	test("a registered repoRoot that is not a top-level repository is refused (runRemoteGit)", async () => {
		const plain = path.join(root, "plain");
		fs.mkdirSync(plain);
		const error = await rejected(() => runRemoteGit(["ls-remote", "x"], { policy: policyFor(plain, "plain") }));
		assert.equal(error.code, "RepoMissing", "the registered path is a machine setting, not an argument");
		assert.equal(error.retry, "infra");
		assert.match(error.message, /top-level/u);
	});
});

describe("calls on something that is not a repository, and paths with a NUL byte", () => {
	// Git looks for a repository in every folder above the one it runs in, so a plain folder is "no repository" only when none of its
	// parents is one; the scratch folder lies under the temp directory, which is inside the project's worktree when TEMP is the project's
	// .tmp. A `.git` pointer to a folder that is no repository ends the search at the folder itself, in any environment.
	test("a call in a folder whose .git is no repository is RepoMissing, not another error", async () => {
		const registered = initRepo("registered-2");
		const nowhere = path.join(root, "nowhere");
		fs.mkdirSync(nowhere);
		fs.writeFileSync(path.join(nowhere, ".git"), `gitdir: ${fwd(path.join(root, "no-such-git-dir"))}\n`);
		const error = await rejected(() => runGit(["status", "--porcelain"], { cwd: nowhere, policy: policyFor(registered, "nowhere") }));
		assert.equal(error.code, "RepoMissing");
	});

	test("a plain folder inside another repository is that repository, which is not the registered one", async () => {
		const registered = initRepo("registered-3");
		const enclosing = initRepo("enclosing");
		const inside = path.join(enclosing, "plain");
		fs.mkdirSync(inside);
		const error = await rejected(() => runGit(["status", "--porcelain"], { cwd: inside, policy: policyFor(registered, "inside") }));
		assert.equal(error.code, "UnsafeGitConfig");
	});

	test("a path with a NUL byte is a PathEscape of the validator, not an error of the file system", async () => {
		const error = await rejected(() => resolveInside(root, "a\0b"));
		assert.equal(error.code, "PathEscape");
	});
});

describe("the shell repository of the remote calls", () => {
	test("its config is written back to the exact worker text when something changed it between two calls", async () => {
		const repo = initRepo("remote-source");
		const bare = path.join(root, "bare.git");
		git(root, "init", "-q", "--bare", "-b", "main", bare);
		const policy = policyFor(repo, "shell");
		await runRemoteGit(["ls-remote", fwd(bare)], { policy });
		const config = path.join(policy.sealRoot, "git-shell.git", "config");
		const original = fs.readFileSync(config, "utf8");
		fs.appendFileSync(config, "[core]\n\tsshCommand = evil\n");
		await runRemoteGit(["ls-remote", fwd(bare)], { policy });
		assert.equal(fs.readFileSync(config, "utf8"), original);
	});
});
