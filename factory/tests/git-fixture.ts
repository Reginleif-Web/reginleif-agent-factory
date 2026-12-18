// A real Git repository in a private scratch directory, for the tests of the rights check that ask Git (rights/git-reads.ts). The
// scratch directory is removed by identity (disposeScratch); a file is deleted by moving it into the scratch directory's own
// `dropped` folder, as the sibling tests do, so nothing here deletes by path. Every Git process is hidden.
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };

export type GitFixture = {
	/** The worktree: the repository's folder. */
	readonly root: string;
	/** A folder inside the scratch directory that is not a repository and does not exist yet (a worktree that is not on this machine). */
	readonly nowhere: string;
	git(...args: string[]): string;
	put(relative: string, text: string): void;
	/** Moves a file out of the worktree (a deletion that is Git's to see). */
	drop(relative: string): void;
	/** Moves a file within the worktree (a rename that is Git's to detect). */
	move(from: string, to: string): void;
	/** Stages everything and commits. */
	commit(message: string): void;
	dispose(): Promise<void>;
};

export async function makeGitFixture(prefix: string): Promise<GitFixture> {
	const scratch: OwnedDir = await makeScratch(prefix);
	const base = fs.realpathSync(scratch.path);
	const root = path.join(base, "repo");
	fs.mkdirSync(root);
	let dropped = 0;
	const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, env: ENV, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.name", "t");
	git("config", "user.email", "t@example.invalid");
	git("config", "core.autocrlf", "false");
	git("config", "commit.gpgsign", "false");
	return {
		root,
		nowhere: path.join(base, "nowhere"),
		git,
		put: (relative, text) => {
			fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
			fs.writeFileSync(path.join(root, relative), text);
		},
		drop: (relative) => {
			fs.mkdirSync(path.join(base, "dropped"), { recursive: true });
			fs.renameSync(path.join(root, relative), path.join(base, "dropped", `${++dropped}-${path.basename(relative)}`));
		},
		move: (from, to) => {
			fs.mkdirSync(path.dirname(path.join(root, to)), { recursive: true });
			fs.renameSync(path.join(root, from), path.join(root, to));
		},
		commit: (message) => {
			git("add", "-A");
			git("commit", "-q", "-m", message);
		},
		dispose: () => disposeScratch(scratch),
	};
}
