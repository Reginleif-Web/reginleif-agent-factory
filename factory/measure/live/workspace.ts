// The real workspace port: a private git repository under the run's own work folder (liveWorkDirOf, never os.tmpdir()) with a bare remote beside it (nothing real is a target),
// holding calc.js, calc.test.js and a first commit. Each run gets its own disposable worktree on its own branch; a review or settle
// run gets one that already has the finished `add` change as a second commit, so there is a diff to review. Uses the git command
// line only (no provider program), with fixed author settings so the user's git configuration never decides anything.
import { execFileHidden as execFile } from "../../process-hygiene/hidden-process.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { OwnedDir } from "../../deploy/owned.ts";
import { assertNotUnderSystemTemp } from "../../worker/git/system-temp.ts";
import type { PreparedWorkspace, RunSpec, WorkspacePort } from "./types.ts";

const CALC_BASE = `"use strict";\n\nmodule.exports = {};\n`;
const TEST_BASE = `"use strict";\nconst test = require("node:test");\nconst assert = require("node:assert/strict");\nconst calc = require("./calc.js");\n\ntest("the calc module loads", () => {\n\tassert.equal(typeof calc, "object");\n});\n`;
const CALC_DONE = `"use strict";\n\nfunction add(a, b) {\n\treturn a + b;\n}\n\nmodule.exports = { add };\n`;
const TEST_DONE = `"use strict";\nconst test = require("node:test");\nconst assert = require("node:assert/strict");\nconst { add } = require("./calc.js");\n\ntest("add adds two numbers", () => {\n\tassert.equal(add(2, 3), 5);\n});\n`;

const PACKAGE_JSON = `{\n\t"private": true,\n\t"type": "commonjs"\n}\n`;

const GIT_FLAGS = ["-c", "user.name=measure", "-c", "user.email=measure@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "init.defaultBranch=main"];

/** Runs git with no shell; a nonzero exit rejects with git's own message. */
function git(cwd: string, args: readonly string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("git", [...GIT_FLAGS, ...args], { cwd, windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => {
			if (error) reject(new Error(`git ${args.join(" ")} failed: ${stderr.trim() || error.message}`));
			else resolve(stdout);
		});
	});
}

/** The default layout of the harness: the workspaces live in `<out>/work`, beside the results, outside every system temp root. */
export const liveWorkDirOf = (outDir: string): string => join(outDir, "work");

export interface GitWorkspace extends WorkspacePort {
	/** The folder holding the repository, its remote and the worktrees; null before the first run. */
	root(): string | null;
	/** Removes the whole folder (call it only when no run is using a worktree). */
	close(): Promise<void>;
}

/** Removes an owned directory with what the git commands and the runs wrote inside it; throws when something stays. */
async function removeOwned(dir: OwnedDir): Promise<void> {
	await dir.adoptChildren().catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	const problems = await dir.remove();
	if (problems.length > 0) throw new Error(`${dir.path} not fully removed: ${problems.join("; ")}`);
}

// Every folder here is created as an OwnedDir (deploy/owned.ts, identity recorded at creation) and goes away only through it:
// the worktrees of finished runs are subfolders of the one private root, and close removes the whole root, so no git command
// has to take a worktree away. `baseDir` is the parent folder of the private root: always given, never os.tmpdir(): the agent's
// worktrees are under it, and the owner's global hooks refuse every write under a system temp root (worker/git/system-temp.ts).
// `tempRoots` is for a test that runs no agent; production leaves it out.
export function createGitWorkspace(options: { readonly baseDir: string; readonly tempRoots?: readonly string[] }): GitWorkspace {
	let rootDir: OwnedDir | null = null;
	let ready: Promise<{ root: OwnedDir; repo: string; worktrees: OwnedDir }> | null = null;

	const init = async (): Promise<{ root: OwnedDir; repo: string; worktrees: OwnedDir }> => {
		const parent = options.baseDir;
		assertNotUnderSystemTemp(parent, "the live workspace folder", options.tempRoots);
		await mkdir(parent, { recursive: true });
		const root = await OwnedDir.make(parent, "measure-live-");
		rootDir = root;
		const repo = (await root.child("repo")).path;
		const remote = (await root.child("remote.git")).path;
		const worktrees = await root.child("worktrees");
		await git(root.path, ["init", "-q", "--bare", remote]);
		await git(repo, ["init", "-q", "-b", "main"]);
		await writeFile(join(repo, "calc.js"), CALC_BASE);
		await writeFile(join(repo, "calc.test.js"), TEST_BASE);
		// The work folder lies under a repository whose package.json says "type": "module" (the live run's own output folder); without a package.json of its own
		// node reads the CommonJS files here as modules and `node --test` fails on `require` (found in the live rerun of 2 Dec).
		await writeFile(join(repo, "package.json"), PACKAGE_JSON);
		await git(repo, ["add", "calc.js", "calc.test.js", "package.json"]);
		await git(repo, ["commit", "-q", "-m", "first commit: an empty calc module"]);
		await git(repo, ["remote", "add", "origin", remote]);
		await git(repo, ["push", "-q", "origin", "main"]);
		return { root, repo, worktrees };
	};

	return {
		root: () => rootDir?.path ?? null,
		async prepare(run: RunSpec, attempt: number): Promise<PreparedWorkspace> {
			ready ??= init();
			const { repo, worktrees } = await ready;
			const name = `${run.id}-a${attempt}`;
			const branch = `measure-${name}`;
			const owned = await worktrees.child(name);
			const path = owned.path;
			await git(repo, ["worktree", "add", "-q", "-b", branch, path, "main"]);
			if (run.seed === "implemented") {
				await writeFile(join(path, "calc.js"), CALC_DONE);
				await writeFile(join(path, "calc.test.js"), TEST_DONE);
				await git(path, ["add", "calc.js", "calc.test.js"]);
				await git(path, ["commit", "-q", "-m", "add add(a, b) with a test"]);
			}
			const seed = (await git(path, ["rev-parse", "HEAD"])).trim();
			return {
				path,
				async changedFiles() {
					// Tracked files that differ from the seed commit, then the files git does not track yet (a new file the agent wrote).
					const tracked = await git(path, ["diff", "--name-only", seed]);
					const untracked = await git(path, ["ls-files", "--others", "--exclude-standard"]);
					return [...new Set([...tracked.split("\n"), ...untracked.split("\n")].map((line) => line.trim()).filter((line) => line !== ""))].sort();
				},
				async dispose() {
					// The worktree folder goes through its owner; its record in the repository goes with the repository at close.
					// The branch is dropped by its ref (git refuses to delete a branch whose worktree record is still there).
					await removeOwned(owned);
					await git(repo, ["update-ref", "-d", `refs/heads/${branch}`]);
				},
			};
		},
		async close() {
			const root = rootDir;
			rootDir = null;
			ready = null;
			if (root !== null) await removeOwned(root);
		},
	};
}
