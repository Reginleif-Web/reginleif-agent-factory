// A Git operation of the worker that makes state in several steps (a directory, the identity record, the worktree registration, the
// branch, the recorded base) takes all of it back when a step fails. Otherwise a transient failure (an antivirus scanner holding a file
// while Git checks files out: "Updating files: 43%") is permanent: the retry finds the registered worktree or the branch without its
// recorded base and is refused as a different one (`WorktreeMismatch`, not retried). Each test makes one step fail on purpose, checks
// that nothing of the attempt is left, and that the same call then succeeds.
//
// Two ways to fail on purpose, both without a sleep or a timing guess:
//   - a loose object of the base commit is taken away, so `git worktree add` fails while it checks the files out;
//   - a `config.lock` appears the moment `worktree add` has finished, so the write of the recorded base fails (it is taken away again
//     when the rollback starts, as a transient lock would be gone).
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import type { OwnedDir } from "../deploy/owned.ts";
import { GitLayerError, createDetachedWorktree, createWorktree, runGit, runRollbackGit, type GitLayerPaths } from "../worker/git/index.ts";
import { queueSeams, repositoriesInFlight } from "../worker/git/repo-lock.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
/** Git's answer, or null when it exits non-zero. */
const gTry = (cwd: string, ...args: string[]): string | null => {
	try {
		return g(cwd, ...args);
	} catch {
		return null;
	}
};

let scratch: OwnedDir;
let root: string;
let paths: GitLayerPaths;
let baseSha: string;

beforeEach(async () => {
	scratch = await makeScratch("af-git-rollback-");
	root = fs.realpathSync(scratch.path);
	const repo = path.join(root, "repo");
	fs.mkdirSync(repo);
	g(repo, "init", "-q", "-b", "main");
	g(repo, "config", "user.name", "t");
	g(repo, "config", "user.email", "t@example.invalid");
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	fs.writeFileSync(path.join(repo, "b.txt"), "b-content-only-this-file-has\n");
	g(repo, "add", ".");
	g(repo, "commit", "-q", "-m", "base");
	baseSha = g(repo, "rev-parse", "HEAD");
	paths = { repoRoot: repo, worktreesRoot: path.join(root, "wt"), sealRoot: path.join(root, "seal"), remotes: {} };
});

afterEach(async () => {
	delete queueSeams.onGranted;
	delete queueSeams.onReleased;
	await disposeScratch(scratch);
});

/** Takes the loose object of `b.txt` away (what a failed checkout cannot read); the returned function puts it back. */
const loseBlob = async (): Promise<() => void> => {
	const blob = g(paths.repoRoot, "rev-parse", "HEAD:b.txt");
	const file = path.join(paths.repoRoot, ".git", "objects", blob.slice(0, 2), blob.slice(2));
	const bytes = fs.readFileSync(file);
	fs.chmodSync(file, 0o666);
	assert.deepEqual(await scratch.removeBelow(file), []);
	return () => fs.writeFileSync(file, bytes);
};

const releaseSeams = (): void => {
	delete queueSeams.onGranted;
	delete queueSeams.onReleased;
};

/** A `config.lock` that exists from the end of `worktree add` until the rollback's first call that writes. */
const lockConfigAfterWorktreeAdd = (afterAdd?: (worktreePath: string) => void): void => {
	const lock = path.join(paths.repoRoot, ".git", "config.lock");
	let locked = false;
	queueSeams.onReleased = (_key, _mode, label) => {
		if (label?.[0] === "worktree" && label.includes("add") && !locked) {
			fs.writeFileSync(lock, "", { flag: "wx" });
			locked = true;
			afterAdd?.(label[label.indexOf("--") + 1] as string);
		}
	};
	queueSeams.onGranted = (_key, mode, label) => {
		// The rollback's first call that writes shared state: the lock a crashed or racing Git held is gone by now.
		if (locked && mode === "exclusive" && label?.[0] !== "config") {
			fs.renameSync(lock, `${lock}.gone`); // the scratch folder's own cleanup removes it
			locked = false;
		}
	};
};

const configOf = (branchOrKey: string): string[] => (gTry(paths.repoRoot, "config", "--local", "--list") ?? "").split("\n").filter((line) => line.includes(branchOrKey));
const registered = (): string[] => g(paths.repoRoot, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "));

/** Nothing of the attempt is left: no directory, no registration, no branch, no record in the repository's config. */
const assertNothingLeft = (key: string, branch: string): void => {
	assert.equal(fs.existsSync(path.join(paths.worktreesRoot, key)), false, "the directory");
	assert.equal(registered().length, 1, `registered: ${registered().join(", ")}`);
	assert.equal(gTry(paths.repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`), null, "the branch");
	assert.deepEqual(configOf(branch), [], "config of the branch");
	assert.deepEqual(configOf(`factoryworktree.${key}`), [], "config of the detached worktree");
	assert.equal(repositoriesInFlight(), 0);
};

describe("createWorktree takes back what a failed attempt made", () => {
	test("a checkout that fails half way leaves no branch behind, and the same call then succeeds", async () => {
		const restore = await loseBlob();
		await assert.rejects(createWorktree(paths, { key: "exec-1", branch: "task/one", baseRef: "main" }), (error: unknown) => error instanceof GitLayerError && error.code === "GitFailed");
		assertNothingLeft("exec-1", "task/one");
		restore();
		const again = await createWorktree(paths, { key: "exec-1", branch: "task/one", baseRef: "main" });
		assert.equal(again.created, true);
		assert.equal(again.baseCommit, baseSha);
		assert.equal(g(paths.repoRoot, "config", "--local", "--get", "branch.task/one.factorybase"), baseSha);
	});

	test("a worktree that Git registered and filled, whose recorded base then cannot be written, is removed with its branch and records", async () => {
		lockConfigAfterWorktreeAdd();
		await assert.rejects(createWorktree(paths, { key: "exec-1", branch: "task/one", baseRef: "main" }), (error: unknown) => error instanceof GitLayerError && /config/u.test(error.message));
		assertNothingLeft("exec-1", "task/one");
		releaseSeams();
		const again = await createWorktree(paths, { key: "exec-1", branch: "task/one", baseRef: "main" });
		assert.equal(again.created, true);
		assert.equal(g(paths.repoRoot, "config", "--local", "--get", "branch.task/one.factorybase"), baseSha);
	});

	test("a registration whose directory is already gone is dropped with the rest", async () => {
		// The directory is moved away the moment `worktree add` ends: Git still lists the worktree (prunable), the directory is not there.
		const moved: string[] = [];
		lockConfigAfterWorktreeAdd((worktreePath) => {
			const target = `${worktreePath}.moved`;
			fs.renameSync(worktreePath, target);
			moved.push(target);
		});
		await assert.rejects(createWorktree(paths, { key: "exec-1", branch: "task/one", baseRef: "main" }), GitLayerError);
		assert.equal(moved.length, 1);
		assertNothingLeft("exec-1", "task/one");
		releaseSeams();
		const again = await createWorktree(paths, { key: "exec-1", branch: "task/one", baseRef: "main" });
		assert.equal(again.created, true);
	});

	test("a branch that existed before is never taken away: a failed reuse leaves the branch, its recorded base and its earlier owner record as they were", async () => {
		const first = await createWorktree(paths, { key: "exec-1", branch: "task/one", baseRef: "main" });
		const ownerBefore = g(paths.repoRoot, "config", "--local", "--get", "branch.task/one.factoryworktree");
		// The worktree goes the way a finished task's does (the worker's own cleanup needs a remote; the test removes it as Git would).
		g(paths.repoRoot, "worktree", "remove", first.worktreePath);
		const tip = g(paths.repoRoot, "rev-parse", "refs/heads/task/one");
		const restore = await loseBlob();
		await assert.rejects(createWorktree(paths, { key: "exec-2", branch: "task/one", baseRef: "main" }), (error: unknown) => error instanceof GitLayerError && error.code === "GitFailed");
		assert.equal(g(paths.repoRoot, "rev-parse", "refs/heads/task/one"), tip);
		assert.equal(g(paths.repoRoot, "config", "--local", "--get", "branch.task/one.factorybase"), baseSha);
		assert.equal(g(paths.repoRoot, "config", "--local", "--get", "branch.task/one.factoryworktree"), ownerBefore);
		assert.equal(fs.existsSync(path.join(paths.worktreesRoot, "exec-2")), false);
		assert.equal(registered().length, 1);
		restore();
		assert.equal((await createWorktree(paths, { key: "exec-2", branch: "task/one", baseRef: "main" })).created, true);
	});
});

describe("the rollback calls are narrow: the force and the delete the worker never runs elsewhere", () => {
	const options = () => ({ cwd: paths.repoRoot, policy: paths });

	test("`runGit` still refuses a forced worktree removal and a branch delete; only the rollback calls run them", async () => {
		await assert.rejects(runGit(["worktree", "remove", "--force", "--", path.join(paths.worktreesRoot, "x")], options()), (error: unknown) => error instanceof GitLayerError && error.code === "ForbiddenGitOperation");
		await assert.rejects(runGit(["update-ref", "-d", "refs/heads/main"], options()), (error: unknown) => error instanceof GitLayerError && error.code === "ForbiddenGitOperation");
	});

	test("a rollback removes only a worktree inside the worktrees root, and deletes a branch only at the commit given", async () => {
		fs.mkdirSync(paths.worktreesRoot);
		for (const target of [paths.repoRoot, paths.worktreesRoot, path.join(paths.worktreesRoot, "..", "repo"), path.join(root, "elsewhere")]) {
			await assert.rejects(runRollbackGit({ kind: "remove-worktree", path: target, within: paths.worktreesRoot }, options()), (error: unknown) => error instanceof GitLayerError && error.code === "PathEscape", target);
		}
		await assert.rejects(runRollbackGit({ kind: "delete-branch", branch: "main", expected: "main" }, options()), (error: unknown) => error instanceof GitLayerError && error.code === "BadInput");
		// The branch is at `baseSha`: asked to delete it at another commit, Git refuses and the branch stays.
		await assert.rejects(runRollbackGit({ kind: "delete-branch", branch: "main", expected: "1".repeat(40) }, options()), (error: unknown) => error instanceof GitLayerError && error.code === "GitFailed");
		// An all-zero id is no commit: Git takes it as "no check of the old value" and would delete the branch wherever it is.
		await assert.rejects(runRollbackGit({ kind: "delete-branch", branch: "main", expected: "0".repeat(40) }, options()), (error: unknown) => error instanceof GitLayerError && error.code === "BadInput");
		assert.equal(g(paths.repoRoot, "rev-parse", "refs/heads/main"), baseSha);
	});
});

describe("createDetachedWorktree takes back what a failed attempt made", () => {
	test("a checkout that fails half way leaves no directory, registration or owner record, and the same call then succeeds", async () => {
		const restore = await loseBlob();
		await assert.rejects(createDetachedWorktree(paths, { key: "review-1", commit: baseSha }), (error: unknown) => error instanceof GitLayerError && error.code === "GitFailed");
		assertNothingLeft("review-1", "none");
		restore();
		assert.equal((await createDetachedWorktree(paths, { key: "review-1", commit: baseSha })).created, true);
	});
});
