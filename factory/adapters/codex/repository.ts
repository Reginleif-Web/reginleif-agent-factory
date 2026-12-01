// Private repositories only (the owner's decision; agent-adapters.md, "Open, decided in its phase", row "Codex login": one
// `auth.json` must not be used for public repositories). The adapter refuses to start a Codex run in a worktree whose
// repository is not known to be private. Fail closed: what cannot be read is `unknown`, and `unknown` refuses like `public`.
import { inertGitArgs } from "../../lib/git-inert.ts";
import type { CommandRunner } from "../api.ts";
import { hostOfReference } from "../claude/network.ts";

export type Visibility = "private" | "public" | "unknown";

export interface VisibilityAnswer {
	readonly visibility: Visibility;
	/** Plain facts for the owner (which repository, why unknown). Never a remote URL: it may carry a token. */
	readonly detail: string;
}

export interface RepositoryVisibility {
	/** Visibility of the repository a worktree belongs to. Side-effect free. */
	check(worktreePath: string): Promise<VisibilityAnswer>;
}

const GITHUB_HOSTS = ["github.com", "www.github.com"];

/** `owner/repo` of a GitHub remote address (https, ssh, scp style), or null when it is not one. */
export function githubRepository(address: string): { owner: string; repo: string } | null {
	const host = hostOfReference(address);
	if (host === null || !GITHUB_HOSTS.includes(host)) return null;
	const trimmed = address.trim().replace(/^["']|["']$/gu, "");
	const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/iu.exec(trimmed);
	const scp = /^[\w.-]+@[\w.-]+:(.+)$/u.exec(trimmed);
	const rest = (scheme?.[1] ?? scp?.[1] ?? "").replace(/[?#].*$/u, "").replace(/\/+$/u, "").replace(/\.git$/iu, "");
	const match = /^([\w.-]+)\/([\w.-]+)$/u.exec(rest);
	return match === null ? null : { owner: match[1] ?? "", repo: match[2] ?? "" };
}

/**
 * `git remote -v` in the worktree, with the inert settings of every Git the worker starts (lib/git-inert.ts): this call reads the
 * repository's shared config while other runs of the repository may be alive, and a key such as `pager.remote` names a program.
 */
export const REMOTES_ARGS: readonly string[] = [...inertGitArgs(), "remote", "-v"];

/** The addresses of the remotes of a repository, from `git remote -v` (each once). */
export function remoteAddresses(output: string): string[] {
	const found = new Set<string>();
	for (const line of output.split(/\r?\n/u)) {
		const parts = line.trim().split(/\s+/u);
		if (parts.length >= 2 && parts[1] !== undefined) found.add(parts[1]);
	}
	return [...found];
}

/**
 * Reads the visibility from the remotes of the worktree and from GitHub (`gh api repos/<owner>/<repo> --jq .private`, with the
 * owner's own login of `gh`). A repository with no remote is private: nothing of it is published. A remote that is not on
 * GitHub, or an answer that cannot be read, is `unknown`. A public remote anywhere makes the repository public.
 */
export function createGitHubVisibility(deps: { readonly commands: CommandRunner; readonly gitPath: string; readonly ghPath: string | null }): RepositoryVisibility {
	return {
		check: async (worktreePath) => {
			const remotes = await deps.commands.run(deps.gitPath, REMOTES_ARGS, { cwd: worktreePath, timeoutMs: 15_000 });
			if (remotes.code !== 0) return { visibility: "unknown", detail: `git remote -v exited with ${remotes.code}` };
			const addresses = remoteAddresses(remotes.stdout);
			if (addresses.length === 0) return { visibility: "private", detail: "the repository has no remote" };
			const names: string[] = [];
			for (const address of addresses) {
				const repository = githubRepository(address);
				if (repository === null) return { visibility: "unknown", detail: "a remote is not a GitHub repository: its visibility cannot be read" };
				names.push(`${repository.owner}/${repository.repo}`);
			}
			if (deps.ghPath === null) return { visibility: "unknown", detail: "the GitHub command line is not set in the machine settings" };
			let unknown: string | null = null;
			for (const name of names) {
				const answer = await deps.commands.run(deps.ghPath, ["api", `repos/${name}`, "--jq", ".private"], { timeoutMs: 20_000 });
				const text = answer.stdout.trim();
				if (answer.code !== 0 || (text !== "true" && text !== "false")) unknown = `the visibility of ${name} could not be read`;
				else if (text === "false") return { visibility: "public", detail: `${name} is public` };
			}
			return unknown === null ? { visibility: "private", detail: names.join(", ") } : { visibility: "unknown", detail: unknown };
		},
	};
}
