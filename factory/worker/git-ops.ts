// The raw Git calls of the activities over worker/git (the hardened layer): the repository is found by the URL the server
// named, the push credential comes from the credential store of the machine and reaches only the one Git process that pushes
// (worker/git/hardening.ts: `runRemoteGit`, which reads no repository config), never an agent. Only git-gate.ts holds a `GitOps`.
import { join } from "node:path";

import { readGitCredential, type CredentialStore } from "./credentials.ts";
import { captureBaseline, checkBaseMerge, cleanupWorktree, commitLeftovers, computeChanges, createDetachedWorktree, createWorktree, GitLayerError, publishBranch, resolveInside, type GitCredential, type GitCredentialProvider, type GitLayerPaths } from "./git/index.ts";
import { assertNotUnderSystemTemp } from "./git/system-temp.ts";
import type { GitOps } from "./git-gate.ts";
import type { RepositorySetting } from "./settings.ts";

/** The author of the commit the worker makes of what an implementer left uncommitted (never an owner's or an agent's identity). */
const COMMIT_AUTHOR_NAME = "Agent Factory";
const COMMIT_AUTHOR_EMAIL = "agent-factory@localhost";

/** Git credentials `git:<host>` hold `{"username": ..., "secret": ...}`. A missing one means the remote needs none. */
export function credentialProvider(store: CredentialStore): GitCredentialProvider {
	return {
		credentialFor: (remoteUrl): Promise<GitCredential | null> => readGitCredential(store, remoteUrl),
	};
}

/** `https://github.com/o/r.git` -> `https://github.com/o/r/tree/<branch>`; any other address keeps its own text plus the ref. */
export function branchUrl(remoteUrl: string, branch: string): string {
	const trimmed = remoteUrl.replace(/\.git$/u, "").replace(/\/+$/u, "");
	return /^https?:\/\//u.test(trimmed) ? `${trimmed}/tree/${branch}` : `${trimmed}#refs/heads/${branch}`;
}

export function createGitOps(options: { readonly repositories: readonly RepositorySetting[]; readonly worktreesRoot: string; readonly sealRoot: string; readonly credentials: CredentialStore; readonly tempRoots?: readonly string[] }): GitOps & { branchUrlOf(repoUrl: string, target: string, branch: string): string } {
	const provider = credentialProvider(options.credentials);
	const repo = (repoUrl: string): RepositorySetting => {
		const found = options.repositories.find((item) => item.url === repoUrl);
		if (found === undefined) throw new GitLayerError("RepoMissing", "this machine has no registered repository for the address the server named");
		return found;
	};
	const pathsOf = (repoUrl: string): GitLayerPaths => {
		const item = repo(repoUrl);
		return { repoRoot: item.path, remotes: item.remotes, worktreesRoot: options.worktreesRoot, sealRoot: options.sealRoot };
	};
	return {
		worktreePathFor: (key) => join(options.worktreesRoot, key),
		prepare: async (repoUrl, request) => {
			// The worktree an agent works in is never under a system temp root (system-temp.ts).
			assertNotUnderSystemTemp(join(options.worktreesRoot, request.key), "the worktree", options.tempRoots);
			return request.detached === true
				? createDetachedWorktree(pathsOf(repoUrl), { key: request.key, commit: request.baseRef })
				: createWorktree(pathsOf(repoUrl), request);
		},
		commitLeftovers: (repoUrl, request) => commitLeftovers(pathsOf(repoUrl), request.worktreePath, { message: request.message, authorName: COMMIT_AUTHOR_NAME, authorEmail: COMMIT_AUTHOR_EMAIL, allowProtected: request.allowProtected ?? [] }),
		baseline: (repoUrl, worktreePath) => captureBaseline(worktreePath, pathsOf(repoUrl)),
		changes: (repoUrl, worktreePath, baseline) => computeChanges(worktreePath, baseline, pathsOf(repoUrl)),
		publish: (repoUrl, request) => publishBranch(pathsOf(repoUrl), request, provider),
		checkBase: (repoUrl, request) => checkBaseMerge(pathsOf(repoUrl), { ...request, remote: repo(repoUrl).defaultTarget }, provider),
		async cleanup(repoUrl, worktreePath) {
			try {
				// resolveInside refuses a path outside the worktrees root before anything else happens.
				await resolveInside(options.worktreesRoot, worktreePath);
				return await cleanupWorktree(pathsOf(repoUrl), worktreePath, repo(repoUrl).defaultTarget, provider);
			} catch (error) {
				if (error instanceof GitLayerError && error.code === "UnpublishedWork") return { status: "kept" };
				throw error;
			}
		},
		defaultTarget: (repoUrl) => repo(repoUrl).defaultTarget,
		branchUrlOf: (repoUrl, target, branch) => {
			const url = repo(repoUrl).remotes[target];
			return branchUrl(url ?? repoUrl, branch);
		},
	};
}
