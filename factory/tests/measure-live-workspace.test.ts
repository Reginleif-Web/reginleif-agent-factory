// The real git workspace of the live driver, on real git in a disposable folder under os.tmpdir(): a private repository with a bare
// remote, calc.js and calc.test.js, a first commit, and one worktree per run. No provider program is started here.
import assert from "node:assert/strict";
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { LIVE_RUNS } from "../measure/live/runs.ts";
import { createGitWorkspace, type GitWorkspace } from "../measure/live/workspace.ts";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
const run = (id: string) => LIVE_RUNS.find((item) => item.id === id) as (typeof LIVE_RUNS)[number];

describe("git workspace", () => {
	let workspace: GitWorkspace | null = null;
	afterEach(async () => {
		await workspace?.close();
		workspace = null;
	});

	it("makes a worktree with the first commit for an implement run and removes it on dispose", async () => {
		workspace = createGitWorkspace();
		const prepared = await workspace.prepare(run("I1"), 1);
		assert.ok(existsSync(join(prepared.path, "calc.js")));
		assert.ok(existsSync(join(prepared.path, "calc.test.js")));
		assert.equal(git(prepared.path, "rev-list", "--count", "HEAD"), "1");
		assert.equal(git(prepared.path, "branch", "--show-current"), "measure-I1-a1");
		// The bare remote beside the repository has the first commit.
		assert.equal(git(join(workspace.root() as string, "remote.git"), "rev-list", "--count", "main"), "1");
		await prepared.dispose();
		assert.equal(existsSync(prepared.path), false);
		assert.equal(git(join(workspace.root() as string, "repo"), "branch", "--list", "measure-I1-a1"), "");
	});

	it("gives a review run a worktree with the finished change as a second commit, and every run its own", async () => {
		workspace = createGitWorkspace();
		const first = await workspace.prepare(run("R1"), 1);
		const second = await workspace.prepare(run("I1"), 1);
		assert.notEqual(first.path, second.path);
		assert.equal(git(first.path, "rev-list", "--count", "HEAD"), "2");
		assert.match(readFileSync(join(first.path, "calc.js"), "utf8"), /function add\(a, b\)/u);
		assert.doesNotMatch(readFileSync(join(second.path, "calc.js"), "utf8"), /function add/u);
		await first.dispose();
		await second.dispose();
	});

	it("close removes the whole folder", async () => {
		workspace = createGitWorkspace();
		await workspace.prepare(run("I1"), 1);
		const root = workspace.root() as string;
		await workspace.close();
		assert.equal(existsSync(root), false);
	});
});
