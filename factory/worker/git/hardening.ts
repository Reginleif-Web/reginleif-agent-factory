/**
 * Hardened Git invocation (`git-hardening`, T18) and path validation (`path-escape`, T7/T16) for the machine worker.
 *
 * Every Git call of the worker goes through `runGit`: no shell, arguments as an array, an allowlisted environment (the
 * worker's own secrets never leak into Git or onward), no user/system config, no hooks, no pager, no prompts.
 *
 * Agent-writable Git config (T18). Principle: nothing an agent can write may make the worker's Git run a program. The
 * agent's worktree shares `.git/config` (and may carry `config.worktree`, `.gitattributes`, `.git/info/attributes`) with
 * the repository, and the worker runs Git there later with its own credential. Git has dozens of keys that name a program
 * (`filter.*`, `diff.*.textconv`, `core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, `credential.helper`,
 * `url.*.insteadOf` with `ext::`, `include.path`, `alias.*`, `gpg.*.program`, ...), so a list of overrides cannot close
 * the class. One mechanism does: before EVERY Git invocation `runGit` reads the effective repository-local and worktree
 * config (`--show-origin --no-includes`) and refuses (`UnsafeGitConfig`, non-retryable, naming the key) unless every key
 * is on a small allowlist of what the factory itself writes (`configKeyAllowed`). Includes are refused, not followed.
 * It also checks that the Git directory in use is the registered repository's (a `.git` pointer or `commondir` redirected
 * by an agent is refused), and that the push and the credential lookup use the URL the worker was configured with
 * (`GitPolicy.remotes`), never the repository's `remote.*.url`. Attributes cannot run a program without a config key
 * naming one, so with the allowlist enforced and the user/system config off they are inert; system and global attributes
 * files are switched off as well. The hardening flags below stay as a second layer.
 *
 * The check runs at invocation, and the repository's shared config, hooks folder and attributes belong to every worktree of
 * it: an agent that is alive in task A's worktree can rewrite them after the check and before the call of task B, however
 * the gate (worker/git-gate.ts) treats B's own worktree. So the check is not what keeps the call safe; the invocation is:
 *   - every call carries the command-line settings of every key that runs a program (`INERT_GIT_CONFIG`, last scope Git
 *     reads), the attributes that would select a driver are pinned to an empty tree (`attributesPin`), and every `diff`
 *     the worker makes passes `--no-ext-diff --no-textconv`; aliases never shadow a built-in command;
 *   - a call that touches the network or carries a secret (`push`, `ls-remote`) goes through `runRemoteGit`, which reads NO
 *     repository config at all: it runs in a shell repository only the worker writes (`sealedShell`), with the objects of
 *     the repository as alternates, so a redirected URL, proxy, helper, hook or SSH command of the repository never applies,
 *     and `runGit` refuses those subcommands outright;
 *   - the secret exists only in the environment of that one child.
 * What no command-line setting can cover is a driver named in `$GIT_DIR/info/attributes` (shared, in the repository's own
 * `.git`, outside every agent's writable roots) together with a `filter.*` key: it would run with the worker's rights but
 * with no secret in its environment (security.md T18 names it).
 */
import { spawnHidden as spawn } from "../../process-hygiene/hidden-process.ts";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { attributesPin, inertGitArgs, type ObjectFormat } from "../../lib/git-inert.ts";
import { errorTail } from "../../lib/process-output.ts";
import { type LockMode, withRepository } from "./repo-lock.ts";

/**
 * Error codes of the Git layer. `retry` is the class of temporal.md "Retry classes" the activity layer maps to:
 * `invalid` (non-retryable, activity kind `ValidationError`), `external` (activity kind `PublishFailed`),
 * `infra` (retried by Temporal). These must match `ERROR_CLASS_OF` in the machine-activities contract.
 */
export type GitErrorCode =
	| "PathEscape"
	| "BadInput"
	| "RepoMissing"
	| "WorktreeMissing"
	| "RemoteMissing"
	| "WorktreeMismatch"
	| "UnpublishedWork"
	| "ForbiddenGitOperation"
	| "UnsafeGitConfig"
	| "PublishFailed"
	| "GitFailed";

const RETRY_OF: Record<GitErrorCode, "invalid" | "external" | "infra"> = {
	PathEscape: "invalid",
	BadInput: "invalid",
	// A missing or unreadable state of the machine (repository, worktree, commit gone) is not the task's fault: it is retried and ends
	// the task BLOCKED, never FAILED. Only a wrong argument or a refused request is `invalid`.
	RepoMissing: "infra",
	WorktreeMissing: "infra",
	// A remote the machine settings do not name (the repository's defaultTarget is a server setting, the remotes a machine one).
	RemoteMissing: "infra",
	WorktreeMismatch: "invalid",
	UnpublishedWork: "invalid",
	ForbiddenGitOperation: "invalid",
	UnsafeGitConfig: "invalid",
	PublishFailed: "external",
	GitFailed: "infra",
};

export class GitLayerError extends Error {
	readonly code: GitErrorCode;
	readonly retry: "invalid" | "external" | "infra";
	/** Structured facts (for example which unpublished work blocked a cleanup). */
	readonly details: Readonly<Record<string, unknown>>;
	constructor(code: GitErrorCode, message: string, details: Record<string, unknown> = {}) {
		super(message);
		this.name = "GitLayerError";
		this.code = code;
		this.retry = RETRY_OF[code];
		this.details = details;
	}
}

/** Names of the worker's own credential variables; set only on the single push process, never on anything else. */
export const CREDENTIAL_ENV_USER = "WORKER_GIT_USERNAME";
export const CREDENTIAL_ENV_SECRET = "WORKER_GIT_PASSWORD";

const PASSTHROUGH_ENV = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "SystemDrive", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR"];

export interface GitCredential {
	readonly username: string;
	readonly secret: string;
}

/** Environment of every Git child: an allowlist of the base environment plus fixed hardening. Never the caller's secrets. */
export function hardenedEnv(credential: GitCredential | null = null, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const name of PASSTHROUGH_ENV) {
		const value = base[name];
		if (value !== undefined) env[name] = value;
	}
	Object.assign(env, {
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_ATTR_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ASKPASS: "",
		SSH_ASKPASS: "",
		GIT_PAGER: "cat",
		PAGER: "cat",
		GIT_EDITOR: "true",
		GIT_OPTIONAL_LOCKS: "0",
		GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
		LC_ALL: "C",
	});
	// Config entries through the environment cannot be shadowed by a repository's own config.
	const entries: [string, string][] = [["credential.helper", ""]];
	if (credential) {
		env[CREDENTIAL_ENV_USER] = credential.username;
		env[CREDENTIAL_ENV_SECRET] = credential.secret;
		entries.push([
			"credential.helper",
			`!f() { test "$1" = get && echo "username=$${CREDENTIAL_ENV_USER}" && echo "password=$${CREDENTIAL_ENV_SECRET}"; }; f`,
		]);
	}
	env.GIT_CONFIG_COUNT = String(entries.length);
	entries.forEach(([key, value], i) => {
		env[`GIT_CONFIG_KEY_${i}`] = key;
		env[`GIT_CONFIG_VALUE_${i}`] = value;
	});
	return env;
}

/** `-c` overrides that no repository config can undo (lib/git-inert.ts holds the one list). */
function hardeningFlags(safeDirectories: readonly string[]): string[] {
	const flags = ["--literal-pathspecs", ...inertGitArgs()];
	for (const dir of safeDirectories) flags.push("-c", `safe.directory=${dir.replaceAll("\\", "/")}`);
	return flags;
}

/**
 * The worker never resets hard, deletes a branch or force-pushes (agent-adapters.md "Worktrees"). Checked on the argument
 * array before every spawn, so no caller can reach those operations even by passing the flags through.
 */
export function assertAllowedGit(args: readonly string[]): void {
	const sub = args.find((a) => !a.startsWith("-"));
	const refuse = (what: string): never => {
		throw new GitLayerError("ForbiddenGitOperation", `git ${what} is never run by the worker`, { args: [...args] });
	};
	if (sub === "reset" && args.some((a) => a === "--hard" || a === "--merge" || a === "--keep")) refuse("reset --hard");
	if (sub === "branch" && args.some((a) => /^-(?:[a-zA-Z]*[dD][a-zA-Z]*)$/.test(a) || a === "--delete" || a === "-M" || a === "--force")) refuse("branch delete or force");
	if (sub === "update-ref" && args.includes("-d")) refuse("update-ref -d");
	if (sub === "clean") refuse("clean");
	if (sub === "push") {
		for (const a of args) {
			if (a === "--force" || a === "--force-with-lease" || a.startsWith("--force-with-lease=") || a === "--force-if-includes" || a === "--mirror" || a === "--delete" || a === "--prune") refuse("push --force");
			if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) && !a.startsWith("--")) refuse("push -f");
			if (a.startsWith("+") || a.startsWith(":") || a.includes(":+") || /^:/.test(a)) refuse("push with a forcing or deleting refspec");
		}
	}
	if (sub === "worktree" && args.includes("remove") && args.some((a) => a === "--force" || a === "-f" || a === "-ff")) refuse("worktree remove --force");
}

/** What the worker itself configured: the registered repository and the URL of every remote it may talk to. */
export interface GitPolicy {
	/** The registered project repository (its top-level directory). */
	readonly repoRoot: string;
	/** Remote name -> URL, from the worker's own configuration. The repository's `remote.*.url` is never trusted. */
	readonly remotes: Readonly<Record<string, string>>;
	/** A folder only the worker writes (under its own factory root): where the shell repository of `runRemoteGit` lives. */
	readonly sealRoot: string;
}

export interface RunGitOptions {
	readonly cwd: string;
	/** The repository and remotes the worker is configured with; the config guard is checked against it before every run. */
	readonly policy: GitPolicy;
	/** Exit codes besides 0 that are not errors (for example 1 of `show-ref --verify --quiet`). */
	readonly okCodes?: readonly number[];
	readonly timeoutMs?: number;
	/** Added to the hardened environment of this one call (the author of a commit the worker makes). */
	readonly env?: Readonly<Record<string, string>>;
}

/** Points of a call a test can act at. Production passes none. */
export interface GitSeams {
	/** Runs after the config guard passed and before Git starts: where an agent that is still alive rewrites the shared config. */
	readonly afterCheck?: () => void | Promise<void>;
}

/** Subcommands that reach a remote. They never run through `runGit` (see `runRemoteGit`). */
const NETWORK_SUBCOMMANDS = new Set(["push", "ls-remote", "fetch", "pull", "clone", "send-pack", "fetch-pack", "submodule"]);

export const subcommandOf = (args: readonly string[]): string | undefined => args.find((a) => !a.startsWith("-"));

/** Subcommands that only read (with `GIT_OPTIONAL_LOCKS=0` even `status` takes no index lock). Every other subcommand is a writer until listed here. */
const READ_SUBCOMMANDS = new Set(["rev-parse", "show-ref", "merge-base", "status", "ls-files", "cat-file", "log", "diff"]);

/**
 * `shared` for a call that reads the repository's shared state, `exclusive` for one that may write it (config, refs, the
 * worktree registry). Decided from the arguments alone and defaulting to `exclusive`: a subcommand, or a form of one, that
 * this table does not know as a read takes the exclusive lock (repo-lock.ts), so adding a new kind of call can only cost
 * parallelism, never reintroduce the race. `config` reads only with a getter flag, `worktree` only as `list`, and
 * `symbolic-ref` only with at most the name to read (a second name sets it, `-d` deletes it).
 */
export function gitAccess(args: readonly string[]): LockMode {
	const sub = subcommandOf(args);
	if (sub === undefined) return "exclusive";
	const rest = args.slice(args.indexOf(sub) + 1);
	const positional = rest.filter((a) => !a.startsWith("-"));
	if (sub === "config") return rest.some((a) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(a)) ? "shared" : "exclusive";
	if (sub === "worktree") return positional[0] === "list" ? "shared" : "exclusive";
	if (sub === "symbolic-ref") return positional.length <= 1 && !rest.some((a) => a === "-d" || a === "--delete") ? "shared" : "exclusive";
	return READ_SUBCOMMANDS.has(sub) ? "shared" : "exclusive";
}

/** The key of one repository's lock: its real top-level directory, the same for every path that reaches it. */
async function repositoryKey(repoRoot: string): Promise<string> {
	return fs.realpath(repoRoot).catch(() => path.resolve(repoRoot));
}

export interface GitResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

const MAX_OUTPUT = 64 * 1024 * 1024;

/** Runs Git with hardening: `git <flags> <args>`, no shell. Throws GitLayerError(GitFailed) on a not-ok exit code. */
export async function runGit(args: readonly string[], opts: RunGitOptions, seams: GitSeams = {}): Promise<GitResult> {
	assertAllowedGit(args);
	return execGit(args, opts, seams);
}

/**
 * What a worker call that failed half way takes back of what it made itself in this same call: the worktree it had `worktree add` make
 * and the branch it had `-b` create. These are the only two ways the worker ever force-removes or deletes, and neither is `runGit`'s to
 * run (`assertAllowedGit` refuses `worktree remove --force` and branch deletion outright). Each is bound to what the caller made:
 *   - `remove-worktree`: only a path inside `within` (the worktrees root), never the repository itself;
 *   - `delete-branch`: only while the branch still is at `expected`, the commit the call created it at (`update-ref -d` with the old
 *     value checks it atomically), so a branch that moved on, or one the call did not create, is never deleted.
 */
export type Rollback =
	| { readonly kind: "remove-worktree"; readonly path: string; readonly within: string }
	| { readonly kind: "delete-branch"; readonly branch: string; readonly expected: string };

/** One rollback step under the same hardening, config guard and repository lock as every other Git call of the worker. */
export async function runRollbackGit(step: Rollback, opts: RunGitOptions): Promise<GitResult> {
	if (step.kind === "remove-worktree") {
		const target = path.resolve(step.path);
		const rel = path.relative(path.resolve(step.within), target);
		if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new GitLayerError("PathEscape", "a rollback removes only a worktree inside the worktrees root");
		return execGit(["worktree", "remove", "--force", "--", target], opts, {});
	}
	// An all-zero id is no commit: `update-ref -d` takes it as "no check of the old value" and deletes the branch wherever it is.
	if (!FULL_HASH.test(step.expected) || /^0+$/u.test(step.expected)) throw new GitLayerError("BadInput", "a branch is rolled back at a full commit id");
	return execGit(["update-ref", "-d", `refs/heads/${validateBranch(step.branch)}`, step.expected], opts, {});
}

async function execGit(args: readonly string[], opts: RunGitOptions, seams: GitSeams): Promise<GitResult> {
	for (const a of args) if (a.includes("\0")) throw new GitLayerError("BadInput", "NUL in a Git argument");
	const sub = subcommandOf(args);
	if (sub !== undefined && NETWORK_SUBCOMMANDS.has(sub)) {
		throw new GitLayerError("ForbiddenGitOperation", `git ${sub} reaches a remote: it runs through runRemoteGit, never under the repository's config`, { args: [...args] });
	}
	const cwd = path.resolve(opts.cwd);
	const safe = [cwd, opts.policy.repoRoot];
	// The whole call, the config guard's reads included, runs under the repository's lock (repo-lock.ts): a call that may write shared state
	// alone, the others together. The lock is taken here and nowhere else, so no caller can run Git on the repository without it.
	return withRepository(await repositoryKey(opts.policy.repoRoot), gitAccess(args), async () => {
		const format = await assertConfigSafe(cwd, opts.policy, safe);
		await seams.afterCheck?.();
		const result = await spawnGit(args, cwd, safe, { env: { ...opts.env, ...attributesPin(format) }, timeoutMs: opts.timeoutMs });
		if (result.code !== 0 && !(opts.okCodes ?? []).includes(result.code)) {
			throw new GitLayerError("GitFailed", `git ${args.slice(0, 2).join(" ")} failed (${result.code}): ${errorTail(result.stderr)}`, { code: result.code });
		}
		return result;
	}, args);
}

// ---- agent-writable config guard ---------------------------------------------------------------------------------

const fwd = (p: string): string => p.replaceAll("\\", "/");
const FULL_HASH = /^[0-9a-f]{40,64}$/;

/** Keys without a subsection that the factory (or `git init`) writes into a repository's own config. */
const PLAIN_KEYS = new Set([
	"core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates", "core.symlinks", "core.ignorecase",
	"core.precomposeunicode", "core.autocrlf", "core.eol", "core.safecrlf", "core.longpaths",
	"user.name", "user.email",
	"extensions.objectformat", "extensions.refstorage",
]);

/**
 * Is this config entry something the factory itself writes? The single source of truth of the guard: a key not named
 * here is refused whatever it does, so a Git feature that names a program cannot slip through by being unknown.
 */
export function configKeyAllowed(key: string, value: string, policy: GitPolicy): boolean {
	const first = key.indexOf(".");
	const last = key.lastIndexOf(".");
	if (first < 0) return false;
	if (first === last) return PLAIN_KEYS.has(key);
	const section = key.slice(0, first);
	const sub = key.slice(first + 1, last);
	const name = key.slice(last + 1);
	if (sub.length === 0) return false;
	// The identity of the directory the worker made for a detached (read-only) worktree, which has no branch to hang it on.
	if (section === "factoryworktree") return name === "owner" && /^\d+:\d+:-?\d+$/.test(value);
	if (section === "remote") {
		const url = Object.hasOwn(policy.remotes, sub) ? policy.remotes[sub] : undefined;
		if (url === undefined) return false;
		if (name === "url") return fwd(value) === fwd(url);
		if (name === "fetch") return value === `+refs/heads/*:refs/remotes/${sub}/*`;
		return false;
	}
	if (section === "branch") {
		if (name === "factorybase") return FULL_HASH.test(value);
		if (name === "factoryworktree") return /^\d+:\d+:-?\d+$/.test(value);
		if (name === "remote") return Object.hasOwn(policy.remotes, value);
		if (name === "merge") return /^refs\/heads\/[^\s]+$/.test(value);
	}
	return false;
}

/** Parses `git config --list --show-origin --no-includes -z` into [origin, key, value] triples. */
function parseConfigList(stdout: string): { origin: string; key: string; value: string }[] {
	const fields = stdout.split("\0");
	const out: { origin: string; key: string; value: string }[] = [];
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const origin = fields[i] as string;
		const kv = fields[i + 1] as string;
		const nl = kv.indexOf("\n");
		out.push({ origin, key: nl < 0 ? kv : kv.slice(0, nl), value: nl < 0 ? "" : kv.slice(nl + 1) });
	}
	return out;
}

/**
 * Refuses to run Git when the repository in use is not the registered one, or its effective repository-local /
 * worktree config holds any key the factory did not write. The two guard commands run with the hardening flags and
 * read config only; neither runs a program a config key names. Returns the object format of the repository (it names the
 * empty tree that `attributesPin` needs).
 */
async function assertConfigSafe(cwd: string, policy: GitPolicy, safe: readonly string[]): Promise<ObjectFormat> {
	const common = await spawnGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd, safe, { timeoutMs: 30_000 });
	if (common.code !== 0) throw new GitLayerError("RepoMissing", `not a Git repository: ${cwd}`);
	const dotGit = path.join(policy.repoRoot, ".git");
	const isDir = await fs.lstat(dotGit).then((s) => s.isDirectory(), () => false);
	if (!isDir) throw new GitLayerError("RepoMissing", "repoRoot must be the repository top-level directory");
	const [inUse, registered] = await Promise.all([fs.realpath(common.stdout.trim()), fs.realpath(dotGit)]);
	if (path.relative(registered, inUse) !== "") {
		throw new GitLayerError("UnsafeGitConfig", `git directory ${fwd(inUse)} is not the registered repository's (.git redirected)`, { key: ".git", origin: cwd });
	}
	const list = await spawnGit(["config", "--list", "--show-origin", "--no-includes", "-z"], cwd, safe, { timeoutMs: 30_000 });
	if (list.code !== 0) throw new GitLayerError("GitFailed", `git config failed (${list.code}): ${errorTail(list.stderr)}`, { code: list.code });
	let format: ObjectFormat = "sha1";
	for (const { origin, key, value } of parseConfigList(list.stdout)) {
		if (!origin.startsWith("file:")) continue; // command line: the worker's own -c and GIT_CONFIG_* entries
		if (!configKeyAllowed(key, value, policy)) {
			throw new GitLayerError("UnsafeGitConfig", `agent-writable git config key "${key}" is not allowed (${origin})`, { key, origin });
		}
		if (key === "extensions.objectformat" && value === "sha256") format = "sha256";
	}
	return format;
}

interface SpawnOptions {
	/** Added to the hardened environment (the attribute pin; for a remote call also the object source and the Git directory). */
	readonly env?: Readonly<Record<string, string>>;
	/** The push credential: only `runRemoteGit` passes it, so only that one child ever has it. */
	readonly credential?: GitCredential | null;
	readonly timeoutMs?: number;
}

/** One hardened Git child: flags, allowlisted environment, no shell. No config guard (the guard itself uses it). */
async function spawnGit(args: readonly string[], cwd: string, safeDirectories: readonly string[], options: SpawnOptions = {}): Promise<GitResult> {
	const { timeoutMs } = options;
	const full = [...hardeningFlags(safeDirectories), ...args];
	const env = { ...hardenedEnv(options.credential ?? null), ...options.env };
	return await new Promise<GitResult>((resolve, reject) => {
		const child = spawn("git", full, { cwd, env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let size = 0;
		const timer = setTimeout(() => child.kill(), timeoutMs ?? 120_000);
		child.stdout.on("data", (d: Buffer) => {
			size += d.length;
			if (size > MAX_OUTPUT) child.kill();
			out.push(d);
		});
		child.stderr.on("data", (d: Buffer) => err.push(d));
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(new GitLayerError("GitFailed", `cannot run git: ${e.message}`));
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
		});
	});
}

// ---- calls that reach a remote -----------------------------------------------------------------------------------

const SHELL_CONFIG = "[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = true\n";
const SHELL_HEAD = "ref: refs/heads/main\n";

/**
 * The shell repository of the remote calls: an empty bare repository only the worker writes, under its own folder. Its
 * config is exactly `SHELL_CONFIG`, it has no hooks folder and no attributes, and it holds no objects (a push reads the
 * repository's objects as alternates, `GIT_ALTERNATE_OBJECT_DIRECTORIES`). Made on first use; the two files are compared
 * with what they must hold on every use and written again when they differ.
 */
async function sealedShell(sealRoot: string): Promise<string> {
	const shell = path.resolve(sealRoot, "git-shell.git");
	for (const sub of ["objects/info", "objects/pack", "refs/heads", "refs/tags"]) await fs.mkdir(path.join(shell, sub), { recursive: true });
	const ensure = async (name: string, text: string): Promise<void> => {
		const file = path.join(shell, name);
		const now = await fs.readFile(file, "utf8").catch(() => null);
		if (now !== text) await fs.writeFile(file, text);
	};
	await ensure("config", SHELL_CONFIG);
	await ensure("HEAD", SHELL_HEAD);
	return shell;
}

export interface RemoteGitOptions {
	/** The repository and the folder of the shell repository. The repository's own config is never read. */
	readonly policy: GitPolicy;
	/** The worker's own credential for this remote; the only place it ever reaches a Git child. */
	readonly credential?: GitCredential | null;
	readonly okCodes?: readonly number[];
	readonly timeoutMs?: number;
}

/**
 * `push` and `ls-remote` to a URL the worker was configured with. They run in the shell repository (`sealedShell`), not in
 * the repository or a worktree: Git reads no config of the repository, so a `url.*.insteadOf`, `http.*` proxy, helper,
 * `core.sshCommand`, hook or `remote.*` key an agent wrote cannot steer the call, whatever the time of its write, and the
 * credential in this child's environment cannot reach anything but the URL named in the arguments. A push names the commit
 * by its id (`<sha>:refs/heads/<branch>`), so no local ref is needed.
 */
export async function runRemoteGit(args: readonly string[], opts: RemoteGitOptions): Promise<GitResult> {
	const sub = subcommandOf(args);
	if (sub !== "push" && sub !== "ls-remote" && sub !== "fetch") throw new GitLayerError("ForbiddenGitOperation", `git ${String(sub)} is not a remote call of the worker`, { args: [...args] });
	// A push and a lookup only read the repository's objects (alternates). A fetch is the one call that brings new objects: they are written
	// into the repository's own object store (below), so the commit it fetched can be named by a ref of the repository afterwards.
	return inShell(args, opts, sub === "fetch" ? "write" : "read");
}

/** Local calls of the base check (`checkBaseMerge`): they read the repository's objects and the shell's refs, and write nothing to a worktree, an index or a branch. */
const SHELL_SUBCOMMANDS = new Set(["merge-tree", "rev-parse"]);

/**
 * `merge-tree` and `rev-parse` in the shell repository (see `runRemoteGit`), over the repository's objects: the in-memory merge of the base
 * check. No credential, no network, no repository config; the attributes are pinned to an empty tree so that nothing an agent wrote into a
 * `.gitattributes` of its branch selects a merge driver (a driver needs a `merge.*` key, which the shell has none of). The trees a merge
 * writes are new objects only, unreachable from any ref. Any other subcommand is refused.
 */
export async function runShellGit(args: readonly string[], opts: { readonly policy: GitPolicy; readonly okCodes?: readonly number[]; readonly timeoutMs?: number }): Promise<GitResult> {
	const sub = subcommandOf(args);
	if (sub === undefined || !SHELL_SUBCOMMANDS.has(sub)) throw new GitLayerError("ForbiddenGitOperation", `git ${String(sub)} is not a shell call of the worker`, { args: [...args] });
	return inShell(args, opts, "write", attributesPin("sha1"));
}

/**
 * One Git child in the shell repository. `objects`: `read` lets the repository's objects be read as alternates (new objects land in the
 * shell, which is only a stand-in), `write` makes the repository's object store the one the call reads and writes.
 */
async function inShell(args: readonly string[], opts: RemoteGitOptions, objects: "read" | "write", extraEnv: Readonly<Record<string, string>> = {}): Promise<GitResult> {
	assertAllowedGit(args);
	for (const a of args) if (a.includes("\0")) throw new GitLayerError("BadInput", "NUL in a Git argument");
	const dotGit = path.join(opts.policy.repoRoot, ".git");
	if (!(await fs.lstat(dotGit).then((s) => s.isDirectory(), () => false))) throw new GitLayerError("RepoMissing", "repoRoot must be the repository top-level directory");
	const shell = await sealedShell(opts.policy.sealRoot);
	const objectsDir = path.join(await fs.realpath(dotGit), "objects");
	const env = {
		GIT_DIR: shell, GIT_NO_REPLACE_OBJECTS: "1", ...extraEnv,
		...(objects === "read" ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: objectsDir } : { GIT_OBJECT_DIRECTORY: objectsDir }),
	};
	const result = await spawnGit(args, shell, [shell], { env, credential: opts.credential ?? null, timeoutMs: opts.timeoutMs });
	if (result.code !== 0 && !(opts.okCodes ?? []).includes(result.code)) {
		throw new GitLayerError("GitFailed", `git ${args.slice(0, 2).join(" ")} failed (${result.code}): ${errorTail(result.stderr)}`, { code: result.code });
	}
	return result;
}

// ---- path validation -------------------------------------------------------------------------------------------

function isInside(root: string, candidate: string): boolean {
	const rel = path.relative(root, candidate);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Resolves `candidate` (relative to `root`, or absolute) and returns the real path, provided it stays inside `root`:
 * `..` climbs, absolute paths elsewhere, symlinks, junctions and dangling links all throw `PathEscape`. The deepest
 * existing ancestor is resolved with realpath, so a link anywhere along the path is followed before the check.
 */
export async function resolveInside(root: string, candidate: string): Promise<string> {
	if (typeof candidate !== "string" || candidate.length === 0 || candidate.includes("\0")) {
		throw new GitLayerError("PathEscape", "empty or invalid path");
	}
	const realRoot = await fs.realpath(root);
	const abs = path.resolve(realRoot, candidate);
	const lexicalOk = isInside(realRoot, abs) || isInside(path.resolve(root), abs);
	if (!lexicalOk) throw new GitLayerError("PathEscape", `path leaves ${root}`, { candidate });
	let probe = abs;
	let real: string;
	for (;;) {
		try {
			real = await fs.realpath(probe);
			break;
		} catch {
			const dangling = await fs.lstat(probe).then(() => true, () => false);
			if (dangling) throw new GitLayerError("PathEscape", "dangling link in path", { candidate });
			const parent = path.dirname(probe);
			if (parent === probe) throw new GitLayerError("PathEscape", "no existing ancestor", { candidate });
			probe = parent;
		}
	}
	const final = path.join(real, path.relative(probe, abs));
	if (!isInside(realRoot, final)) throw new GitLayerError("PathEscape", `path resolves outside ${root}`, { candidate });
	return final;
}

/** The same check for a path an activity input names (CleanupWorkspace.worktreePath, InspectWorkspace.worktreePath). */
export const assertInside = resolveInside;

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export function validateKey(key: string): string {
	if (!KEY_RE.test(key) || key.endsWith(".") || key.includes("..")) throw new GitLayerError("BadInput", `invalid key: ${key}`);
	return key;
}

/** Branch names: conservative subset of `git check-ref-format`; never starts with `-`, `+`, `:` or `/`. */
export function validateBranch(branch: string): string {
	if (
		typeof branch !== "string" || !BRANCH_RE.test(branch) || branch.includes("..") || branch.includes("//") ||
		branch.endsWith("/") || branch.endsWith(".") || branch.endsWith(".lock") || branch.split("/").some((p) => p.startsWith(".") || p.endsWith(".lock")) ||
		branch === "HEAD"
	) {
		throw new GitLayerError("BadInput", `invalid branch name: ${String(branch)}`);
	}
	return branch;
}

/** A remote is named, never a URL (a URL or `ext::` command from outside is never pushed to). */
export function validateRemoteName(name: string): string {
	if (typeof name !== "string" || !REMOTE_RE.test(name)) throw new GitLayerError("BadInput", `invalid remote name: ${String(name)}`);
	return name;
}

export function validateRev(rev: string): string {
	if (typeof rev !== "string" || rev.length === 0 || rev.length > 200 || rev.startsWith("-") || /[\s\0~^:?*[\\]/.test(rev) || rev.includes("..")) {
		throw new GitLayerError("BadInput", `invalid revision: ${String(rev)}`);
	}
	return rev;
}
