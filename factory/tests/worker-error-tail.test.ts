// The message of a failed subprocess carries the END of its output, never the beginning. Git prints progress ("Updating files: 43%")
// first and the real error last; a message cut to the first characters shows only the progress and loses the error. One helper
// (lib/process-output.ts `errorTail`) is the single place that shortens such text, and every site that put a subprocess's stderr into
// an error message uses it. This file checks the helper and each site.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { join } from "node:path";

import { errorTail, ERROR_TAIL_CHARS } from "../lib/process-output.ts";
import { memoryCredentials, windowsCredentials } from "../worker/credentials.ts";
import { GitLayerError, runGit, runRemoteGit, type GitLayerPaths } from "../worker/git/index.ts";
import { createGitHubPullRequests, spawnGh, type GhRunner } from "../worker/pull-requests.ts";
import { createRafLauncher, type RafCli } from "../worker/runner-wiring.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const ERROR_LINE = "fatal: the real error, printed after the progress";
/** What Git prints to a terminal while it checks files out: one line rewritten in place with a carriage return, the error after it. */
const progress = (count: number): string => Array.from({ length: count }, (_, i) => `Updating files: ${String(Math.min(100, i)).padStart(3)}% (${i}/${count})`).join("\r") + "\n";

describe("errorTail", () => {
	test("progress lines are removed, the last lines stay", () => {
		const text = `Preparing worktree (new branch 'task/x')\n${progress(300)}error: unable to create file a.txt: Permission denied\n${ERROR_LINE}\n`;
		const tail = errorTail(text);
		assert.ok(!/Updating files/u.test(tail), tail);
		assert.equal(tail, `Preparing worktree (new branch 'task/x')\nerror: unable to create file a.txt: Permission denied\n${ERROR_LINE}`);
	});

	test("a progress run that ends in the error on the same line (carriage return, no newline) keeps the error", () => {
		assert.equal(errorTail(`Updating files:  43% (3/7)\rUpdating files:  86% (6/7)\rerror: unable to create file x\n${ERROR_LINE}\n`), `error: unable to create file x\n${ERROR_LINE}`);
		assert.equal(errorTail("Receiving objects: 100% (5/5), 1.2 KiB | 3.0 MiB/s, done.\r\nfatal: bad\r\n"), "fatal: bad");
	});

	test("a long output keeps its end, at most the limit long, marked as cut at the front", () => {
		const text = `${"x".repeat(5000)}\n${ERROR_LINE}`;
		const tail = errorTail(text);
		assert.ok(tail.length <= ERROR_TAIL_CHARS, String(tail.length));
		assert.ok(tail.startsWith("…"));
		assert.ok(tail.endsWith(ERROR_LINE));
		assert.equal(errorTail("short\n"), "short");
		assert.equal(errorTail(text, 40).length, 40);
	});

	test("a line that only looks like progress but is an error is kept", () => {
		assert.equal(errorTail("fatal: cannot use 100% of nothing\n"), "fatal: cannot use 100% of nothing");
	});
});

describe("every site that puts a subprocess's output into an error message keeps its end", () => {
	// A stderr of 2000 characters of noise and then the line that says what happened.
	const noisy = `${"noise ".repeat(400)}\n${ERROR_LINE}\n`;
	const keepsEnd = (message: string): void => {
		assert.ok(message.includes(ERROR_LINE), `the real error is missing from: ${message}`);
	};

	let scratch: OwnedDir;
	let paths: GitLayerPaths;
	beforeEach(async () => {
		scratch = await makeScratch("af-tail-");
		const root = fs.realpathSync(scratch.path);
		const repo = path.join(root, "repo");
		fs.mkdirSync(repo);
		const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
		paths = { repoRoot: repo, worktreesRoot: path.join(root, "wt"), sealRoot: path.join(root, "seal"), remotes: {} };
	});
	afterEach(async () => {
		await disposeScratch(scratch);
	});

	test("runGit: a Git that fails after a long message shows the last of it", async () => {
		// `git checkout -- <paths>` names every path it cannot find, one line each (about 2500 characters for 40 of them): the last line is what a reader needs.
		const missing = Array.from({ length: 40 }, (_, i) => `no-such-file-${String(i).padStart(2, "0")}-${"a".repeat(30)}`);
		await assert.rejects(runGit(["checkout", "--", ...missing], { cwd: paths.repoRoot, policy: paths }), (error: unknown) => {
			assert.ok(error instanceof GitLayerError && error.code === "GitFailed");
			assert.ok(error.message.includes(missing[39] as string), error.message);
			assert.ok(error.message.length < 700, String(error.message.length));
			return true;
		});
	});

	test("runRemoteGit: the same", async () => {
		await assert.rejects(runRemoteGit(["ls-remote", "--", join(paths.repoRoot, "no-such-" + "a".repeat(900))], { policy: paths }), (error: unknown) => {
			assert.ok(error instanceof GitLayerError && error.code === "GitFailed");
			assert.ok(error.message.endsWith("and the repository exists."), error.message);
			assert.ok(error.message.length < 700, String(error.message.length));
			return true;
		});
	});

	test("the Windows credential store", async () => {
		const store = windowsCredentials({ prefix: "p", run: async () => ({ code: 1, stdout: "", stderr: noisy }) });
		for (const action of [() => store.read("worker-token"), () => store.write("worker-token", "s"), () => store.discard("worker-token")]) {
			await assert.rejects(action(), (error: unknown) => (keepsEnd(String(error)), true));
		}
	});

	test("the launcher over `raf exec`: start, list and stop", async () => {
		const raf: RafCli = { run: async () => ({ code: 1, stdout: "", stderr: noisy }) };
		const launcher = createRafLauncher({ raf, nodePath: "node", runnerMain: "main.ts", executionsRoot: "x", cwd: "C:\\f", execDirs: [] });
		for (const action of [() => launcher.launch("e"), () => launcher.probe("e"), () => launcher.stop("l")]) {
			await assert.rejects(action(), (error: unknown) => (keepsEnd(String(error)), true));
		}
	});

	test("the capture of `gh`: a stderr over the cap loses its front, never its end", async () => {
		const result = await spawnGh({ file: process.execPath, args: ["-e", "process.stderr.write('x'.repeat(2e6) + '\\nTHE END', () => process.exit(3))"], env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" }, cwd: scratch.path, timeoutMs: 60_000 });
		assert.equal(result.code, 3);
		assert.ok(result.stderr.endsWith("THE END"), result.stderr.slice(-40));
		assert.ok(result.stderr.length <= 1 << 20);
	});

	test("the GitHub command line", async () => {
		const GITHUB = "https://github.com/owner/repo.git";
		const run: GhRunner = async () => ({ code: 1, stdout: "", stderr: noisy });
		const prs = createGitHubPullRequests({
			ghPath: "/bin/gh",
			repositories: [{ url: GITHUB, path: "/repo", remotes: { origin: GITHUB }, defaultTarget: "origin" }],
			credentials: memoryCredentials({}),
			configDir: join(scratch.path, "gh"),
			run,
		});
		await assert.rejects(prs.ensure({ repoUrl: GITHUB, branch: "task/one", base: "main", title: "t", body: "b" }), (error: unknown) => (keepsEnd(String(error)), true));
	});
});
