// Tasks of one repository prepare their worktrees at the same time (several runs of one project). On Windows Git does not wait
// for a second writer of the repository's shared `.git/config` (`config.lock`: "could not lock config file"), and a Git call that
// reads the config while another renames the lock over it fails too ("unable to access '.git/config': Permission denied": seen as
// `rev-parse HEAD`, `symbolic-ref` and `worktree add` of one task failing while another task wrote). So the Git calls of one
// repository take a reader-writer lock in `runGit` (repo-lock.ts): a call that may write shared state runs alone, reads run together.
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { OwnedFiles, type OwnedDir } from "../deploy/owned.ts";
import { GitLayerError, createWorktree, gitAccess, runGit, type GitLayerPaths } from "../worker/git/index.ts";
import { type LockMode, lockState, queueSeams, repositoriesInFlight, serializedPerRepository, withRepository } from "../worker/git/repo-lock.ts";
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

	test("every write of shared state in the preparations takes the exclusive lock of the one repository, every other call the shared one, however fast Git runs", async () => {
		// Whether two unqueued calls collide depends on how long Git runs, so the test above can pass without the lock (a mutation
		// that removed it passed once in five runs). This one watches the lock: a write that is classified a read, that skips the
		// lock or takes it under another key fails it every time.
		const n = 12;
		const queued: { key: string; mode: LockMode; label: string }[] = [];
		queueSeams.onQueued = (key, mode, label) => { queued.push({ key, mode, label: (label ?? []).join(" ") }); };
		try {
			await Promise.all(Array.from({ length: n }, (_, i) => createWorktree(paths, { key: `exec-${i}`, branch: `task/q${i}`, baseRef: "main" })));
		} finally {
			delete queueSeams.onQueued;
		}
		const key = fs.realpathSync(paths.repoRoot);
		assert.deepEqual([...new Set(queued.map((q) => q.key))], [key]);
		const writers = queued.filter((q) => q.mode === "exclusive").map((q) => q.label.replace(/\S*task\/q\d+\S*|\S*exec-\d+\S*/g, "<x>").replace(/\s+/g, " "));
		// Three writers per new worktree: the owner of its directory, the worktree itself and the base of its branch. Nothing else writes.
		assert.equal(writers.length, 3 * n);
		assert.equal(writers.filter((w) => w.startsWith("worktree add")).length, n);
		assert.equal(writers.filter((w) => w.startsWith("config --local")).length, 2 * n);
		assert.ok(queued.filter((q) => q.mode === "shared").length > 0);
		assert.equal(repositoriesInFlight(), 0);
	});

	test("no call that writes shared state overlaps any other Git call of the repository: 12 preparations at once, the invariant checked at every grant", async () => {
		// Deterministic: the lock reports each grant and release, and the test checks the invariant there (an exclusive call finds nobody
		// holding, a shared call finds no exclusive holder). It does not depend on how long Git runs; without the lock the grants overlap at once.
		const n = 12;
		let readers = 0;
		let writers = 0;
		const violations: string[] = [];
		queueSeams.onGranted = (_key, mode, label) => {
			if (mode === "exclusive") {
				if (readers > 0 || writers > 0) violations.push(`exclusive ${(label ?? []).join(" ")} granted with ${readers} readers, ${writers} writers`);
				writers += 1;
			} else {
				if (writers > 0) violations.push(`shared ${(label ?? []).join(" ")} granted with ${writers} writers`);
				readers += 1;
			}
		};
		queueSeams.onReleased = (_key, mode) => { if (mode === "exclusive") writers -= 1; else readers -= 1; };
		try {
			await Promise.all(Array.from({ length: n }, (_, i) => createWorktree(paths, { key: `exec-${i}`, branch: `task/o${i}`, baseRef: "main" })));
		} finally {
			delete queueSeams.onGranted;
			delete queueSeams.onReleased;
		}
		assert.deepEqual(violations, []);
		assert.deepEqual([readers, writers], [0, 0]);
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

const gate = () => {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => { open = resolve; });
	return { opened, open };
};
/**
 * Lets the event loop turn until `condition` holds, a state that only in-process promises bring about (the lock's counters), never
 * the end of a Git child: a few turns in the right code, so a condition that never comes (a lock that is not taken) fails here
 * instead of hanging the run.
 */
const until = async (condition: () => boolean, what: string): Promise<void> => {
	for (let turns = 0; !condition(); turns += 1) {
		if (turns > 5000) throw new Error(`never reached: ${what}`);
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
};

describe("the reader-writer lock", () => {
	test("shared calls run together", async () => {
		const held = gate();
		let inside = 0;
		const run = () => withRepository("rw", "shared", async () => { inside += 1; await held.opened; });
		const all = Promise.all([run(), run(), run()]);
		await until(() => inside === 3, "three shared calls inside");
		assert.deepEqual(lockState("rw"), { readers: 3, writing: false, waiting: 0 });
		held.open();
		await all;
		assert.equal(repositoriesInFlight(), 0);
	});

	test("an exclusive call waits for the shared calls running, and a shared call that comes after it waits for it (no overtaking)", async () => {
		const events: string[] = [];
		const reader = gate();
		const writer = gate();
		const r1 = withRepository("rw", "shared", async () => { events.push("r1 start"); await reader.opened; events.push("r1 end"); });
		const w = withRepository("rw", "exclusive", async () => { events.push("w start"); await writer.opened; events.push("w end"); });
		const r2 = withRepository("rw", "shared", async () => { events.push("r2 start"); });
		await until(() => lockState("rw").waiting === 2, "writer and second reader waiting");
		assert.deepEqual(events, ["r1 start"]);
		reader.open();
		await until(() => events.includes("w start"), "the writer started");
		assert.deepEqual(lockState("rw"), { readers: 0, writing: true, waiting: 1 });
		assert.deepEqual(events, ["r1 start", "r1 end", "w start"]);
		writer.open();
		await Promise.all([r1, w, r2]);
		assert.deepEqual(events, ["r1 start", "r1 end", "w start", "w end", "r2 start"]);
		assert.equal(repositoriesInFlight(), 0);
	});

	test("runGit takes the lock itself: a Git write waits for a Git read in progress and a Git read waits for a Git write in progress", async () => {
		const key = fs.realpathSync(paths.repoRoot);
		const options = { cwd: paths.repoRoot, policy: paths };
		// A read is held after its config check; a write (`pack-refs`) comes and must not start.
		// (`afterCheck` runs inside the lock, after the config guard: the point where a call holds it.)
		const readHeld = gate();
		const readIn = gate();
		let writeReached = false;
		const read = runGit(["rev-parse", "HEAD"], options, { afterCheck: async () => { readIn.open(); await readHeld.opened; } });
		await readIn.opened;
		const write = runGit(["pack-refs", "--all"], options, { afterCheck: () => { writeReached = true; } });
		await until(() => lockState(key).waiting === 1, "the write queued behind the read");
		assert.equal(writeReached, false);
		readHeld.open();
		await Promise.all([read, write]);
		assert.equal(writeReached, true);
		// And the other way round: the write is held, a read comes and must not start.
		const writeHeld = gate();
		const writeIn = gate();
		let secondReadReached = false;
		const heldWrite = runGit(["pack-refs", "--all"], options, { afterCheck: async () => { writeIn.open(); await writeHeld.opened; } });
		await writeIn.opened;
		const secondRead = runGit(["rev-parse", "HEAD"], options, { afterCheck: () => { secondReadReached = true; } });
		await until(() => lockState(key).waiting === 1, "the read queued behind the write");
		assert.equal(secondReadReached, false);
		writeHeld.open();
		await Promise.all([heldWrite, secondRead]);
		assert.equal(secondReadReached, true);
		assert.equal(repositoriesInFlight(), 0);
	});
});

describe("which Git calls write shared state", () => {
	const exclusive = [
		["config", "--local", "branch.x.factorybase", "abc"],
		["config", "--local", "--unset", "branch.x.factorybase"],
		["config", "--local", "--add", "a.b", "c"],
		["worktree", "add", "--", "p", "b"],
		["worktree", "add", "--no-track", "-b", "b", "--", "p", "abc"],
		["worktree", "remove", "--", "p"],
		["worktree", "prune"],
		["worktree", "move", "a", "b"],
		["worktree", "lock", "a"],
		["branch", "b", "abc"],
		["update-ref", "refs/heads/b", "abc"],
		["symbolic-ref", "HEAD", "refs/heads/b"],
		["symbolic-ref", "--delete", "HEAD"],
		["commit", "-m", "x"],
		["checkout", "b"],
		["fetch"],
		["gc"],
		["pack-refs", "--all"],
		["tag", "t"],
		["remote", "add", "o", "u"],
		// A subcommand this table has never heard of is a writer until it is listed as a read.
		["frobnicate"],
		[],
	];
	const shared = [
		["rev-parse", "--show-toplevel"],
		["rev-parse", "--verify", "--quiet", "--end-of-options", "abc^{commit}"],
		["show-ref", "--verify", "--quiet", "refs/heads/b"],
		["merge-base", "--is-ancestor", "a", "b"],
		["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"],
		["ls-files", "-z", "--others", "--exclude-standard"],
		["cat-file", "-e", "abc^{commit}"],
		["log", "--reverse", "--format=%H%x09%s", "a..HEAD"],
		["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "a", "HEAD"],
		["worktree", "list", "--porcelain", "-z"],
		["config", "--local", "--get", "branch.x.factorybase"],
		["config", "--list", "--show-origin", "--no-includes", "-z"],
		["symbolic-ref", "--quiet", "--short", "HEAD"],
	];

	test("every call that may write the config, refs or worktree registry is exclusive, unknown ones included", () => {
		for (const args of exclusive) assert.equal(gitAccess(args), "exclusive", `git ${args.join(" ")}`);
	});

	test("the calls the worker reads with are shared", () => {
		for (const args of shared) assert.equal(gitAccess(args), "shared", `git ${args.join(" ")}`);
	});

	test("Git runs on the repository only inside runGit, which holds the lock: no other worker file starts Git or takes the lock itself", () => {
		const root = path.join(import.meta.dirname, "..", "worker");
		const files = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => path.join(root, f));
		const startsGit = /(?:spawn|spawnHidden|execFile|execFileSync|execFileHidden|execFileSyncHidden|execFileHiddenAsync)\(\s*["'`](?:git|git\.exe)["'`]/;
		const offenders = files.filter((f) => {
			if (path.basename(f) === "hardening.ts") return false;
			const text = fs.readFileSync(f, "utf8");
			return startsGit.test(text) || /from\s+["'][^"']*repo-lock/.test(text);
		}).map((f) => path.relative(root, f));
		assert.deepEqual(offenders, []);
	});
});
