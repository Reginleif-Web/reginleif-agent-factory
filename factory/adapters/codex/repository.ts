// Private repositories only (the owner's decision; agent-adapters.md, "Open, decided in its phase", row "Codex login": one
// `auth.json` must not be used for public repositories). The adapter refuses to start a Codex run in a worktree whose
// repository is not known to be private. Fail closed: what cannot be read is `unknown`, and `unknown` refuses like `public`.
import type { CommandRunner } from "../api.ts";
import { hostOfReference } from "../claude/network.ts";

export type Visibility = "private" | "public" | "unknown";

export interface VisibilityAnswer {
	readonly visibility: Visibility;
	/** Plain facts for the owner (which repository, why unknown). Never a remote URL: it may carry a token. */
	readonly detail: string;
}

export interface RepositoryVisibility {
	/** Visibility of the repository the task names (`repositoryUrl`, the worker's own record of it). The worktree is only where the run happens. Side-effect free. */
	check(worktreePath: string, repositoryUrl: string | undefined): Promise<VisibilityAnswer>;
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

/** The part of the worker's record of a repository (`RepositorySetting`, worker/settings.ts) the visibility is read from. */
export interface RepositoryRecord {
	/** The repository address the server names for the task: the lookup key. */
	readonly url: string;
	/** Remote name -> address the worker pushes to. */
	readonly remotes: Readonly<Record<string, string>>;
}

/** The addresses a repository record publishes to: the task's repository and every remote the worker is configured with (each once). */
export function recordAddresses(record: RepositoryRecord): string[] {
	return [...new Set([record.url, ...Object.values(record.remotes)])];
}

/**
 * Reads the visibility from the worker's record of the task's repository and from GitHub (`gh api repos/<owner>/<repo> --jq .private`,
 * with the owner's own login of `gh`). The facts come from the record the worker holds for the repository the server named, never
 * from the worktree: its Git configuration is writable by the agent, and a remote it removed or renamed would read as "private".
 * No record, or an address that is not on GitHub, or an answer that cannot be read, is `unknown`. A public address anywhere makes
 * the repository public.
 */
export function createGitHubVisibility(deps: { readonly commands: CommandRunner; readonly repositories: readonly RepositoryRecord[]; readonly ghPath: string | null }): RepositoryVisibility {
	return {
		check: async (_worktreePath, repositoryUrl) => {
			if (repositoryUrl === undefined) return { visibility: "unknown", detail: "the run names no repository record" };
			const record = deps.repositories.find((item) => item.url === repositoryUrl);
			if (record === undefined) return { visibility: "unknown", detail: "this machine has no record of the repository the task names" };
			const addresses = recordAddresses(record);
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
