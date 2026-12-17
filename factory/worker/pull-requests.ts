// The pull request of a published branch (temporal.md "Duplicated events" (4), agent-adapters.md "Worktrees": push and pull request
// creation run on the machine, after the remote branch and the request are looked up by key). The branch is pushed by the hardened
// Git (git/hardening.ts `runRemoteGit`); the request is made by the GitHub command line, which gets the worker's own credential for
// this one call in its environment and never a repository: it runs in a folder of its own with `--repo`, so no repository config
// can steer it, and its config folder is the worker's, not the owner's login.
// Key: `${branch}@${base}`. The lookup comes first (any state), so a repeated call, or a retry after the effect, finds the request
// and opens no second one.
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { mkdir } from "node:fs/promises";

import { githubRepository } from "../adapters/codex/repository.ts";
import { ActivityError } from "../contracts/machine-activities.ts";
import { errorTail } from "../lib/process-output.ts";
import { readGitCredential, type CredentialStore } from "./credentials.ts";
import type { RepositorySetting } from "./settings.ts";

/** What `gh` gets of the worker's environment: where to find programs, and nothing that names a secret. */
const PASSTHROUGH_ENV = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "SystemDrive", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR"];

/** A branch name the way git/hardening.ts `validateBranch` takes it (a conservative subset of `git check-ref-format`; never starts with `-`). */
const validRef = (ref: string): boolean =>
	/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u.test(ref) && !ref.includes("..") && !ref.includes("//") && !ref.endsWith("/") && !ref.endsWith(".") && !ref.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"));

export interface PullRequestRequest {
	/** The repository URL the server named (the lookup key of the machine's repositories). */
	readonly repoUrl: string;
	/** The task branch, already pushed. */
	readonly branch: string;
	/** The branch the work is meant for. */
	readonly base: string;
	readonly title: string;
	readonly body: string;
}

export interface PullRequests {
	/**
	 * The pull request of `branch` into `base`: the one that exists, or a new one. Null when the repository's remote is not a
	 * GitHub repository: it has no pull requests this worker can open, and the caller keeps the branch address.
	 */
	ensure(request: PullRequestRequest): Promise<{ readonly url: string; readonly created: boolean } | null>;
}

export interface GhRun {
	readonly file: string;
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
	readonly cwd: string;
	readonly timeoutMs: number;
}
export interface GhResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}
export type GhRunner = (run: GhRun) => Promise<GhResult>;

const MAX_CAPTURE = 1 << 20;

/** The program, no shell, output capped; a program that cannot start is code -1. */
export const spawnGh: GhRunner = (run) =>
	new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let done = false;
		const finish = (code: number): void => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		};
		const child = spawn(run.file, [...run.args], { cwd: run.cwd, env: run.env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		const timer = setTimeout(() => {
			stderr += "timed out";
			child.kill();
			finish(-1);
		}, run.timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_CAPTURE) stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			// The end of stderr is what says why `gh` failed (lib/process-output.ts), so a stream over the cap loses its front, never its end.
			stderr = (stderr + chunk.toString("utf8")).slice(-MAX_CAPTURE);
		});
		child.on("error", (error) => {
			stderr += error.message;
			finish(-1);
		});
		child.on("close", (code) => finish(code ?? -1));
	});

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export function createGitHubPullRequests(deps: {
	readonly ghPath: string | null;
	readonly repositories: readonly RepositorySetting[];
	readonly credentials: CredentialStore;
	/** The GitHub command line's config folder, and its working folder (never a repository). */
	readonly configDir: string;
	readonly run?: GhRunner;
}): PullRequests {
	const run = deps.run ?? spawnGh;
	return {
		async ensure(request) {
			const repository = deps.repositories.find((item) => item.url === request.repoUrl);
			if (repository === undefined) throw new ActivityError("ValidationError", "this machine has no registered repository for the address the server named");
			const remoteUrl = repository.remotes[repository.defaultTarget];
			const github = remoteUrl === undefined ? null : githubRepository(remoteUrl);
			if (remoteUrl === undefined || github === null) return null;
			for (const ref of [request.branch, request.base]) if (!validRef(ref)) throw new ActivityError("ValidationError", `invalid branch name: ${ref}`);
			if (deps.ghPath === null) throw new ActivityError("ValidationError", "the machine settings name no GitHub command line (ghPath), so the pull request cannot be opened");
			const name = `${github.owner}/${github.repo}`;
			const urlOfRequest = new RegExp(`^https://github\\.com/${escapeRegExp(name)}/pull/\\d+$`, "u");
			const credential = await readGitCredential(deps.credentials, remoteUrl);
			await mkdir(deps.configDir, { recursive: true });
			const env: NodeJS.ProcessEnv = { GH_CONFIG_DIR: deps.configDir, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_SPINNER_DISABLED: "1", NO_COLOR: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
			for (const key of PASSTHROUGH_ENV) if (process.env[key] !== undefined) env[key] = process.env[key];
			if (credential !== null) env.GH_TOKEN = credential.secret;
			const gh = async (args: readonly string[]): Promise<GhResult> => run({ file: deps.ghPath as string, args, env, cwd: deps.configDir, timeoutMs: 60_000 });
			const failed = (what: string, result: GhResult): ActivityError => new ActivityError("PublishFailed", `gh ${what} failed (${result.code}): ${errorTail(result.stderr)}`);

			const find = async (): Promise<string | null> => {
				const listed = await gh(["pr", "list", "--repo", name, "--head", request.branch, "--base", request.base, "--state", "all", "--json", "url", "--limit", "1"]);
				if (listed.code !== 0) throw failed("pr list", listed);
				let parsed: unknown;
				try {
					parsed = JSON.parse(listed.stdout);
				} catch {
					throw new ActivityError("PublishFailed", "gh pr list did not answer with JSON");
				}
				if (!Array.isArray(parsed) || parsed.length === 0) return null;
				const url = (parsed[0] as { url?: unknown } | null)?.url;
				if (typeof url !== "string" || !urlOfRequest.test(url)) throw new ActivityError("PublishFailed", "gh pr list named an address that is not a pull request of this repository");
				return url;
			};

			const existing = await find();
			if (existing !== null) return { url: existing, created: false };
			const made = await gh(["pr", "create", "--repo", name, "--head", request.branch, "--base", request.base, "--title", request.title, "--body", request.body]);
			if (made.code !== 0) {
				// Two creators raced (a retry of the call): the one that lost finds the other's request.
				const raced = await find().catch(() => null);
				if (raced !== null) return { url: raced, created: false };
				throw failed("pr create", made);
			}
			const url = made.stdout.trim().split(/\r?\n/u).pop() ?? "";
			if (!urlOfRequest.test(url)) throw new ActivityError("PublishFailed", "gh pr create did not name the new pull request");
			return { url, created: true };
		},
	};
}
