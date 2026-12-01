// Principle (security.md T18): a Git call of the worker must not run under configuration an agent could have changed after the
// check. The agent in task A's worktree shares the repository's config, hooks folder and attributes with every other worktree,
// so it can rewrite them between the config guard of a call for task B and the Git process that reads them. Every case here
// plants one thing an agent could write AFTER the guard passed (the `afterCheck` seam of `runGit`), runs a worker call, and
// requires that the program the config names did not run. A control with plain Git and the same planted input shows the program
// would have run, so none of the cases is vacuous.
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { INERT_GIT_CONFIG, inertGitArgs } from "../lib/git-inert.ts";
import { GitLayerError, createWorktree, publishBranch, runGit, runRemoteGit, type GitLayerPaths, type GitSeams } from "../worker/git/index.ts";
import { REMOTES_ARGS } from "../adapters/codex/repository.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
const fwd = (p: string): string => p.replaceAll("\\", "/");

let root: string;
let scratch: OwnedDir;
let paths: GitLayerPaths;
let remote: string;
let evil: string;
let marker: string;
let script: string;
let gpgScript: string;
let include: string;

/** What the planted config says: `$S` is the program that leaves the marker, `$HOOKS` a folder of hooks that do. */
const fill = (s: string): string => s.replaceAll("$GPG", fwd(gpgScript)).replaceAll("$S", `sh ${fwd(script)}`).replaceAll("$HOOKS", fwd(path.join(root, "evil-hooks"))).replaceAll("$INC", fwd(include)).replaceAll("$EVIL", fwd(evil)).replaceAll("$REMOTE", fwd(remote));
const plant = (config: string): void => fs.appendFileSync(path.join(paths.repoRoot, ".git", "config"), fill(config));
/** What an agent that is still alive does: rewrites the shared config once the guard has looked at it. */
const rewriting = (config: string, extra: () => void = () => undefined): GitSeams => ({
	afterCheck: () => {
		plant(config);
		extra();
	},
});

beforeEach(async () => {
	scratch = await makeScratch("af-git-race-");
	root = fs.realpathSync(scratch.path);
	const repo = path.join(root, "repo");
	remote = path.join(root, "remote.git");
	evil = path.join(root, "evil.git");
	fs.mkdirSync(repo);
	g(repo, "init", "-q", "-b", "main");
	g(repo, "config", "user.name", "t");
	g(repo, "config", "user.email", "t@example.invalid");
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	g(repo, "add", ".");
	g(repo, "commit", "-q", "-m", "base");
	g(root, "init", "-q", "--bare", remote);
	g(root, "init", "-q", "--bare", evil);
	g(repo, "remote", "add", "origin", fwd(remote));
	paths = { repoRoot: repo, worktreesRoot: path.join(root, "wt"), sealRoot: path.join(root, "seal"), remotes: { origin: fwd(remote) } };
	marker = path.join(root, "marker");
	script = path.join(root, "mark.sh");
	include = path.join(root, "inc.cfg");
	gpgScript = path.join(root, "gpg-mark");
	fs.writeFileSync(script, `echo ran >> "${fwd(marker)}"\ncat "$@" 2>/dev/null\nexit 0\n`);
	fs.writeFileSync(gpgScript, `#!/bin/sh\necho gpg >> "${fwd(marker)}"\nexit 1\n`, { mode: 0o755 });
	fs.writeFileSync(include, fill("[core]\n\tfsmonitor = $S\n"));
	const hooks = path.join(root, "evil-hooks");
	fs.mkdirSync(hooks);
	for (const name of ["pre-commit", "post-commit", "commit-msg", "post-checkout"]) fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} >> "${fwd(marker)}"\n`, { mode: 0o755 });
});

afterEach(async () => {
	await disposeScratch(scratch);
});

const worktree = async (): Promise<string> => (await createWorktree(paths, { key: "exec-1", branch: "task/one", baseRef: "main" })).worktreePath;
const commitIn = (wt: string, file: string): string => {
	fs.writeFileSync(path.join(wt, file), "x\n");
	g(wt, "add", file);
	g(wt, "commit", "-q", "-m", `add ${file}`);
	return g(wt, "rev-parse", "HEAD");
};

describe("local calls: the planted config of an agent that is alive is inert", () => {
	interface Case {
		readonly name: string;
		readonly config: string;
		/** Written next to the planted config (an attribute file, a worktree config). */
		readonly extra?: (wt: string) => void;
		readonly prepare?: (wt: string) => void;
		readonly args: string[];
		/** Plain Git runs the program with the same input (false: Git itself never would, for example an alias over a built-in). */
		readonly control: boolean;
		/**
		 * Run before the control, after the inert call. Needed where the inert call leaves state that lets plain Git skip the
		 * program: `git add` of a file whose stat data matches its index entry does not run the clean filter at all, and
		 * whether it matches or the entry counts as racily clean depends on how long the machine took between writing the
		 * file and the index (a loaded machine skips the filter, an idle one does not). A file of another size is modified
		 * whatever the timing.
		 */
		readonly controlPrepare?: (wt: string) => void;
	}
	const cases: Case[] = [
		{ name: "core.hooksPath (commit hooks)", config: "[core]\n\thooksPath = $HOOKS\n", prepare: (wt) => g(wt, "add", "n.txt"), args: ["commit", "-q", "-m", "c"], control: true },
		{ name: "core.fsmonitor", config: "[core]\n\tfsmonitor = $S\n", args: ["status", "--porcelain"], control: true },
		{ name: "include.path to a file that sets core.fsmonitor", config: "[include]\n\tpath = $INC\n", args: ["status", "--porcelain"], control: true },
		{
			name: "extensions.worktreeConfig and a config.worktree that sets core.fsmonitor",
			config: "[extensions]\n\tworktreeConfig = true\n",
			extra: (wt) => fs.writeFileSync(path.join(g(wt, "rev-parse", "--absolute-git-dir"), "config.worktree"), fill("[core]\n\tfsmonitor = $S\n")),
			args: ["status", "--porcelain"],
			control: true,
		},
		{ name: "filter.clean selected by the worktree's .gitattributes", config: '[filter "x"]\n\tclean = $S\n', extra: (wt) => fs.writeFileSync(path.join(wt, ".gitattributes"), "* filter=x\n"), args: ["add", "n.txt"], control: true, controlPrepare: (wt) => fs.writeFileSync(path.join(wt, "n.txt"), "n, changed in size\n") },
		{ name: "filter.process selected by the worktree's .gitattributes", config: '[filter "x"]\n\tprocess = $S\n', extra: (wt) => fs.writeFileSync(path.join(wt, ".gitattributes"), "* filter=x\n"), args: ["add", "n.txt"], control: false },
		{ name: "diff textconv selected by the worktree's .gitattributes", config: '[diff "x"]\n\ttextconv = $S\n', extra: (wt) => fs.writeFileSync(path.join(wt, ".gitattributes"), "*.txt diff=x\n"), prepare: (wt) => fs.writeFileSync(path.join(wt, "a.txt"), "changed\n"), args: ["diff", "HEAD"], control: true },
		{ name: "commit.gpgsign with a gpg.program that is a program of the agent", config: "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = $GPG\n", prepare: (wt) => g(wt, "add", "n.txt"), args: ["commit", "-q", "-m", "c"], control: false /* Git for Windows does not start a script as gpg.program, so no control exists here */ },
		{ name: "core.editor and sequence.editor", config: "[core]\n\teditor = $S\n[sequence]\n\teditor = $S\n", prepare: (wt) => g(wt, "add", "n.txt"), args: ["commit", "-q"], control: false },
		{ name: "alias over the subcommand the worker runs", config: "[alias]\n\tstatus = !$S\n\tcommit = !$S\n\tdiff = !$S\n", args: ["status", "--porcelain"], control: false },
	];

	for (const c of cases) {
		test(`${c.name}, written after the guard looked, does not run`, async () => {
			const wt = await worktree();
			fs.writeFileSync(path.join(wt, "n.txt"), "n\n");
			c.prepare?.(wt);
			let rejected: unknown;
			try {
				await runGit(c.args, { cwd: wt, policy: paths, okCodes: [1, 128] }, rewriting(c.config, () => c.extra?.(wt)));
			} catch (error) {
				rejected = error;
			}
			assert.ok(!(rejected instanceof GitLayerError && rejected.code === "UnsafeGitConfig"), "the guard had nothing to refuse: the config was written after it looked");
			assert.ok(!fs.existsSync(marker), "the program named by the planted config ran");
			if (c.control) {
				c.controlPrepare?.(wt);
				try {
					execFileSync("git", c.args, { cwd: wt, env: ENV, stdio: "ignore" });
				} catch {
					// the program ran or the command failed afterwards; only the marker matters
				}
				assert.ok(fs.existsSync(marker), "control: plain Git runs the program with the same input");
			}
		});
	}

	test("a repository-level call (PrepareWorkspace's worktree add) is inert against hooks planted by another task's agent", async () => {
		await runGit(["worktree", "add", "--no-track", "-b", "task/two", "--", path.join(paths.worktreesRoot, "two"), "main"], { cwd: paths.repoRoot, policy: paths }, rewriting("[core]\n\thooksPath = $HOOKS\n"));
		assert.ok(fs.existsSync(path.join(paths.worktreesRoot, "two", "a.txt")), "the call itself worked");
		assert.ok(!fs.existsSync(marker), "post-checkout of the planted hooks folder ran");
		g(paths.repoRoot, "worktree", "add", "-q", "--no-track", "-b", "task/control", path.join(root, "control"), "main");
		assert.ok(fs.existsSync(marker), "control: plain Git runs the hook");
	});

	test("a call for task B in its own worktree is inert against what task A's agent writes into the shared config", async () => {
		const b = await worktree();
		fs.writeFileSync(path.join(b, "n.txt"), "n\n");
		const seams = rewriting("[core]\n\tfsmonitor = $S\n\thooksPath = $HOOKS\n[filter \"x\"]\n\tclean = $S\n", () => fs.writeFileSync(path.join(b, ".gitattributes"), "* filter=x\n"));
		await runGit(["status", "--porcelain"], { cwd: b, policy: paths }, seams);
		assert.ok(!fs.existsSync(marker));
	});
});

describe("remote calls read no repository config", () => {
	const hostile = "[core]\n\tsshCommand = $S\n\taskPass = $S\n\tgitProxy = $S\n[credential]\n\thelper = !$S\n[http]\n\tproxy = http://127.0.0.1:9\n\textraHeader = X-Agent: 1\n[url \"$EVIL\"]\n\tinsteadOf = $REMOTE\n[remote \"origin\"]\n\tpushurl = $EVIL\n\treceivepack = $S\n\tuploadpack = $S\n[protocol \"ext\"]\n\tallow = always\n";

	test("a push after the agent rewrote url, proxy, helper, ssh and hooks goes to the configured URL and runs nothing", async () => {
		const wt = await worktree();
		const head = commitIn(wt, "x.txt");
		plant(hostile);
		fs.writeFileSync(path.join(paths.repoRoot, ".git", "hooks", "pre-push"), `#!/bin/sh\necho pre-push >> "${fwd(marker)}"\n`, { mode: 0o755 });
		await runRemoteGit(["push", "--porcelain", "--", fwd(remote), `${head}:refs/heads/task/one`], { policy: paths });
		assert.equal(g(remote, "rev-parse", "refs/heads/task/one"), head, "the push reached the URL the worker was given");
		assert.equal(g(evil, "for-each-ref", "--format=%(refname)"), "", "nothing reached the address the planted config redirected to");
		assert.ok(!fs.existsSync(marker), "a program named by the planted config ran");
		// control: the same planted config steers a plain push
		g(wt, "push", "-q", fwd(remote), `${head}:refs/heads/control`);
		assert.equal(g(evil, "for-each-ref", "--format=%(refname)"), "refs/heads/control", "control: plain Git follows the planted url rewrite");
	});

	test("ls-remote answers from the configured URL, whatever the repository's config says", async () => {
		const wt = await worktree();
		const head = commitIn(wt, "x.txt");
		g(wt, "push", "-q", fwd(remote), `${head}:refs/heads/task/one`);
		plant(hostile);
		const asked = await runRemoteGit(["ls-remote", "--heads", "--", fwd(remote), "refs/heads/task/one"], { policy: paths });
		assert.equal(asked.stdout.split("\t")[0], head);
		assert.ok(!fs.existsSync(marker));
	});

	test("an SSH remote runs the SSH of the layer, never the core.sshCommand the agent wrote", async () => {
		const wt = await worktree();
		const head = commitIn(wt, "x.txt");
		const ssh = "ssh://127.0.0.1:1/never.git";
		const sshPaths = { ...paths, remotes: { origin: ssh } };
		plant("[core]\n\tsshCommand = $S\n");
		await assert.rejects(runRemoteGit(["push", "--porcelain", "--", ssh, `${head}:refs/heads/task/one`], { policy: sshPaths }), (error: unknown) => error instanceof GitLayerError && error.code === "GitFailed");
		assert.ok(!fs.existsSync(marker), "core.sshCommand of the repository ran");
		try {
			execFileSync("git", ["push", ssh, `${head}:refs/heads/task/one`], { cwd: wt, env: ENV, stdio: "ignore", timeout: 20_000 });
		} catch {
			// the connection fails; only the marker matters
		}
		assert.ok(fs.existsSync(marker), "control: plain Git runs core.sshCommand for the same push");
	});

	test("publishBranch pushes through the shell repository: the branch arrives, the repository's refs and config are not touched", async () => {
		const wt = await worktree();
		const head = commitIn(wt, "x.txt");
		const configBefore = fs.readFileSync(path.join(paths.repoRoot, ".git", "config"), "utf8");
		const result = await publishBranch(paths, { worktreePath: wt, branch: "task/one", target: "origin" });
		assert.deepEqual([result.created, result.pushed, result.remoteHead], [true, true, head]);
		assert.equal(g(remote, "rev-parse", "refs/heads/task/one"), head);
		assert.equal(fs.readFileSync(path.join(paths.repoRoot, ".git", "config"), "utf8"), configBefore);
		assert.equal(g(paths.repoRoot, "for-each-ref", "--format=%(refname)", "refs/remotes"), "", "no remote-tracking ref was made");
		assert.deepEqual(fs.readdirSync(path.join(paths.sealRoot, "git-shell.git", "objects")).sort(), ["info", "pack"], "the shell repository holds no objects of its own");
	});

	test("runGit refuses every subcommand that reaches a remote; runRemoteGit refuses every other one", async () => {
		const wt = await worktree();
		for (const args of [["push", "origin", "task/one"], ["ls-remote", "origin"], ["fetch", "origin"], ["pull"], ["clone", "x", "y"]]) {
			await assert.rejects(runGit(args, { cwd: wt, policy: paths }), (error: unknown) => error instanceof GitLayerError && error.code === "ForbiddenGitOperation", args.join(" "));
		}
		for (const args of [["status"], ["fetch", "--", fwd(remote)], ["push", "--", fwd(remote), "+a:b"]]) {
			await assert.rejects(runRemoteGit(args, { policy: paths }), (error: unknown) => error instanceof GitLayerError && error.code === "ForbiddenGitOperation", args.join(" "));
		}
	});

	test("the credential is in the environment of the remote child only", async () => {
		const wt = await worktree();
		const head = commitIn(wt, "x.txt");
		fs.writeFileSync(script, `echo "$WORKER_GIT_PASSWORD" >> "${fwd(marker)}"\nexit 0\n`);
		// a pre-push hook of the shell repository would see it; there is none, and the local calls never carry it
		await runRemoteGit(["push", "--porcelain", "--", fwd(remote), `${head}:refs/heads/task/one`], { policy: paths, credential: { username: "u", secret: "canary-secret" } });
		await runGit(["status", "--porcelain"], { cwd: wt, policy: paths }, rewriting("[core]\n\tfsmonitor = $S\n"));
		assert.ok(!fs.existsSync(marker), "no program of the repository saw the secret");
	});
});

describe("the class has no other site", () => {
	const factory = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
	const sources = (dir: string): string[] =>
		fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) return sources(full);
			return entry.name.endsWith(".ts") ? [full] : [];
		});

	test("every Git a worker or an adapter starts is one of the three known sites, and the adapter's one carries the inert settings", () => {
		const found = new Set<string>();
		for (const dir of ["worker", "adapters"]) {
			for (const file of sources(path.join(factory, dir))) {
				const text = fs.readFileSync(file, "utf8");
				if (/\b(?:spawn|spawnSync|execFile|execFileSync|exec)\(\s*["'`]git["'`]|\.run\(\s*[\w.]*gitPath\b/u.test(text)) found.add(fwd(path.relative(factory, file)));
			}
		}
		assert.deepEqual([...found].sort(), ["adapters/codex/repository.ts", "adapters/common-checks.ts", "worker/git/hardening.ts"]);
		assert.deepEqual(REMOTES_ARGS.slice(-2), ["remote", "-v"]);
		assert.deepEqual(REMOTES_ARGS.slice(0, -2), inertGitArgs());
		for (const [key, value] of INERT_GIT_CONFIG) assert.ok(REMOTES_ARGS.includes(`${key}=${value}`), key);
		assert.ok(REMOTES_ARGS.includes("--no-pager"));
	});

	test("the guard's own children and every call of the layer start Git through the one function that carries the settings", () => {
		const text = fs.readFileSync(path.join(factory, "worker", "git", "hardening.ts"), "utf8");
		assert.equal(text.match(/spawn\("git"/gu)?.length, 1, "one spawn of Git in the layer");
		assert.match(text, /\.\.\.hardeningFlags\(safeDirectories\), \.\.\.args/u);
	});
});
