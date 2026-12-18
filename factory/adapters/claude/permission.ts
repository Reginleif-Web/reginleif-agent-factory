// What the profile of a factory run says of one tool call (governance.md, "Rights": the Claude hook; "A Factory run has no prompt
// to fall back to"). A pure function of the profile file and one tool call: no network, no registry, no clock. Three answers:
//  - `deny`: a guard refuses it, whatever any right says: the role's ceiling, the directories, the protected paths and texts, the
//    network allowlist, Git remotes and configuration, a command that cannot be read completely ("A call the parser cannot read
//    completely does not match"). No grant lifts a guard, so the server is never asked about it;
//  - `allow`: a right of the profile certainly covers it (the profile is never wider than the stored rights);
//  - `unsettled`: no guard refuses it and the profile does not cover it. The one decision point decides it: the server's check of
//    the run (`POST /rights/check`, rights/check.ts), which knows the live grants of every width (permission-hook.ts asks it).
// It never answers "ask": a factory run has no one to ask.
//
// Limits, stated here and in the report: the hook sees the call, not the program. A program the profile allows (`npm`, `node`,
// `git fetch`) can open a socket or read a file the command line does not name. File tools and shell redirects are confined
// to the directories; other path arguments of a shell command are not.
import * as fs from "node:fs";
import * as path from "node:path";

import { allowedByBrief, globCouldBeProtected, isProtectedPath, PROTECTED_PATH_RIGHT, segmentsOf } from "../../lib/protected-paths.ts";
import { hasSecretName, isWriteConfigPath } from "../../lib/secret-names.ts";
import { ROLE_CEILING, type ClaudeProfile } from "./profile.ts";
import { hostAllowed, hostOfReference, hostsInText } from "./network.ts";

export interface HookCall {
	readonly tool_name?: unknown;
	readonly tool_input?: unknown;
	readonly cwd?: unknown;
}

/** What the hook answers Claude Code: never "ask". */
export interface Decision {
	readonly decision: "allow" | "deny";
	readonly reason: string;
}

/** What the profile says of a call: `unsettled` goes to the server's check (see the head of this file). */
export type Verdict = Decision | { readonly decision: "unsettled"; readonly reason: string };

const allow = (reason: string): Verdict => ({ decision: "allow", reason });
const deny = (reason: string): Verdict => ({ decision: "deny", reason });
const unsettled = (reason: string): Verdict => ({ decision: "unsettled", reason });

const WIN = process.platform === "win32";
const norm = (value: string): string => (WIN ? value.toLowerCase() : value);

/** Real path of a path that may not exist yet: the nearest existing ancestor is resolved (links, junctions), the rest is appended. */
export function realish(target: string): string {
	const absolute = path.resolve(target);
	const rest: string[] = [];
	let current = absolute;
	for (;;) {
		try {
			return path.join(fs.realpathSync.native(current), ...rest.reverse());
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return absolute;
			rest.push(path.basename(current));
			current = parent;
		}
	}
}

export function isInside(dir: string, target: string): boolean {
	const relative = path.relative(norm(realish(dir)), norm(realish(target)));
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

const insideAny = (dirs: readonly string[], target: string): boolean => dirs.some((dir) => isInside(dir, target));

/** `Name` or `Name(arg)`. */
function parseRule(rule: string): { name: string; arg: string | null } {
	const match = /^([^(]+)\((.*)\)$/u.exec(rule);
	return match === null ? { name: rule, arg: null } : { name: match[1] ?? rule, arg: match[2] ?? "" };
}

const rulesOf = (rules: readonly string[], tool: string): (string | null)[] => rules.map(parseRule).filter((rule) => rule.name === tool).map((rule) => rule.arg);

export const FILE_TOOLS_READ: ReadonlySet<string> = new Set(["Read", "Glob", "Grep"]);
export const FILE_TOOLS_WRITE: ReadonlySet<string> = new Set(["Edit", "Write", "NotebookEdit"]);

/**
 * THE rule of every write channel (security.md "Agent-authored configuration"): a path an agent never authors, inside its own worktree,
 * is refused whatever tool, redirect or program writes it. The list is lib/protected-paths.ts (Git internals, the policy folders of the
 * agents, instruction files), shared with the collect step that refuses the same paths in the diff. A right of the brief
 * (`change_protected_path`) lifts it for the path it names. Returns the reason, or null when the target is not protected (or is not in
 * a directory this run may write at all: the confinement judges that).
 */
export function protectedWriteReason(profile: ClaudeProfile, target: string): string | null {
	const root = profile.writeDirs.find((dir) => isInside(dir, target));
	if (root === undefined) return null;
	const relative = path.relative(norm(realish(root)), norm(realish(target)));
	const lifted = profile.rights.filter((right) => right.action.toLowerCase() === PROTECTED_PATH_RIGHT).map((right) => right.target);
	return isProtectedPath(relative) && !allowedByBrief(relative, lifted) ? "a write into Git internals, agent policy files or instruction files" : null;
}

/**
 * THE rule of a link (governance.md "The width of a grant": a secret inside the worktree is never covered by a wide grant). The server judges
 * a call by the text of its path, and by the real path only where it sees the worktree on its own file system; here the real path is always
 * known. A path that is not a secret (or, for a write, configuration) by its own name but whose real path is, through a link or a junction
 * inside the worktree (`notes.txt` -> `.env`, `docs` -> `.github`), is refused: no right is asked about it, because the name a person sees
 * in the request is not what the call reads or writes. A path that names the secret itself is not decided here (the server's check never
 * covers it by a wide grant). The names are lib/secret-names.ts, the list of the server's check. `dirs` are the directories the call may reach
 * (the profile's `readDirs` or `writeDirs`); the names are judged below the one that holds the path, never above it.
 */
export function linkedSecretReason(dirs: readonly string[], target: string, writes: boolean): string | null {
	const written = path.resolve(target);
	const real = realish(written);
	if (norm(real) === norm(written)) return null;
	const dir = dirs.find((candidate) => isInside(candidate, written));
	if (dir === undefined) return null;
	const below = (root: string, full: string): string[] | null => {
		const relative = path.relative(norm(root), norm(full));
		return relative.startsWith("..") || path.isAbsolute(relative) ? null : segmentsOf(relative);
	};
	const realRoot = realish(dir);
	const realSegments = below(realRoot, real);
	if (realSegments === null) return null;
	const writtenSegments = below(path.resolve(dir), written) ?? below(realRoot, written) ?? [];
	const problem = (segments: readonly string[]): boolean => hasSecretName(segments) || (writes && isWriteConfigPath(segments));
	if (!problem(realSegments) || problem(writtenSegments)) return null;
	return writes ? "a link to a secret or to configuration that runs code or steers a later run" : "a link to a secret (credentials, keys, Git internals)";
}

const stringOf = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

/** The guards of a file tool first (directories, protected paths); then the profile's tool rule, or the server's check when the profile has none. */
function fileDecision(profile: ClaudeProfile, tool: string, input: Record<string, unknown>, cwd: string, inProfile: boolean): Verdict {
	const covered = (reason: string): Verdict => (inProfile ? allow(reason) : unsettled(`${tool} is not in the profile`));
	const raw = stringOf(input.file_path) ?? stringOf(input.notebook_path) ?? stringOf(input.path);
	const writing = FILE_TOOLS_WRITE.has(tool);
	if (raw === null) {
		// Glob and Grep may omit the folder: they search the working directory, which is the worktree.
		return !writing && tool !== "Read" ? covered(`${tool} searches the worktree`) : deny(`${tool} names no path, so it cannot be checked`);
	}
	const target = path.resolve(cwd, raw);
	if (writing) {
		if (!insideAny(profile.writeDirs, target)) return deny(`${tool} outside the directories this run may change`);
		const protectedReason = protectedWriteReason(profile, target);
		if (protectedReason !== null) return deny(`${tool}: ${protectedReason}`);
		const linkedWrite = linkedSecretReason(profile.writeDirs, target, true);
		if (linkedWrite !== null) return deny(`${tool}: ${linkedWrite}`);
		return covered(`${tool} inside the worktree`);
	}
	if (!insideAny(profile.readDirs, target)) return deny(`${tool} outside the directories this run may read`);
	const linked = linkedSecretReason(profile.readDirs, target, false);
	return linked !== null ? deny(`${tool}: ${linked}`) : covered(`${tool} inside the run's directories`);
}

// ---------------------------------------------------------------- shell commands

interface Segment {
	readonly words: string[];
	/** Targets of `>` and `>>` redirections. */
	readonly redirects: string[];
}

/** Splits a command line into segments and words. Returns null when it cannot be read completely (substitution, here-document, open quote). */
export function parseCommand(command: string): Segment[] | null {
	const segments: Segment[] = [];
	let words: string[] = [];
	let redirects: string[] = [];
	let word = "";
	let started = false;
	let quote: "'" | '"' | null = null;
	let redirectNext = false;
	const endWord = (): void => {
		if (!started) return;
		if (redirectNext) {
			redirects.push(word);
			redirectNext = false;
		} else {
			words.push(word);
		}
		word = "";
		started = false;
	};
	const endSegment = (): void => {
		endWord();
		if (words.length > 0 || redirects.length > 0) segments.push({ words, redirects });
		words = [];
		redirects = [];
		redirectNext = false;
	};
	for (let i = 0; i < command.length; i++) {
		const c = command[i] ?? "";
		const next = command[i + 1] ?? "";
		if (quote === "'") {
			if (c === "'") quote = null;
			else word += c;
			continue;
		}
		if (c === "`" || (c === "$" && next === "(")) return null;
		if (quote === '"') {
			if (c === '"') quote = null;
			else if (c === "\\" && (next === '"' || next === "\\" || next === "$")) {
				word += next;
				i++;
			} else word += c;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			started = true;
			continue;
		}
		if (c === "\\" && !WIN) {
			word += next;
			started = true;
			i++;
			continue;
		}
		if ((c === "<" && (next === "<" || next === "(")) || (c === ">" && next === "(")) return null;
		// A group or a subshell can change the directory the rest of the command runs in: not read completely.
		if (c === "(" || c === ")") return null;
		if (c === "&" && next === ">") continue; // `&>file` is a redirect; the `>` below handles it
		if (c === ">") {
			// A redirect: digits before it are the descriptor, the next word is the target (`2>&1` has none).
			if (!/^\d*$/u.test(word)) endWord();
			word = "";
			started = false;
			if (next === ">") i++;
			if (command[i + 1] === "&") {
				i++;
				while (/[\d-]/u.test(command[i + 1] ?? "")) i++;
				continue;
			}
			redirectNext = true;
			continue;
		}
		if (c === "\n" || c === ";" || c === "|" || c === "&") {
			if ((c === "|" || c === "&") && next === c) i++;
			endSegment();
			continue;
		}
		if (c === " " || c === "\t" || c === "\r") {
			endWord();
			continue;
		}
		word += c;
		started = true;
	}
	if (quote !== null) return null;
	endSegment();
	return segments;
}

const stripName = (value: string): string => path.basename(value.replace(/\\/gu, "/")).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/u, "");

/** Programs that only reach the network or hide what they run: never allowed. */
const NEVER_TOOLS = new Set(["ssh", "scp", "sftp", "nc", "ncat", "netcat", "telnet", "ftp", "rsync", "nslookup", "ping", "tnc", "test-netconnection", "certutil", "bitsadmin", "start-bitstransfer", "eval", "iex", "invoke-expression", "pwsh", "powershell", "wsl"]);
/** Programs allowed only when every host they name is on the allowlist. */
const FETCH_TOOLS = new Set(["curl", "wget", "iwr", "irm", "invoke-webrequest", "invoke-restmethod"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "cmd"]);
const GIT_DENIED = new Set(["push", "remote", "config", "send-pack", "receive-pack", "daemon", "credential", "worktree", "submodule", "filter-branch", "fast-import"]);
const GIT_NETWORK = new Set(["clone", "fetch", "pull", "ls-remote"]);

function gitSubcommand(words: readonly string[]): { sub: string; rest: string[] } | null {
	let i = 1;
	while (i < words.length) {
		const word = words[i] ?? "";
		if (word === "-C" || word === "-c" || word === "--git-dir" || word === "--work-tree" || word === "--namespace") i += 2;
		else if (word.startsWith("-")) i += 1;
		else return { sub: word.toLowerCase(), rest: words.slice(i + 1) };
	}
	return null;
}

/** `FOO=bar cmd args`: the assignments are not the program. */
const withoutAssignments = (words: readonly string[]): string[] => {
	let rest = [...words];
	while (rest.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(rest[0] ?? "")) rest = rest.slice(1);
	return rest;
};

/** Words in front of the program that run it: `sudo rm x` is `rm x`. */
const WRAPPERS = new Set(["{", "!", "command", "builtin", "exec", "nohup", "time", "env", "sudo", "xargs"]);

/** The words of a segment from the program on: assignments and wrappers (with their options) dropped. */
function unwrap(words: readonly string[]): string[] {
	let rest = withoutAssignments(words);
	while (rest.length > 0 && WRAPPERS.has(stripName(rest[0] ?? ""))) {
		rest = withoutAssignments(rest.slice(1));
		while (rest.length > 0 && (rest[0] ?? "").startsWith("-")) rest = rest.slice(1);
	}
	return rest;
}

/** Owner configuration is not a task right. Inspect parsed argv, including RAF's own detached-command bridge. */
export function protectedOwnerCommandReason(words: readonly string[]): string | null {
	let command = withoutAssignments(words);
	while (WRAPPERS.has(stripName(command[0] ?? ""))) {
		const wrapper = stripName(command[0] ?? "");
		command = withoutAssignments(command.slice(1));
		while (command[0]?.startsWith("-")) {
			const option = command[0];
			// These wrappers can turn one string or stdin into a command whose argv this hook never sees.
			if (wrapper === "xargs" || (wrapper === "env" && (option === "-S" || option === "--split-string" || option.startsWith("--split-string=")))) return "a command wrapper hides the owner-command arguments";
			const takesValue = wrapper === "env" ? ["-u", "--unset", "-C", "--chdir"].includes(option)
				: wrapper === "sudo" && ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from"].includes(option);
			command = command.slice(takesValue ? 2 : 1);
		}
		if (wrapper === "xargs") return "a command wrapper hides the owner-command arguments";
		command = withoutAssignments(command);
	}
	while (["raf", "rig"].includes(stripName(command[0] ?? ""))) {
		const args = command.slice(1);
		if (args[0] === "engineer") return args.length === 1 || (args.length === 2 && args[1] === "--json")
			? null : "only the owner may change the chief engineer selection";
		if (args[0] !== "exec" || args[1] !== "start") return null;
		if (!["raf", "rig"].includes(args[2] ?? "") || args[3] !== "--") return "a detached shell hides the owner-command arguments";
		command = [args[2]!, ...args.slice(4)];
	}
	return null;
}

/** Programs whose path arguments are files they write, move, link or delete: each argument goes through the same protected-path rule as an Edit. */
export const WRITE_PROGRAMS: ReadonlySet<string> = new Set([
	"tee", "cp", "mv", "rm", "rmdir", "unlink", "shred", "touch", "mkdir", "mkfifo", "mknod", "ln", "install", "truncate", "dd", "chmod", "chown", "chgrp", "setfacl",
	"sed", "perl", "awk", "gawk", "patch", "rename", "tar", "unzip", "7z", "cpio",
	// cmd.exe programs of a Windows machine
	"copy", "xcopy", "robocopy", "move", "del", "erase", "ren", "rd", "md", "attrib", "icacls",
]);
/** Git subcommands that write the working tree from their path arguments. */
export const GIT_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set(["checkout", "restore", "rm", "mv", "apply", "clean", "am", "switch", "stash", "cherry-pick", "merge", "revert", "rebase"]);

/** The path-like value of a word of a writing program: `of=x` and `--target-directory=x` give `x`; a bare option gives null. */
const pathOfWord = (word: string): string | null => {
	const assigned = /^(?:-{1,2}[\w-]+|[a-z]+)=(.*)$/u.exec(word);
	if (assigned !== null) return assigned[1] ?? null;
	return word.startsWith("-") || word === "" ? null : word;
};

/** The directory the rest of a command line runs in after `cd`/`pushd` with a plain target; unchanged for any other segment. */
function directoryAfter(words: readonly string[], here: string): string {
	const rest = unwrap(words);
	const program = stripName(rest[0] ?? "");
	return (program === "cd" || program === "pushd") && rest[1] !== undefined ? path.resolve(here, rest[1]) : here;
}

/** The arguments of a program that writes files: none may name, or expand to, a protected path (the same rule as an Edit and a redirect). */
function writeArgumentsDecision(profile: ClaudeProfile, args: readonly string[], cwd: string): Verdict | null {
	for (const word of args) {
		const value = pathOfWord(word);
		if (value === null) continue;
		if (/^~|\$[\w{(@*#?!-]/u.test(value)) return deny("a write to a target that cannot be resolved");
		if (globCouldBeProtected(value)) return deny("a write to a target that may expand to a protected path");
		const protectedReason = protectedWriteReason(profile, path.resolve(cwd, value));
		if (protectedReason !== null) return deny(protectedReason);
	}
	return null;
}

/** The guards of one segment of a command line: a refusal, or null when no guard refuses it (whether a right covers it is decided after). */
function segmentDecision(profile: ClaudeProfile, segment: Segment, cwd: string): Verdict | null {
	const ownerReason = protectedOwnerCommandReason(segment.words);
	if (ownerReason !== null) return deny(ownerReason);
	const words = unwrap(segment.words);
	for (const target of segment.redirects) {
		if (/^(?:\/dev\/null|nul|&\d)$/iu.test(target)) continue;
		// A target the shell would expand (home, variables) is not the path it looks like.
		if (/^~|[$%]/u.test(target)) return deny("redirect to a target that cannot be resolved");
		const resolved = path.resolve(cwd, target);
		if (!insideAny(profile.writeDirs, resolved)) return deny("redirect to a file outside the worktree");
		if (globCouldBeProtected(target)) return deny("redirect to a target that may expand to a protected path");
		const protectedReason = protectedWriteReason(profile, resolved);
		if (protectedReason !== null) return deny(`redirect: ${protectedReason}`);
		const linkedRedirect = linkedSecretReason(profile.writeDirs, resolved, true);
		if (linkedRedirect !== null) return deny(`redirect: ${linkedRedirect}`);
	}
	const program = stripName(words[0] ?? "");
	if (program === "") return null;
	if (program === "cd" || program === "pushd" || program === "popd") {
		// The rest of the command line runs in the new directory, so a target that cannot be resolved makes every later path unknown.
		const target = words[1];
		if (target === undefined || /^[-~]|\$\w|\$\{/u.test(target) || globCouldBeProtected(target)) return deny(`${program} to a target that cannot be resolved`);
	}
	if (NEVER_TOOLS.has(program)) return deny(`${program} is never allowed in a factory run`);
	if (SHELLS.has(program) && words.slice(1).some((word) => /^(?:-[a-z]*c[a-z]*|\/[ck])$/iu.test(word))) return deny("a nested shell command cannot be checked");
	if (FETCH_TOOLS.has(program)) {
		const hosts = words.slice(1).map(hostOfReference).filter((host): host is string => host !== null);
		if (hosts.length === 0) return deny(`${program} names no host that can be checked`);
		const outside = hosts.find((host) => !hostAllowed(host, profile.networkHosts));
		if (outside !== undefined) return deny(`host ${outside} is not on the network allowlist`);
	}
	if (WRITE_PROGRAMS.has(program)) {
		const refused = writeArgumentsDecision(profile, words.slice(1), cwd);
		if (refused !== null) return refused;
	}
	// A word that is a link to a secret reads (or, for a writing program, writes) the secret: the same rule as a file tool.
	for (const word of words.slice(1)) {
		const value = pathOfWord(word);
		if (value === null || /[*?[{$~]/u.test(value)) continue;
		const target = path.resolve(cwd, value);
		const linked = linkedSecretReason(profile.readDirs, target, false) ?? (WRITE_PROGRAMS.has(program) ? linkedSecretReason(profile.writeDirs, target, true) : null);
		if (linked !== null) return deny(`${program}: ${linked}`);
	}
	if (program === "git") {
		const git = gitSubcommand(words);
		if (git === null) return null;
		if (GIT_WRITE_SUBCOMMANDS.has(git.sub)) {
			const refused = writeArgumentsDecision(profile, git.rest, cwd);
			if (refused !== null) return refused;
		}
		if (GIT_DENIED.has(git.sub)) return deny(`git ${git.sub} is not allowed: the worker owns remotes, configuration and worktrees`);
		if (git.sub === "reset" && git.rest.includes("--hard")) return deny("git reset --hard is never allowed");
		if (git.sub === "branch" && git.rest.some((word) => /^(?:-[a-zA-Z]*[dD][a-zA-Z]*|--delete)$/u.test(word))) return deny("deleting a branch is never allowed");
		if (GIT_NETWORK.has(git.sub)) {
			const outside = git.rest.map(hostOfReference).find((host) => host !== null && !hostAllowed(host, profile.networkHosts));
			if (outside !== undefined && outside !== null) return deny(`host ${outside} is not on the network allowlist`);
		}
	}
	return null;
}

const normalizeSpaces = (value: string): string => value.replace(/\s+/gu, " ").trim();

/** Every guard of every segment first, so a refused part is refused even when another part is not covered; then the profile's rules. */
function bashDecision(profile: ClaudeProfile, input: Record<string, unknown>, cwd: string): Verdict {
	const command = stringOf(input.command);
	if (command === null) return deny("Bash without a command");
	const slashed = command.replace(/\\/gu, "/").toLowerCase();
	const hit = profile.protectedText.find((fragment) => slashed.includes(fragment.replace(/\\/gu, "/").toLowerCase()));
	if (hit !== undefined) return deny("the command names a protected folder");
	for (const host of hostsInText(command)) if (!hostAllowed(host, profile.networkHosts)) return deny(`host ${host} is not on the network allowlist`);
	const segments = parseCommand(command);
	if (segments === null) return deny("the command cannot be read completely (substitution, here-document or open quote)");
	const bashRules = rulesOf(profile.allowedTools, "Bash");
	let notCovered: string | null = bashRules.length === 0 ? "Bash is not in the profile" : null;
	let here = cwd;
	for (const segment of segments) {
		const refused = segmentDecision(profile, segment, here);
		if (refused !== null) return refused;
		here = directoryAfter(segment.words, here);
		const text = normalizeSpaces(withoutAssignments(segment.words).join(" "));
		for (const rule of rulesOf(profile.disallowedTools, "Bash")) {
			const prefix = rule?.replace(/:\*$/u, "");
			if (prefix !== undefined && prefix !== null && (text === prefix || text.startsWith(`${prefix} `))) return deny(`the profile forbids ${prefix}`);
		}
		if (notCovered === null && !bashRules.includes(null)) {
			const matched = bashRules.some((rule) => {
				const prefix = (rule ?? "").replace(/:\*$/u, "");
				return text === prefix || text.startsWith(`${prefix} `);
			});
			if (!matched) notCovered = "the command is not one the profile allows";
		}
	}
	return notCovered === null ? allow("every part of the command is allowed") : unsettled(notCovered);
}

function webDecision(profile: ClaudeProfile, input: Record<string, unknown>): Verdict {
	const url = stringOf(input.url);
	const host = url === null ? null : hostOfReference(url);
	if (host === null) return deny("WebFetch without a readable address");
	if (!hostAllowed(host, profile.networkHosts)) return deny(`host ${host} is not on the network allowlist`);
	return rulesOf(profile.allowedTools, "WebFetch").includes(`domain:${host}`) ? allow(`WebFetch to ${host}`) : unsettled("WebFetch is not in the profile for this host");
}

/**
 * What the profile says of one call. Anything unexpected is a denial. A tool above the role's ceiling (profile.ts ROLE_CEILING), or one the hook
 * does not know, is refused outright: no grant gives a role more than its ceiling. A tool within the ceiling that the profile does not hold is
 * `unsettled` once every guard of the call has passed.
 */
export function decide(profile: ClaudeProfile, call: HookCall): Verdict {
	const tool = stringOf(call.tool_name);
	if (tool === null) return deny("the call names no tool");
	const input = typeof call.tool_input === "object" && call.tool_input !== null && !Array.isArray(call.tool_input) ? (call.tool_input as Record<string, unknown>) : {};
	const cwd = stringOf(call.cwd) ?? profile.writeDirs[0] ?? profile.readDirs[0] ?? process.cwd();
	if (profile.disallowedTools.includes(tool)) return deny(`${tool} is refused by the profile`);
	const inProfile = profile.allowedTools.some((rule) => parseRule(rule).name === tool);
	if (!inProfile && !(ROLE_CEILING[profile.role] ?? []).includes(tool)) return deny(`${tool} is not in the profile`);
	if (FILE_TOOLS_READ.has(tool) || FILE_TOOLS_WRITE.has(tool)) return fileDecision(profile, tool, input, cwd, inProfile);
	if (tool === "Bash") return bashDecision(profile, input, cwd);
	if (tool === "WebFetch") return webDecision(profile, input);
	return deny(`${tool} is not a tool the hook knows`);
}
