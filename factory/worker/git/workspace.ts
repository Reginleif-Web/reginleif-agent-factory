/**
 * Worktree, baseline, diff, publish and cleanup for the machine activities (agent-adapters.md "Worktrees",
 * temporal.md machine activity table). One task = one worktree = one branch. Never `reset --hard`, never a branch
 * delete, never a force push (enforced in `runGit`, not by convention). Changed files and commits are always
 * recomputed from Git, never taken from an agent's report.
 *
 * Types here must match the machine-activities contract: PrepareWorkspace {executionId, repo, baseRef} ->
 * {worktreePath, baseCommit}; PublishArtifacts {branch, target} keyed `${branch}@${target}`; CleanupWorkspace
 * {worktreePath} -> {status: "removed" | "kept", reason?: "unpublishedChanges"}.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { OwnedDir } from "../../deploy/owned.ts";
import {
	type GitCredential,
	GitLayerError,
	type GitPolicy,
	resolveInside,
	runGit,
	runRemoteGit,
	validateBranch,
	validateKey,
	validateRemoteName,
	validateRev,
} from "./hardening.ts";
import { serializedPerRepository } from "./repo-lock.ts";

/** The worker's own remote credential, looked up per remote URL. Never exposed to an agent; `null` means none needed. */
export interface GitCredentialProvider {
	credentialFor(remoteUrl: string): Promise<GitCredential | null>;
}

/**
 * `repoRoot` (the registered repository's top-level directory) and `remotes` (name -> URL the worker is configured with;
 * pushes and credential lookups use these, never the repository's own `remote.*.url`) come from `GitPolicy`.
 */
export interface GitLayerPaths extends GitPolicy {
	/** Directory holding one worktree per key; every worktree path must resolve inside it. */
	readonly worktreesRoot: string;
}

/** Paths the Rig `project-tmp` hook creates; excluded from "changes of the agent" (agent-adapters.md). */
const FACTORY_PATHS = [".tmp/", ".claude/settings.local.json"];
const isFactoryPath = (p: string): boolean => FACTORY_PATHS.some((f) => (f.endsWith("/") ? p === f.slice(0, -1) || p.startsWith(f) : p === f));

const BASE_CONFIG = (branch: string): string => `branch.${branch}.factorybase`;
// The identity (device:index:creation time, deploy/owned.ts) of the directory the worker made for the branch's worktree,
// stored in the repository's config at creation so that a later call, of another process, can prove the directory is
// still the one it made before it asks Git to remove it.
const OWNER_CONFIG = (branch: string): string => `branch.${branch}.factoryworktree`;

export interface Baseline {
	readonly head: string;
	/** Short branch name, null when HEAD is detached. */
	readonly branch: string | null;
	/** `git status --porcelain` lines (sorted), factory paths removed. */
	readonly porcelain: readonly string[];
	/** Untracked, not-ignored files (sorted). */
	readonly untracked: readonly string[];
}

export interface WorktreeInfo {
	readonly worktreePath: string;
	readonly branch: string;
	readonly baseCommit: string;
	/** False when an earlier call already created this worktree and it matches. */
	readonly created: boolean;
	readonly baseline: Baseline;
}

const lines = (s: string): string[] => s.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.length > 0);
const nul = (s: string): string[] => s.split("\0").filter((l) => l.length > 0);

async function repoGit(paths: GitLayerPaths, args: string[], extra: { okCodes?: number[]; cwd?: string } = {}) {
	return runGit(args, { cwd: extra.cwd ?? paths.repoRoot, policy: paths, okCodes: extra.okCodes });
}

async function assertRepo(paths: GitLayerPaths): Promise<string> {
	const exists = await fs.stat(paths.repoRoot).then((s) => s.isDirectory(), () => false);
	if (!exists) throw new GitLayerError("RepoMissing", `repository directory is missing: ${paths.repoRoot}`);
	const top = await runGit(["rev-parse", "--show-toplevel"], { cwd: paths.repoRoot, policy: paths, okCodes: [128] });
	if (top.code !== 0) throw new GitLayerError("RepoMissing", `not a Git repository: ${paths.repoRoot}`);
	const real = await fs.realpath(paths.repoRoot);
	const reported = await fs.realpath(top.stdout.trim());
	if (path.relative(real, reported) !== "") throw new GitLayerError("BadInput", "repoRoot must be the repository top-level directory");
	return real;
}

async function resolveCommit(paths: GitLayerPaths, rev: string): Promise<string> {
	validateRev(rev);
	const r = await repoGit(paths, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`], { okCodes: [1] });
	const sha = r.stdout.trim();
	if (r.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw new GitLayerError("BadInput", `unknown base revision: ${rev}`);
	return sha;
}

/** Registered worktrees of the repository: real path -> short branch (null when detached). */
async function listWorktrees(paths: GitLayerPaths): Promise<Map<string, string | null>> {
	const out = await repoGit(paths, ["worktree", "list", "--porcelain", "-z"]);
	const map = new Map<string, string | null>();
	let current: string | null = null;
	for (const field of out.stdout.split("\0")) {
		if (field.startsWith("worktree ")) {
			current = field.slice(9);
			const real = await fs.realpath(current).catch(() => path.resolve(current as string));
			current = real;
			map.set(real, null);
		} else if (field.startsWith("branch refs/heads/") && current) {
			map.set(current, field.slice("branch refs/heads/".length));
		}
	}
	return map;
}

/** The identity token recorded for the worktree directory of `branch`, or null when the worker did not record one. */
async function storedOwner(paths: GitLayerPaths, branch: string): Promise<string | null> {
	const r = await repoGit(paths, ["config", "--local", "--get", OWNER_CONFIG(branch)], { okCodes: [1] });
	return r.code === 0 ? r.stdout.trim() : null;
}

/** Registered worktrees whose directory is gone (Git marks them `prunable`): path and short branch (null when detached). */
async function prunableWorktrees(paths: GitLayerPaths): Promise<{ path: string; branch: string | null }[]> {
	const out = await repoGit(paths, ["worktree", "list", "--porcelain", "-z"]);
	const found: { path: string; branch: string | null }[] = [];
	let current: { path: string; branch: string | null; prunable: boolean } | null = null;
	const flush = (): void => {
		if (current?.prunable) found.push({ path: current.path, branch: current.branch });
	};
	for (const field of out.stdout.split("\0")) {
		if (field.startsWith("worktree ")) {
			flush();
			current = { path: path.resolve(field.slice(9)), branch: null, prunable: false };
		} else if (current !== null && field.startsWith("branch refs/heads/")) current.branch = field.slice("branch refs/heads/".length);
		else if (current !== null && field.startsWith("prunable")) current.prunable = true;
	}
	flush();
	return found;
}

/** Recorded base of a task branch, null when the branch is not a factory branch. */
async function storedBase(paths: GitLayerPaths, branch: string): Promise<string | null> {
	const r = await repoGit(paths, ["config", "--local", "--get", BASE_CONFIG(branch)], { okCodes: [1] });
	return r.code === 0 ? r.stdout.trim() : null;
}

async function isAncestor(paths: GitLayerPaths, ancestor: string, descendant: string): Promise<boolean> {
	const r = await runGit(["merge-base", "--is-ancestor", ancestor, descendant], { cwd: paths.repoRoot, policy: paths, okCodes: [1, 128] });
	return r.code === 0;
}

/**
 * Does a repeated request describe the same base? A full commit id must match exactly; a symbolic ref (`main`) that
 * moved forward since the first call is still the same request (the recorded base is its ancestor).
 */
async function sameBase(paths: GitLayerPaths, recorded: string, baseRef: string, resolved: string): Promise<boolean> {
	if (recorded === resolved) return true;
	if (/^[0-9a-f]{40,64}$/.test(baseRef)) return false;
	return isAncestor(paths, recorded, resolved);
}

/**
 * Creates the worktree for `key` on `branch`, started at `baseRef` (resolved once to a commit and recorded).
 * Idempotent: the same key, branch and base return the existing worktree; anything different is refused
 * (`WorktreeMismatch`). A branch that exists without a worktree (after cleanup, for rework) is reused when its recorded
 * base matches.
 */
export async function createWorktree(paths: GitLayerPaths, req: { key: string; branch: string; baseRef: string }): Promise<WorktreeInfo> {
	validateKey(req.key);
	validateBranch(req.branch);
	const repositoryKey = await assertRepo(paths);
	// The writes of the repository's shared config (identity and base of the branch) go one after the other: Git's config lock is not waited for (repo-lock.ts).
	const writeConfig = (key: string, value: string): Promise<unknown> => serializedPerRepository(repositoryKey, () => repoGit(paths, ["config", "--local", key, value]));
	await fs.mkdir(paths.worktreesRoot, { recursive: true });
	const resolved = await resolveCommit(paths, req.baseRef);
	const wtPath = await resolveInside(paths.worktreesRoot, req.key);
	const worktrees = await listWorktrees(paths);
	const recorded = await storedBase(paths, req.branch);
	const branchExists = (await repoGit(paths, ["show-ref", "--verify", "--quiet", `refs/heads/${req.branch}`], { okCodes: [1] })).code === 0;

	const existing = [...worktrees.keys()].find((p) => path.relative(p, wtPath) === "");
	if (existing !== undefined) {
		const checkedOut = worktrees.get(existing);
		if (checkedOut !== req.branch) throw new GitLayerError("WorktreeMismatch", `worktree ${req.key} is on ${checkedOut ?? "a detached HEAD"}, not ${req.branch}`);
		if (recorded === null || !(await sameBase(paths, recorded, req.baseRef, resolved))) {
			throw new GitLayerError("WorktreeMismatch", `worktree ${req.key} was created from a different base`);
		}
		return { worktreePath: wtPath, branch: req.branch, baseCommit: recorded, created: false, baseline: await captureBaseline(wtPath, paths) };
	}
	if (await fs.lstat(wtPath).then(() => true, () => false)) {
		throw new GitLayerError("WorktreeMismatch", `${req.key} exists and is not a worktree of this repository`);
	}
	for (const [other, b] of worktrees) {
		if (b === req.branch) throw new GitLayerError("WorktreeMismatch", `branch ${req.branch} is already checked out in ${other}`);
	}

	let baseCommit = resolved;
	if (branchExists && (recorded === null || !(await sameBase(paths, recorded, req.baseRef, resolved)))) {
		throw new GitLayerError("WorktreeMismatch", `branch ${req.branch} exists with a different base`);
	}
	if (branchExists) baseCommit = recorded as string;
	// The directory is made here, exclusively (an existing one was refused above), and its identity is recorded before Git
	// fills it: cleanup removes the worktree only while the path still names this directory. Git accepts an empty directory.
	const made = await OwnedDir.create(wtPath);
	try {
		await writeConfig(OWNER_CONFIG(req.branch), made.token);
		if (branchExists) {
			await repoGit(paths, ["worktree", "add", "--", wtPath, req.branch]);
		} else {
			await repoGit(paths, ["worktree", "add", "--no-track", "-b", req.branch, "--", wtPath, resolved]);
			await writeConfig(BASE_CONFIG(req.branch), resolved);
		}
	} catch (error) {
		// Only the empty directory made above can go (taken away by its identity); a partly filled one stays.
		await made.remove().catch(() => undefined);
		throw error;
	}
	return { worktreePath: wtPath, branch: req.branch, baseCommit, created: true, baseline: await captureBaseline(wtPath, paths) };
}

async function wtGit(paths: GitLayerPaths, worktreePath: string, args: string[], okCodes?: number[]) {
	return runGit(args, { cwd: worktreePath, policy: paths, okCodes });
}

/** Validates that `worktreePath` is a registered worktree of the repository inside `worktreesRoot` (never the main repo). */
export async function resolveWorktree(paths: GitLayerPaths, worktreePath: string): Promise<{ path: string; branch: string | null } | null> {
	const resolved = await resolveInside(paths.worktreesRoot, worktreePath);
	if (path.relative(paths.worktreesRoot, resolved) === "") throw new GitLayerError("PathEscape", "the worktrees root itself is not a worktree");
	if (!(await fs.lstat(resolved).then(() => true, () => false))) return null;
	const entry = [...(await listWorktrees(paths))].find(([p]) => path.relative(p, resolved) === "");
	if (!entry) throw new GitLayerError("WorktreeMismatch", `${worktreePath} is not a worktree of this repository`);
	return { path: entry[0], branch: entry[1] };
}

async function status(paths: GitLayerPaths, wt: string): Promise<string[]> {
	const out = await wtGit(paths, wt, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
	return nul(out.stdout).filter((l) => !isFactoryPath(l.slice(3))).sort();
}

/** HEAD, branch, `git status --porcelain` and untracked files of a worktree (recorded before and after each run). */
export async function captureBaseline(worktreePath: string, paths: GitLayerPaths): Promise<Baseline> {
	const wt = await resolveInside(paths.worktreesRoot, worktreePath);
	const head = (await wtGit(paths, wt, ["rev-parse", "HEAD"])).stdout.trim();
	const br = await wtGit(paths, wt, ["symbolic-ref", "--quiet", "--short", "HEAD"], [1]);
	const untracked = nul((await wtGit(paths, wt, ["ls-files", "-z", "--others", "--exclude-standard"])).stdout).filter((p) => !isFactoryPath(p)).sort();
	return { head, branch: br.code === 0 ? br.stdout.trim() : null, porcelain: await status(paths, wt), untracked };
}

export interface Changes {
	readonly commits: readonly { sha: string; subject: string }[];
	/** Sorted, unique: files differing between baseline and now (commits, uncommitted edits and new files). */
	readonly changedFiles: readonly string[];
	readonly after: Baseline;
}

/** Recomputes commits and changed files since `baseline` from Git alone. An agent's own report is never an input. */
export async function computeChanges(worktreePath: string, baseline: Baseline, paths: GitLayerPaths): Promise<Changes> {
	const wt = await resolveInside(paths.worktreesRoot, worktreePath);
	const after = await captureBaseline(wt, paths);
	const files = new Set<string>();
	let commits: { sha: string; subject: string }[] = [];
	if (after.head !== baseline.head) {
		const known = (await wtGit(paths, wt, ["cat-file", "-e", `${baseline.head}^{commit}`], [1, 128])).code === 0;
		if (!known) throw new GitLayerError("WorktreeMismatch", "baseline commit no longer exists");
		const log = await wtGit(paths, wt, ["log", "--reverse", "--format=%H%x09%s", `${baseline.head}..HEAD`]);
		commits = lines(log.stdout).map((l) => {
			const [sha = "", ...rest] = l.split("\t");
			return { sha, subject: rest.join("\t") };
		});
		const diff = await wtGit(paths, wt, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", baseline.head, "HEAD"]);
		for (const f of nul(diff.stdout)) if (!isFactoryPath(f)) files.add(f);
	}
	const before = new Set(baseline.porcelain);
	for (const entry of after.porcelain) if (!before.has(entry)) files.add(entry.slice(3));
	return { commits, changedFiles: [...files].sort(), after };
}

export interface UnpublishedWork {
	readonly branch: string;
	readonly uncommitted: readonly string[];
	/** Commits on the branch the remote does not have (beyond the recorded base). */
	readonly unpublishedCommits: boolean;
	readonly remoteHead: string | null;
}

async function remoteBranchHead(paths: GitLayerPaths, target: string, branch: string, credential: GitCredential | null = null): Promise<string | null> {
	const url = remoteUrl(paths, target);
	const out = await runRemoteGit(["ls-remote", "--heads", "--", url, `refs/heads/${branch}`], { policy: paths, credential });
	const first = lines(out.stdout)[0];
	return first ? (first.split("\t")[0] ?? null) : null;
}

/** "Has unpublished work": uncommitted changes, or commits the remote branch `target` lacks. Fails closed if the remote cannot be read. */
export async function hasUnpublishedWork(paths: GitLayerPaths, worktreePath: string, target: string, credentials?: GitCredentialProvider): Promise<UnpublishedWork> {
	const info = await resolveWorktree(paths, worktreePath);
	if (!info) throw new GitLayerError("WorktreeMismatch", "worktree does not exist");
	if (!info.branch) throw new GitLayerError("WorktreeMismatch", "worktree has a detached HEAD");
	const uncommitted = await status(paths, info.path);
	const head = (await wtGit(paths, info.path, ["rev-parse", "HEAD"])).stdout.trim();
	const base = await storedBase(paths, info.branch);
	const cred = await credentialForRemote(paths, target, credentials);
	const remoteHead = await remoteBranchHead(paths, target, info.branch, cred);
	let unpublishedCommits: boolean;
	if (remoteHead === head) unpublishedCommits = false;
	else if (remoteHead && (await isAncestor(paths, head, remoteHead))) unpublishedCommits = false;
	else if (!remoteHead && base === head) unpublishedCommits = false;
	else unpublishedCommits = true;
	return { branch: info.branch, uncommitted, unpublishedCommits, remoteHead };
}

/** The URL the worker was configured with for `target`; a name it was not configured with is refused. */
function remoteUrl(paths: GitLayerPaths, target: string): string {
	validateRemoteName(target);
	const url = Object.hasOwn(paths.remotes, target) ? paths.remotes[target] : undefined;
	if (url === undefined || url.length === 0) throw new GitLayerError("BadInput", `remote ${target} is not configured for the worker`);
	return url;
}

async function credentialForRemote(paths: GitLayerPaths, target: string, provider?: GitCredentialProvider): Promise<GitCredential | null> {
	const url = remoteUrl(paths, target);
	return provider ? provider.credentialFor(url) : null;
}

export interface PublishResult {
	readonly branch: string;
	readonly target: string;
	readonly remoteHead: string;
	/** True when the remote branch did not exist before this call (matches the contract's `created`). */
	readonly created: boolean;
	/** False when the remote already held this commit (a repeated call). */
	readonly pushed: boolean;
}

/**
 * Pushes the task branch to `target` (a configured remote name), never forced. Key `${branch}@${target}`: the remote
 * branch is looked up first; if it already equals the local head nothing is pushed. A remote branch that is not an
 * ancestor of the local head is refused (`PublishFailed`), as a force would be the only way through. The push runs
 * with the worker's own credential from `credentials`; nothing of it reaches an agent environment.
 * Pull request creation is outside this layer.
 */
export async function publishBranch(
	paths: GitLayerPaths,
	req: { worktreePath: string; branch: string; target: string },
	credentials?: GitCredentialProvider,
): Promise<PublishResult> {
	if ("force" in req || "forceWithLease" in req) throw new GitLayerError("ForbiddenGitOperation", "force push is never allowed");
	validateBranch(req.branch);
	validateRemoteName(req.target);
	const info = await resolveWorktree(paths, req.worktreePath);
	if (!info) throw new GitLayerError("WorktreeMismatch", "worktree does not exist");
	if (info.branch !== req.branch) throw new GitLayerError("WorktreeMismatch", `worktree is on ${info.branch ?? "a detached HEAD"}, not ${req.branch}`);
	const head = (await wtGit(paths, info.path, ["rev-parse", "HEAD"])).stdout.trim();
	const cred = await credentialForRemote(paths, req.target, credentials);
	const before = await lookupRemote(paths, req.target, req.branch, cred);
	if (before === head) return { branch: req.branch, target: req.target, remoteHead: head, created: false, pushed: false };
	if (before !== null && !(await isAncestor(paths, before, head))) {
		throw new GitLayerError("PublishFailed", `remote ${req.target}/${req.branch} is not an ancestor of the local branch; refusing without force`, { remoteHead: before });
	}
	try {
		// The commit goes by its id, from the shell repository (runRemoteGit): the push reads no config of the repository.
		await runRemoteGit(["push", "--porcelain", "--", remoteUrl(paths, req.target), `${head}:refs/heads/${req.branch}`], { policy: paths, credential: cred });
	} catch (e) {
		if (e instanceof GitLayerError && e.code === "GitFailed") throw new GitLayerError("PublishFailed", e.message);
		throw e;
	}
	return { branch: req.branch, target: req.target, remoteHead: head, created: before === null, pushed: true };
}

async function lookupRemote(paths: GitLayerPaths, target: string, branch: string, cred: GitCredential | null): Promise<string | null> {
	try {
		return await remoteBranchHead(paths, target, branch, cred);
	} catch (e) {
		if (e instanceof GitLayerError && e.code === "GitFailed") throw new GitLayerError("PublishFailed", e.message);
		throw e;
	}
}

export interface CleanupResult {
	readonly status: "removed";
}

/**
 * Removes the worktree (never the branch). Refuses with `UnpublishedWork` (non-retryable) when it holds uncommitted
 * changes or commits the remote lacks; a missing worktree counts as already removed (idempotent).
 */
export async function cleanupWorktree(paths: GitLayerPaths, worktreePath: string, target: string, credentials?: GitCredentialProvider): Promise<CleanupResult> {
	const info = await resolveWorktree(paths, worktreePath);
	if (!info) {
		await pruneOwnedRegistrations(paths);
		return { status: "removed" };
	}
	const work = await hasUnpublishedWork(paths, worktreePath, target, credentials);
	if (work.uncommitted.length > 0 || work.unpublishedCommits) {
		throw new GitLayerError("UnpublishedWork", `worktree holds unpublished work (${work.uncommitted.length} uncommitted entries, unpublished commits: ${work.unpublishedCommits})`, {
			uncommitted: work.uncommitted,
			unpublishedCommits: work.unpublishedCommits,
		});
	}
	await removeOwnedWorktree(paths, info);
	return { status: "removed" };
}

/**
 * The one place that asks Git to remove a worktree directory, and only one the worker made: the identity recorded in the
 * repository's config at creation is re-read from the path now, and a path that holds anything else (another directory put
 * there since, or a worktree the worker did not create) is refused and left. Git itself refuses a directory with modified
 * or untracked files (no force flag, which the hardening layer also refuses). Residual window between this check and Git's
 * own removal: deploy/owned.ts, threat T8.
 */
async function removeOwnedWorktree(paths: GitLayerPaths, info: { path: string; branch: string | null }): Promise<void> {
	const token = info.branch === null ? null : await storedOwner(paths, info.branch);
	if (token === null) throw new GitLayerError("WorktreeMismatch", `worktree ${info.path} has no recorded identity: the worker did not create it, so it is not removed`);
	if ((await OwnedDir.reclaim(info.path, token)) === undefined) {
		throw new GitLayerError("WorktreeMismatch", `worktree ${info.path} is not the directory the worker created (its identity changed): not removed`);
	}
	await repoGit(paths, ["worktree", "remove", "--", info.path]);
}

/**
 * Drops Git's records of worktrees whose directory is gone. `git worktree prune` takes every such record of the repository,
 * so it runs only when every one of them is a worktree the worker recorded the creation of (its branch has an identity in
 * the config) inside its own worktrees root; one record of anyone else and nothing is pruned.
 */
async function pruneOwnedRegistrations(paths: GitLayerPaths): Promise<void> {
	const stale = await prunableWorktrees(paths);
	if (stale.length === 0) return;
	for (const entry of stale) {
		const inside = path.relative(paths.worktreesRoot, entry.path);
		const ours = entry.branch !== null && inside !== "" && !inside.startsWith("..") && !path.isAbsolute(inside) && (await storedOwner(paths, entry.branch)) !== null;
		if (!ours) return;
	}
	await repoGit(paths, ["worktree", "prune"]);
}
