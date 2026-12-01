// The raw Git calls of the activities over worker/git (the hardened layer): the repository is found by the URL the server
// named, the push credential comes from the credential store of the machine and reaches only the one Git process that pushes
// (worker/git/hardening.ts: `hardenedEnv`), never an agent. Only git-gate.ts holds a `GitOps`.
import { join } from "node:path";

import { gitCredentialName, type CredentialStore } from "./credentials.ts";
import { captureBaseline, cleanupWorktree, computeChanges, createWorktree, GitLayerError, publishBranch, resolveInside, type GitCredential, type GitCredentialProvider, type GitLayerPaths } from "./git/index.ts";
import type { GitOps } from "./git-gate.ts";
import type { RepositorySetting } from "./settings.ts";

/** Git credentials `git:<host>` hold `{"username": ..., "secret": ...}`. A missing one means the remote needs none. */
export function credentialProvider(store: CredentialStore): GitCredentialProvider {
	return {
		async credentialFor(remoteUrl): Promise<GitCredential | null> {
			let host: string;
			try {
				host = new URL(remoteUrl).host;
			} catch {
				return null; // a local path or an scp-style address: no stored credential applies
			}
			const stored = await store.read(gitCredentialName(host));
			if (stored === null) return null;
			const parsed: unknown = JSON.parse(stored);
			const username = (parsed as { username?: unknown } | null)?.username;
			const secret = (parsed as { secret?: unknown } | null)?.secret;
			if (typeof username !== "string" || typeof secret !== "string") throw new Error(`the Git credential for ${host} is not {username, secret}`);
			return { username, secret };
		},
	};
}

/** `https://github.com/o/r.git` -> `https://github.com/o/r/tree/<branch>`; any other address keeps its own text plus the ref. */
export function branchUrl(remoteUrl: string, branch: string): string {
	const trimmed = remoteUrl.replace(/\.git$/u, "").replace(/\/+$/u, "");
	return /^https?:\/\//u.test(trimmed) ? `${trimmed}/tree/${branch}` : `${trimmed}#refs/heads/${branch}`;
}

export function createGitOps(options: { readonly repositories: readonly RepositorySetting[]; readonly worktreesRoot: string; readonly credentials: CredentialStore }): GitOps & { branchUrlOf(repoUrl: string, target: string, branch: string): string } {
	const provider = credentialProvider(options.credentials);
	const repo = (repoUrl: string): RepositorySetting => {
		const found = options.repositories.find((item) => item.url === repoUrl);
		if (found === undefined) throw new GitLayerError("RepoMissing", "this machine has no registered repository for the address the server named");
		return found;
	};
	const pathsOf = (repoUrl: string): GitLayerPaths => {
		const item = repo(repoUrl);
		return { repoRoot: item.path, remotes: item.remotes, worktreesRoot: options.worktreesRoot };
	};
	return {
		worktreePathFor: (key) => join(options.worktreesRoot, key),
		prepare: (repoUrl, request) => createWorktree(pathsOf(repoUrl), request),
		baseline: (repoUrl, worktreePath) => captureBaseline(worktreePath, pathsOf(repoUrl)),
		changes: (repoUrl, worktreePath, baseline) => computeChanges(worktreePath, baseline, pathsOf(repoUrl)),
		publish: (repoUrl, request) => publishBranch(pathsOf(repoUrl), request, provider),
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
