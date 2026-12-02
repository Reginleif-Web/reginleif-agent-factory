// The real git workspace of the live driver, on real git in a disposable folder under os.tmpdir(): a private repository with a bare
// remote, calc.js and calc.test.js, a first commit, and one worktree per run. No provider program is started here.
import assert from "node:assert/strict";
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { OwnedDir } from "../deploy/owned.ts";
import { LIVE_RUNS } from "../measure/live/runs.ts";
import { createGitWorkspace, liveWorkDirOf, type GitWorkspace } from "../measure/live/workspace.ts";
import { assertNotUnderSystemTemp, SystemTempRootError } from "../worker/git/system-temp.ts";
import { makeScratch } from "./scratch.ts";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
const run = (id: string) => LIVE_RUNS.find((item) => item.id === id) as (typeof LIVE_RUNS)[number];

describe("git workspace", () => {
	let workspace: GitWorkspace | null = null;
	let scratch: OwnedDir;
	// These tests run no agent, so their scratch folder may be under os.tmpdir(): the temp-root check is switched off for them only.
	const make = (): GitWorkspace => (workspace = createGitWorkspace({ baseDir: scratch.path, tempRoots: [] }));
	beforeEach(async () => {
		scratch = await makeScratch("ws-");
	});
	afterEach(async () => {
		await workspace?.close();
		workspace = null;
		await scratch.adoptChildren();
		assert.deepEqual(await scratch.remove(), []);
	});

	it("refuses a base folder under a system temp root, and the harness default layout is outside every one", async () => {
		const bad = createGitWorkspace({ baseDir: join(scratch.path, "work"), tempRoots: [scratch.path] });
		await assert.rejects(bad.prepare(run("I1"), 1), /system temp folder/u);
		const real = createGitWorkspace({ baseDir: join(tmpdir(), "x") });
		await assert.rejects(real.prepare(run("I1"), 1), SystemTempRootError);
		const out = join(process.cwd(), "out-dir");
		assert.equal(liveWorkDirOf(out), join(out, "work"));
		assert.doesNotThrow(() => assertNotUnderSystemTemp(liveWorkDirOf(out), "the live work folder"));
	});

	it("makes a worktree with the first commit for an implement run and removes it on dispose", async () => {
		workspace = make();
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
		workspace = make();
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
		workspace = make();
		await workspace.prepare(run("I1"), 1);
		const root = workspace.root() as string;
		await workspace.close();
		assert.equal(existsSync(root), false);
	});
});
