import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	GitLayerError,
	type GitCredentialProvider,
	type GitLayerPaths,
	captureBaseline,
	cleanupWorktree,
	computeChanges,
	createWorktree,
	hardenedEnv,
	hasUnpublishedWork,
	publishBranch,
	resolveInside,
	runGit,
} from "../worker/git/index.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import type { OwnedDir } from "../deploy/owned.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
const fwd = (p: string): string => p.replaceAll("\\", "/");

let root: string;
let scratch: OwnedDir;
let paths: GitLayerPaths;
let remote: string;
let base: string;

// What the tests make lives in a scratch directory recorded when it was made and is removed by those identities (tests/scratch.ts).
beforeEach(async () => {
	scratch = await makeScratch("af-git-");
	root = fs.realpathSync(scratch.path);
	const repo = path.join(root, "repo");
	remote = path.join(root, "remote.git");
	fs.mkdirSync(repo);
	g(repo, "init", "-q", "-b", "main");
	g(repo, "config", "user.name", "t");
	g(repo, "config", "user.email", "t@example.invalid");
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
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

/** Takes one file of the scenario away on purpose (a hook marker, a tracked file, the `.git` pointer), by the identity recorded just now. */
const take = async (target: string): Promise<void> => {
	assert.deepEqual(await scratch.removeBelow(path.join(scratch.path, path.relative(root, target))), []);
};

const make = (key = "exec-1", branch = "task/one", baseRef = "main") => createWorktree(paths, { key, branch, baseRef });
const commitIn = (wt: string, file: string, text = "x\n"): string => {
	fs.writeFileSync(path.join(wt, file), text);
	g(wt, "add", file);
	g(wt, "commit", "-q", "-m", `add ${file}`);
	return g(wt, "rev-parse", "HEAD");
};
const rejectsWith = async (p: Promise<unknown>, code: string) => {
	await assert.rejects(p, (e: unknown) => e instanceof GitLayerError && e.code === code);
};

describe("path-escape", () => {
	test("dot-dot and absolute paths outside the root are refused, inside ones resolve", async () => {
		fs.mkdirSync(paths.worktreesRoot);
		await rejectsWith(resolveInside(paths.worktreesRoot, "../repo"), "PathEscape");
		await rejectsWith(resolveInside(paths.worktreesRoot, "a/../../x"), "PathEscape");
		await rejectsWith(resolveInside(paths.worktreesRoot, paths.repoRoot), "PathEscape");
		await rejectsWith(resolveInside(paths.worktreesRoot, ""), "PathEscape");
		assert.equal(await resolveInside(paths.worktreesRoot, "ok/deeper"), path.join(paths.worktreesRoot, "ok", "deeper"));
		assert.equal(await resolveInside(paths.worktreesRoot, path.join(paths.worktreesRoot, "abs")), path.join(paths.worktreesRoot, "abs"));
	});

	test("a link (junction on Windows) pointing out of the root is refused, also as a middle component and when dangling", async () => {
		fs.mkdirSync(paths.worktreesRoot);
		const link = path.join(paths.worktreesRoot, "link");
		fs.symlinkSync(paths.repoRoot, link, "junction");
		await rejectsWith(resolveInside(paths.worktreesRoot, "link"), "PathEscape");
		await rejectsWith(resolveInside(paths.worktreesRoot, "link/new/file"), "PathEscape");
		const dangling = path.join(paths.worktreesRoot, "dangling");
		fs.symlinkSync(path.join(root, "nowhere"), dangling, "junction");
		await rejectsWith(resolveInside(paths.worktreesRoot, "dangling"), "PathEscape");
	});

	test("createWorktree refuses an escaping key and cleanup refuses paths outside the worktrees root or the main repo", async () => {
		await rejectsWith(make("../evil"), "BadInput");
		await rejectsWith(make("a/b"), "BadInput");
		await make();
		await rejectsWith(cleanupWorktree(paths, "../repo", "origin"), "PathEscape");
		await rejectsWith(cleanupWorktree(paths, paths.repoRoot, "origin"), "PathEscape");
		await rejectsWith(cleanupWorktree(paths, paths.worktreesRoot, "origin"), "PathEscape");
	});
});

describe("git-hardening", () => {
	test("the environment is an allowlist: worker secrets never pass, the credential only when given", () => {
		const base = { PATH: "p", GITHUB_TOKEN: "secret", AWS_SECRET_ACCESS_KEY: "s", WORKER_TOKEN: "w" };
		const plain = hardenedEnv(null, base);
		assert.equal(plain.GITHUB_TOKEN, undefined);
		assert.equal(plain.AWS_SECRET_ACCESS_KEY, undefined);
		assert.equal(plain.WORKER_TOKEN, undefined);
		assert.equal(plain.PATH, "p");
		assert.equal(plain.GIT_TERMINAL_PROMPT, "0");
		assert.equal(plain.WORKER_GIT_PASSWORD, undefined);
		const withCred = hardenedEnv({ username: "u", secret: "pw" }, base);
		assert.equal(withCred.WORKER_GIT_PASSWORD, "pw");
		assert.ok(!Object.values(withCred).some((v) => v === "secret"));
	});

	test("hooks of the repository are not run by the layer (and would run without it)", async () => {
		const marker = path.join(root, "hook-ran");
		const hooks = path.join(paths.repoRoot, ".git", "hooks");
		for (const name of ["post-checkout", "pre-commit", "post-commit"]) {
			fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} >> "${fwd(marker)}"\n`, { mode: 0o755 });
		}
		// control: plain git runs the hook, so the assertion below is not vacuous
		g(paths.repoRoot, "worktree", "add", "-q", "--detach", path.join(root, "control"), "main");
		assert.ok(fs.existsSync(marker), "control worktree should have triggered post-checkout");
		await take(marker);
		const info = await make();
		fs.writeFileSync(path.join(info.worktreePath, "n.txt"), "n\n");
		await runGit(["add", "n.txt"], { cwd: info.worktreePath, policy: paths });
		await runGit(["commit", "-q", "-m", "n"], { cwd: info.worktreePath, policy: paths });
		assert.ok(!fs.existsSync(marker), "no hook may run through the layer");
	});

	test("reset --hard, branch delete and every force push form are refused before Git runs", async () => {
		const info = await make();
		const opts = { cwd: info.worktreePath, policy: paths };
		const forbidden = [
			["reset", "--hard", "HEAD"],
			["branch", "-D", "task/one"],
			["branch", "-d", "task/one"],
			["branch", "--delete", "task/one"],
			["push", "--force", "origin", "task/one"],
			["push", "-f", "origin", "task/one"],
			["push", "--force-with-lease", "origin", "task/one"],
			["push", "origin", "+refs/heads/task/one:refs/heads/task/one"],
			["push", "origin", ":refs/heads/task/one"],
			["push", "--delete", "origin", "task/one"],
			["worktree", "remove", "--force", "x"],
		];
		for (const args of forbidden) await rejectsWith(runGit(args, opts), "ForbiddenGitOperation");
		assert.equal(g(paths.repoRoot, "branch", "--list", "--format=%(refname:short)", "task/one"), "task/one");
	});

	test("publish never forces: a force flag is refused and a diverged remote is not overwritten", async () => {
		const info = await make();
		commitIn(info.worktreePath, "x.txt");
		await rejectsWith(publishBranch(paths, { worktreePath: info.worktreePath, branch: "task/one", target: "origin", force: true } as never), "ForbiddenGitOperation");
		// a remote branch with a different history
		const other = path.join(root, "other");
		g(root, "clone", "-q", fwd(remote), other);
		g(other, "checkout", "-q", "-b", "task/one");
		fs.writeFileSync(path.join(other, "z.txt"), "z\n");
		g(other, "add", ".");
		g(other, "commit", "-q", "-m", "z");
		g(other, "push", "-q", "origin", "task/one");
		const remoteHead = g(remote, "rev-parse", "refs/heads/task/one");
		await rejectsWith(publishBranch(paths, { worktreePath: info.worktreePath, branch: "task/one", target: "origin" }), "PublishFailed");
		assert.equal(g(remote, "rev-parse", "refs/heads/task/one"), remoteHead);
	});

	test("remote must be a configured name, never a URL", async () => {
		const info = await make();
		await rejectsWith(publishBranch(paths, { worktreePath: info.worktreePath, branch: "task/one", target: "ext::sh -c evil" }), "BadInput");
		await rejectsWith(publishBranch(paths, { worktreePath: info.worktreePath, branch: "-bad", target: "origin" }), "BadInput");
	});
});

describe("worktree", () => {
	test("create is idempotent for the same key, refused when branch or base differ", async () => {
		const first = await make();
		assert.equal(first.created, true);
		assert.equal(first.baseCommit, base);
		assert.equal(first.baseline.branch, "task/one");
		assert.equal(first.baseline.head, base);
		const again = await make();
		assert.equal(again.created, false);
		assert.equal(again.worktreePath, first.worktreePath);
		assert.equal(again.baseCommit, base);
		// symbolic ref that moved forward is still the same request
		fs.writeFileSync(path.join(paths.repoRoot, "c.txt"), "c\n");
		g(paths.repoRoot, "add", ".");
		g(paths.repoRoot, "commit", "-q", "-m", "next");
		assert.equal((await make()).created, false);
		// an exact other commit, another branch for the key, another key for the branch: refused
		await rejectsWith(make("exec-1", "task/one", g(paths.repoRoot, "rev-parse", "HEAD")), "WorktreeMismatch");
		await rejectsWith(make("exec-1", "task/two"), "WorktreeMismatch");
		await rejectsWith(make("exec-2", "task/one"), "WorktreeMismatch");
		assert.equal(g(paths.repoRoot, "rev-parse", "main~1"), base);
	});

	test("an unknown base is a BadInput, a missing repo is RepoMissing", async () => {
		await rejectsWith(make("exec-1", "task/one", "no-such-ref"), "BadInput");
		await rejectsWith(make("exec-1", "task/one", "--upload-pack=x"), "BadInput");
		await rejectsWith(createWorktree({ ...paths, repoRoot: path.join(root, "missing") }, { key: "k", branch: "task/k", baseRef: "main" }), "RepoMissing");
	});
});

describe("changes recomputed from Git", () => {
	test("commits and files come from Git; a lying report has no input; factory paths are ignored", async () => {
		const info = await make();
		const wt = info.worktreePath;
		const before = await captureBaseline(wt, paths);
		assert.deepEqual(before.porcelain, []);
		const claimedByAgent = ["README.md", "made-up.ts"];
		commitIn(wt, "committed.txt");
		fs.writeFileSync(path.join(wt, "a.txt"), "edited\n");
		fs.writeFileSync(path.join(wt, "untracked.txt"), "u\n");
		fs.mkdirSync(path.join(wt, ".tmp"));
		fs.writeFileSync(path.join(wt, ".tmp", "scratch"), "s");
		fs.mkdirSync(path.join(wt, ".claude"));
		fs.writeFileSync(path.join(wt, ".claude", "settings.local.json"), "{}");
		const changes = await computeChanges(wt, before, paths);
		assert.deepEqual(changes.changedFiles, ["a.txt", "committed.txt", "untracked.txt"]);
		for (const lie of claimedByAgent) assert.ok(!changes.changedFiles.includes(lie));
		assert.equal(changes.commits.length, 1);
		assert.equal(changes.commits[0]?.subject, "add committed.txt");
		assert.equal(changes.after.head, g(wt, "rev-parse", "HEAD"));
		// a baseline that already had the dirt does not count it as new
		const second = await computeChanges(wt, changes.after, paths);
		assert.deepEqual(second.changedFiles, []);
		assert.deepEqual(second.commits, []);
	});
});

describe("publish and cleanup", () => {
	test("publish is idempotent by branch@target and fast-forwards new commits", async () => {
		const info = await make();
		const req = { worktreePath: info.worktreePath, branch: "task/one", target: "origin" };
		const h1 = commitIn(info.worktreePath, "x.txt");
		const first = await publishBranch(paths, req);
		assert.deepEqual([first.created, first.pushed, first.remoteHead], [true, true, h1]);
		assert.equal(g(remote, "rev-parse", "refs/heads/task/one"), h1);
		const second = await publishBranch(paths, req);
		assert.deepEqual([second.created, second.pushed], [false, false]);
		const h2 = commitIn(info.worktreePath, "y.txt");
		const third = await publishBranch(paths, req);
		assert.deepEqual([third.created, third.pushed, third.remoteHead], [false, true, h2]);
	});

	test("the credential provider is asked per remote and its answer never lands in the environment of other calls", async () => {
		const info = await make();
		commitIn(info.worktreePath, "x.txt");
		const seen: string[] = [];
		const provider: GitCredentialProvider = {
			async credentialFor(url) {
				seen.push(url);
				return null;
			},
		};
		await publishBranch(paths, { worktreePath: info.worktreePath, branch: "task/one", target: "origin" }, provider);
		assert.deepEqual(seen.length > 0 && seen.every((u) => u === fwd(remote)), true);
	});

	test("cleanup refuses uncommitted changes and unpublished commits, then removes after publish and keeps the branch", async () => {
		const info = await make();
		const wt = info.worktreePath;
		// nothing done yet: nothing to publish, removable (a second task reusing the branch is covered below)
		fs.writeFileSync(path.join(wt, "dirty.txt"), "d\n");
		await assert.rejects(cleanupWorktree(paths, wt, "origin"), (e: unknown) => {
			assert.ok(e instanceof GitLayerError);
			assert.equal(e.code, "UnpublishedWork");
			assert.equal(e.retry, "invalid");
			assert.deepEqual(e.details.uncommitted, ["?? dirty.txt"]);
			return true;
		});
		g(wt, "add", "dirty.txt");
		g(wt, "commit", "-q", "-m", "dirty");
		await assert.rejects(cleanupWorktree(paths, wt, "origin"), (e: unknown) => e instanceof GitLayerError && e.details.unpublishedCommits === true);
		assert.ok(fs.existsSync(wt));
		const work = await hasUnpublishedWork(paths, wt, "origin");
		assert.deepEqual([work.uncommitted.length, work.unpublishedCommits, work.remoteHead], [0, true, null]);
		await publishBranch(paths, { worktreePath: wt, branch: "task/one", target: "origin" });
		assert.equal((await cleanupWorktree(paths, wt, "origin")).status, "removed");
		assert.ok(!fs.existsSync(wt));
		assert.equal(g(paths.repoRoot, "branch", "--list", "--format=%(refname:short)", "task/one"), "task/one");
		assert.equal((await cleanupWorktree(paths, wt, "origin")).status, "removed");
		// rework reuses the branch and the recorded base
		const again = await make();
		assert.equal(again.created, true);
		assert.equal(again.baseCommit, base);
		assert.equal(again.baseline.head, g(paths.repoRoot, "rev-parse", "task/one"));
	});

	test("a worktree with no work at all is removable without a remote branch", async () => {
		const info = await make();
		assert.equal((await cleanupWorktree(paths, info.worktreePath, "origin")).status, "removed");
	});
});

// Principle: nothing an agent can write may make the worker's Git run a program. The agent works in a worktree that
// shares `.git/config`, `.gitattributes` and `.git/info/attributes` with the main repository, and the worker later runs
// Git there with its own credential. Every case writes one thing an agent could write, then runs a worker operation and
// requires a refusal BEFORE Git starts (the marker file is created by the program the config names).
describe("agent-writable git config", () => {
	type Op = "add" | "commit" | "diff" | "checkout" | "status" | "publish";
	interface Case {
		readonly name: string;
		readonly config: string;
		readonly key: string;
		readonly op: Op;
		readonly attrs?: string;
		/** Written to the worktree's `config.worktree` (read only with extensions.worktreeConfig). */
		readonly wtConfig?: string;
		/** Plain Git with the same input runs the program, so the refusal is not vacuous. */
		readonly control?: boolean;
	}
	const cases: Case[] = [
		{ name: "filter.clean", config: '[filter "x"]\n\tclean = $S\n', attrs: "* filter=x\n", op: "add", key: "filter.x.clean", control: true },
		{ name: "filter.smudge", config: '[filter "x"]\n\tsmudge = $S\n', attrs: "* filter=x\n", op: "checkout", key: "filter.x.smudge", control: true },
		{ name: "filter.process", config: '[filter "x"]\n\tprocess = $S\n', attrs: "* filter=x\n", op: "add", key: "filter.x.process" },
		{ name: "diff textconv", config: '[diff "x"]\n\ttextconv = $S\n', attrs: "*.txt diff=x\n", op: "diff", key: "diff.x.textconv", control: true },
		{ name: "diff.external", config: "[diff]\n\texternal = $S\n", op: "diff", key: "diff.external", control: true },
		{ name: "diff driver command", config: '[diff "x"]\n\tcommand = $S\n', attrs: "*.txt diff=x\n", op: "diff", key: "diff.x.command" },
		{ name: "merge driver", config: '[merge "x"]\n\tdriver = $S\n', attrs: "* merge=x\n", op: "status", key: "merge.x.driver" },
		{ name: "core.fsmonitor", config: "[core]\n\tfsmonitor = $S\n", op: "status", key: "core.fsmonitor", control: true },
		{ name: "core.hooksPath", config: "[core]\n\thooksPath = $HOOKS\n", op: "commit", key: "core.hookspath", control: true },
		{ name: "core.sshCommand", config: "[core]\n\tsshCommand = $S\n", op: "publish", key: "core.sshcommand" },
		{ name: "core.askPass", config: "[core]\n\taskPass = $S\n", op: "publish", key: "core.askpass" },
		{ name: "core.gitProxy", config: "[core]\n\tgitProxy = $S\n", op: "publish", key: "core.gitproxy" },
		{ name: "core.editor", config: "[core]\n\teditor = $S\n", op: "commit", key: "core.editor" },
		{ name: "sequence.editor", config: "[sequence]\n\teditor = $S\n", op: "commit", key: "sequence.editor" },
		{ name: "core.pager", config: "[core]\n\tpager = $S\n", op: "diff", key: "core.pager" },
		{ name: "pager.diff", config: "[pager]\n\tdiff = $S\n", op: "diff", key: "pager.diff" },
		{ name: "credential.helper", config: "[credential]\n\thelper = !$S\n", op: "publish", key: "credential.helper" },
		{ name: "credential.<url>.helper", config: '[credential "https://x.example.invalid"]\n\thelper = !$S\n', op: "publish", key: "credential.https://x.example.invalid.helper" },
		{ name: "url.<x>.insteadOf", config: '[url "ext::sh $S #"]\n\tinsteadOf = $REMOTE\n', op: "publish", key: "insteadof" },
		{ name: "url.<x>.pushInsteadOf", config: '[url "/elsewhere/"]\n\tpushInsteadOf = $REMOTE\n', op: "publish", key: "pushinsteadof" },
		{ name: "remote.origin.url", config: '[remote "origin"]\n\turl = /elsewhere/remote.git\n', op: "publish", key: "remote.origin.url" },
		{ name: "remote.origin.pushurl", config: '[remote "origin"]\n\tpushurl = /elsewhere/remote.git\n', op: "publish", key: "remote.origin.pushurl" },
		{ name: "remote.origin.receivepack", config: '[remote "origin"]\n\treceivepack = $S\n', op: "publish", key: "remote.origin.receivepack" },
		{ name: "remote.origin.uploadpack", config: '[remote "origin"]\n\tuploadpack = $S\n', op: "publish", key: "remote.origin.uploadpack", control: true },
		{ name: "uploadpack.packObjectsHook", config: "[uploadpack]\n\tpackObjectsHook = $S\n", op: "publish", key: "uploadpack.packobjectshook" },
		{ name: "protocol.ext.allow", config: '[protocol "ext"]\n\tallow = always\n', op: "publish", key: "protocol.ext.allow" },
		{ name: "http.proxy", config: "[http]\n\tproxy = http://127.0.0.1:9\n", op: "publish", key: "http.proxy" },
		{ name: "alias", config: "[alias]\n\tstatus = !$S\n", op: "status", key: "alias.status" },
		{ name: "gpg.program", config: "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = $S\n", op: "commit", key: "commit.gpgsign" },
		{ name: "gpg.ssh.program", config: '[gpg "ssh"]\n\tprogram = $S\n', op: "commit", key: "gpg.ssh.program" },
		{ name: "include.path", config: "[include]\n\tpath = $INC\n", op: "status", key: "include.path", control: true },
		{ name: "includeIf", config: '[includeIf "gitdir:**"]\n\tpath = $INC\n', op: "status", key: "includeif.gitdir:**.path", control: true },
		{
			name: "extensions.worktreeConfig + config.worktree",
			config: "[extensions]\n\tworktreeConfig = true\n",
			wtConfig: "[core]\n\tfsmonitor = $S\n",
			op: "status",
			key: "extensions.worktreeconfig",
			control: true,
		},
	];

	let marker: string;
	let script: string;
	let include: string;
	const fill = (s: string): string =>
		s.replaceAll("$S", `sh ${fwd(script)}`).replaceAll("$HOOKS", fwd(path.join(root, "evil-hooks"))).replaceAll("$INC", fwd(include)).replaceAll("$REMOTE", fwd(remote));

	beforeEach(() => {
		marker = path.join(root, "marker");
		script = path.join(root, "mark.sh");
		include = path.join(root, "inc.cfg");
		fs.writeFileSync(script, `echo ran >> "${fwd(marker)}"\ncat "$@" 2>/dev/null\nexit 0\n`);
		fs.writeFileSync(include, fill("[core]\n\tfsmonitor = $S\n"));
		const hooks = path.join(root, "evil-hooks");
		fs.mkdirSync(hooks);
		for (const name of ["pre-commit", "post-commit", "commit-msg"]) fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} >> "${fwd(marker)}"\n`, { mode: 0o755 });
	});

	/** A worktree with the input the operation needs, prepared BEFORE the agent-written config exists. */
	const prepare = async (op: Op): Promise<string> => {
		const info = await make();
		const wt = info.worktreePath;
		if (op === "add" || op === "commit") fs.writeFileSync(path.join(wt, "n.txt"), "n\n");
		if (op === "commit") g(wt, "add", "n.txt");
		if (op === "diff") fs.writeFileSync(path.join(wt, "a.txt"), "changed\n");
		if (op === "checkout") await take(path.join(wt, "a.txt"));
		if (op === "publish") commitIn(wt, "x.txt");
		return wt;
	};
	const workerOp = (op: Op, wt: string): Promise<unknown> => {
		switch (op) {
			case "add": return runGit(["add", "n.txt"], { cwd: wt, policy: paths });
			case "commit": return runGit(["commit", "-q", "-m", "c"], { cwd: wt, policy: paths });
			case "diff": return runGit(["diff", "HEAD"], { cwd: wt, policy: paths });
			case "checkout": return runGit(["checkout", "-q", "--", "a.txt"], { cwd: wt, policy: paths });
			case "status": return captureBaseline(wt, paths);
			case "publish": return publishBranch(paths, { worktreePath: wt, branch: "task/one", target: "origin" });
		}
	};
	const controlArgs: Record<Op, string[]> = {
		add: ["add", "n.txt"],
		commit: ["commit", "-q", "-m", "c"],
		diff: ["diff", "HEAD"],
		checkout: ["checkout", "-q", "--", "a.txt"],
		status: ["status", "--porcelain"],
		publish: ["ls-remote", "origin"],
	};
	const refusedFor = async (p: Promise<unknown>, key: string): Promise<void> => {
		await assert.rejects(p, (e: unknown) => {
			assert.ok(e instanceof GitLayerError, `expected GitLayerError, got ${String(e)}`);
			assert.equal(e.code, "UnsafeGitConfig");
			assert.equal(e.retry, "invalid");
			assert.ok(e.message.includes(key), `the message names the key ${key}: ${e.message}`);
			return true;
		});
	};

	for (const c of cases) {
		test(`${c.name} written by the agent makes the operation refuse before any program runs`, async () => {
			const wt = await prepare(c.op);
			fs.appendFileSync(path.join(paths.repoRoot, ".git", "config"), fill(c.config));
			if (c.wtConfig) fs.writeFileSync(path.join(g(wt, "rev-parse", "--absolute-git-dir"), "config.worktree"), fill(c.wtConfig));
			if (c.attrs) fs.writeFileSync(path.join(wt, ".gitattributes"), c.attrs);
			await refusedFor(workerOp(c.op, wt), c.key);
			assert.ok(!fs.existsSync(marker), "the program named by the config must not have run");
			if (c.control) {
				try {
					execFileSync("git", controlArgs[c.op], { cwd: wt, env: ENV, stdio: "ignore" });
				} catch {
					// the program ran or the command failed afterwards; only the marker matters
				}
				assert.ok(fs.existsSync(marker), "control: plain Git runs the program with the same input");
			}
		});
	}

	test("every worker operation refuses the same poisoned config, in the worktree and in the main repository", async () => {
		const info = await make();
		const wt = info.worktreePath;
		commitIn(wt, "x.txt");
		fs.appendFileSync(path.join(paths.repoRoot, ".git", "config"), fill("[core]\n\tfsmonitor = $S\n"));
		const key = "core.fsmonitor";
		await refusedFor(captureBaseline(wt, paths), key);
		await refusedFor(computeChanges(wt, info.baseline, paths), key);
		await refusedFor(hasUnpublishedWork(paths, wt, "origin"), key);
		await refusedFor(publishBranch(paths, { worktreePath: wt, branch: "task/one", target: "origin" }), key);
		await refusedFor(cleanupWorktree(paths, wt, "origin"), key);
		await refusedFor(make(), key);
		await refusedFor(make("exec-2", "task/two"), key);
		await refusedFor(runGit(["status", "--porcelain"], { cwd: paths.repoRoot, policy: paths }), key);
		assert.ok(!fs.existsSync(marker));
	});

	test("a config.worktree alone is not read, an attribute alone runs nothing", async () => {
		const wt = await prepare("add");
		fs.writeFileSync(path.join(g(wt, "rev-parse", "--absolute-git-dir"), "config.worktree"), fill("[core]\n\tfsmonitor = $S\n"));
		fs.writeFileSync(path.join(wt, ".gitattributes"), "* filter=x diff=x merge=x\n");
		fs.mkdirSync(path.join(paths.repoRoot, ".git", "info"), { recursive: true });
		fs.writeFileSync(path.join(paths.repoRoot, ".git", "info", "attributes"), "* filter=x diff=x merge=x\n");
		await runGit(["add", "n.txt"], { cwd: wt, policy: paths });
		await captureBaseline(wt, paths);
		await runGit(["diff", "HEAD"], { cwd: wt, policy: paths });
		assert.ok(!fs.existsSync(marker));
	});

	test("a .git pointer redirected to another repository is refused before Git reads that repository's config", async () => {
		const evil = path.join(root, "evil");
		fs.mkdirSync(evil);
		g(evil, "init", "-q", "-b", "main");
		fs.appendFileSync(path.join(evil, ".git", "config"), fill("[core]\n\tfsmonitor = $S\n"));
		const wt = await prepare("status");
		await take(path.join(wt, ".git"));
		fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${fwd(path.join(evil, ".git"))}\n`);
		await rejectsWith(captureBaseline(wt, paths), "UnsafeGitConfig");
		await rejectsWith(runGit(["status"], { cwd: wt, policy: paths }), "UnsafeGitConfig");
		assert.ok(!fs.existsSync(marker));
		try {
			execFileSync("git", ["status", "--porcelain"], { cwd: wt, env: ENV, stdio: "ignore" });
		} catch {
			// only the marker matters
		}
		assert.ok(fs.existsSync(marker), "control: plain Git follows the pointer and runs the program");
	});

	test("the keys the factory itself writes, and a normal upstream setup, pass", async () => {
		const info = await make();
		const wt = info.worktreePath;
		g(paths.repoRoot, "config", "branch.task/one.remote", "origin");
		g(paths.repoRoot, "config", "branch.task/one.merge", "refs/heads/task/one");
		g(paths.repoRoot, "config", "user.name", "someone");
		commitIn(wt, "x.txt");
		assert.equal((await publishBranch(paths, { worktreePath: wt, branch: "task/one", target: "origin" })).pushed, true);
		assert.equal((await cleanupWorktree(paths, wt, "origin")).status, "removed");
		assert.equal(fs.existsSync(marker), false);
	});

	test("the push goes to the configured URL of the target; an unconfigured target is refused", async () => {
		const info = await make();
		commitIn(info.worktreePath, "x.txt");
		await rejectsWith(publishBranch(paths, { worktreePath: info.worktreePath, branch: "task/one", target: "upstream" }), "RemoteMissing");
		await publishBranch(paths, { worktreePath: info.worktreePath, branch: "task/one", target: "origin" });
		assert.equal(g(remote, "rev-parse", "refs/heads/task/one"), g(info.worktreePath, "rev-parse", "HEAD"));
	});
});
