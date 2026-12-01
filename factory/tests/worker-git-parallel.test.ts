// Tasks of one repository prepare their worktrees at the same time (several runs of one project). Every Git call that writes the
// repository's shared `.git/config` (the identity and the base of a branch) takes Git's own `config.lock`, which a second writer
// does not wait for: two concurrent createWorktree calls failed on it. The writes of one repository are serialized now.
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { OwnedFiles, type OwnedDir } from "../deploy/owned.ts";
import { GitLayerError, createWorktree, type GitLayerPaths } from "../worker/git/index.ts";
import { queueSeams, repositoriesInFlight, serializedPerRepository } from "../worker/git/repo-lock.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();

let scratch: OwnedDir;
let paths: GitLayerPaths;

beforeEach(async () => {
	scratch = await makeScratch("af-git-parallel-");
	const root = fs.realpathSync(scratch.path);
	const repo = path.join(root, "repo");
	fs.mkdirSync(repo);
	g(repo, "init", "-q", "-b", "main");
	g(repo, "config", "user.name", "t");
	g(repo, "config", "user.email", "t@example.invalid");
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	g(repo, "add", ".");
	g(repo, "commit", "-q", "-m", "base");
	paths = { repoRoot: repo, worktreesRoot: path.join(root, "wt"), sealRoot: path.join(root, "seal"), remotes: {} };
});

afterEach(async () => {
	await disposeScratch(scratch);
});

describe("parallel preparation on one repository", () => {
	test("12 worktrees created at the same time all succeed, each with its identity and base recorded", async () => {
		const n = 12;
		const made = await Promise.all(Array.from({ length: n }, (_, i) => createWorktree(paths, { key: `exec-${i}`, branch: `task/p${i}`, baseRef: "main" })));
		assert.equal(made.length, n);
		for (let i = 0; i < n; i += 1) {
			assert.equal(made[i]!.created, true);
			assert.ok(fs.existsSync(path.join(made[i]!.worktreePath, "a.txt")));
			assert.match(g(paths.repoRoot, "config", "--local", "--get", `branch.task/p${i}.factorybase`), /^[0-9a-f]{40,64}$/);
			assert.ok(g(paths.repoRoot, "config", "--local", "--get", `branch.task/p${i}.factoryworktree`).length > 0);
		}
		assert.equal(g(paths.repoRoot, "worktree", "list").split("\n").length, n + 1);
	});

	test("every config write of the preparations joins the one queue of the repository, however fast Git runs", async () => {
		// Whether two unqueued writes collide depends on how long Git runs, so the test above can pass without the queue (a mutation
		// that removed it passed once in five runs). This one watches the queue: a write that skips it, or queues under another key, fails it every time.
		const n = 12;
		const queued: string[] = [];
		queueSeams.onQueued = (key) => { queued.push(key); };
		try {
			await Promise.all(Array.from({ length: n }, (_, i) => createWorktree(paths, { key: `exec-${i}`, branch: `task/q${i}`, baseRef: "main" })));
		} finally {
			delete queueSeams.onQueued;
		}
		// Two writes per new worktree: the owner of its directory and the base of its branch.
		assert.deepEqual(queued, Array.from({ length: 2 * n }, () => fs.realpathSync(paths.repoRoot)));
		assert.equal(repositoriesInFlight(), 0);
	});

	test("a config write that Git refuses (a lock a crashed Git left) fails that call alone: no half-made directory, the queue is free for the next call", async () => {
		// The lock is made and taken away by its recorded identity (deploy/owned.ts), like every file this package removes.
		const lockPath = path.join(paths.repoRoot, ".git", "config.lock");
		const files = new OwnedFiles();
		await (await files.create(lockPath)).close();
		await assert.rejects(createWorktree(paths, { key: "exec-x", branch: "task/x", baseRef: "main" }), (error: unknown) => error instanceof GitLayerError && /config/.test(error.message));
		// The refusal left no half-made worktree: the directory it made is gone and Git has no record of it.
		assert.equal(fs.existsSync(path.join(paths.worktreesRoot, "exec-x")), false);
		await files.remove(lockPath);
		const again = await createWorktree(paths, { key: "exec-x", branch: "task/x", baseRef: "main" });
		assert.equal(again.created, true);
		assert.equal(repositoriesInFlight(), 0);
	});
});

describe("serializedPerRepository", () => {
	const gate = () => {
		let open!: () => void;
		const opened = new Promise<void>((resolve) => { open = resolve; });
		return { opened, open };
	};

	test("the writes of one repository run one after the other, in the order they came", async () => {
		const events: string[] = [];
		const first = gate();
		const one = serializedPerRepository("r", async () => { events.push("1 start"); await first.opened; events.push("1 end"); });
		const two = serializedPerRepository("r", async () => { events.push("2 start"); events.push("2 end"); });
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(events, ["1 start"]);
		first.open();
		await Promise.all([one, two]);
		assert.deepEqual(events, ["1 start", "1 end", "2 start", "2 end"]);
		assert.equal(repositoriesInFlight(), 0);
	});

	test("another repository does not wait", async () => {
		const held = gate();
		const slow = serializedPerRepository("a", () => held.opened);
		assert.equal(await serializedPerRepository("b", async () => "done"), "done");
		held.open();
		await slow;
	});

	test("a failed write passes its error to its caller alone and releases the queue", async () => {
		const failing = serializedPerRepository("r", async () => { throw new Error("boom"); });
		const after = serializedPerRepository("r", async () => "after");
		await assert.rejects(failing, /boom/);
		assert.equal(await after, "after");
		assert.equal(repositoriesInFlight(), 0);
	});
});
