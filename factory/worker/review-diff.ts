// The diff of a review that goes to a model API (adapters/api-model/adapter.ts `ReviewDiffSource`): made by the worker's own hardened,
// read-only Git in the review's detached worktree. A model API has no tools, so it cannot read the change itself; what it sees of the
// code is exactly this text. The model never names a path or a ref: the base ref is the server's (the section "Base ref" of the brief)
// and is checked here like every revision the worker's Git is given.
import { Buffer } from "node:buffer";
import * as path from "node:path";

import type { ReviewDiffSource } from "../adapters/api-model/adapter.ts";
import { GitLayerError, resolveInside, runGit, validateRev, type GitPolicy } from "./git/index.ts";
import type { RepositorySetting } from "./settings.ts";

export function createReviewDiffSource(options: { readonly repositories: readonly RepositorySetting[]; readonly worktreesRoot: string; readonly sealRoot: string }): ReviewDiffSource {
	return {
		async diff({ worktreePath, baseRef, repositoryUrl, maxBytes }) {
			const repository = options.repositories.find((item) => item.url === repositoryUrl);
			if (repository === undefined) throw new GitLayerError("RepoMissing", "this machine has no registered repository for the address the server named");
			const policy: GitPolicy = { repoRoot: repository.path, remotes: repository.remotes, sealRoot: options.sealRoot };
			// The worktree is one the worker made: a path outside its worktrees root is refused before Git is started in it.
			const worktree = await resolveInside(options.worktreesRoot, path.resolve(worktreePath));
			const base = validateRev(baseRef);
			// The change of the branch since it left the base: from the merge base to the commit the review worktree is at. `--no-ext-diff` and
			// `--no-textconv` keep any driver an agent configured from running (security.md T18); `--no-color` and `--no-renames` keep the text plain.
			const mergeBase = (await runGit(["merge-base", base, "HEAD"], { cwd: worktree, policy })).stdout.trim();
			validateRev(mergeBase);
			const made = await runGit(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", mergeBase, "HEAD", "--"], { cwd: worktree, policy });
			const bytes = Buffer.byteLength(made.stdout, "utf8");
			return bytes > maxBytes ? { kind: "too_large", bytes } : { kind: "ok", diff: made.stdout };
		},
	};
}
