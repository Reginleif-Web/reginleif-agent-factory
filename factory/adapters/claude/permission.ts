// The decision of the permission hook (governance.md, "Rights": the Claude hook; "A Factory run has no prompt to fall back
// to"). A pure function of the profile file and one tool call: no network, no registry, no clock. Whatever the profile does
// not allow is denied; whatever it cannot read completely does not match (governance.md: "A call the parser cannot read
// completely does not match"). It never answers "ask": a factory run has no one to ask.
//
// Limits, stated here and in the report: the hook sees the call, not the program. A program the profile allows (`npm`, `node`,
// `git fetch`) can open a socket or read a file the command line does not name. File tools and shell redirects are confined
// to the directories; other path arguments of a shell command are not. The registry (chief engineer) is not asked from here:
// the profile is the whole answer until that wiring lands, and an unreadable profile denies.
import * as fs from "node:fs";
import * as path from "node:path";

import type { ClaudeProfile } from "./profile.ts";
import { hostAllowed, hostOfReference, hostsInText } from "./network.ts";

export interface HookCall {
	readonly tool_name?: unknown;
	readonly tool_input?: unknown;
	readonly cwd?: unknown;
}

export interface Decision {
	readonly decision: "allow" | "deny";
	readonly reason: string;
}

const allow = (reason: string): Decision => ({ decision: "allow", reason });
const deny = (reason: string): Decision => ({ decision: "deny", reason });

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

const FILE_TOOLS_READ = new Set(["Read", "Glob", "Grep"]);
const FILE_TOOLS_WRITE = new Set(["Edit", "Write", "NotebookEdit"]);
/** Folders an agent never writes in, inside its own worktree: Git internals (hooks, config) and the policy files of the agents. */
const NO_WRITE_SEGMENTS = new Set([".git", ".claude", ".raf", ".agent-rig"]);

const stringOf = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

function fileDecision(profile: ClaudeProfile, tool: string, input: Record<string, unknown>, cwd: string): Decision {
	const raw = stringOf(input.file_path) ?? stringOf(input.notebook_path) ?? stringOf(input.path);
	const writing = FILE_TOOLS_WRITE.has(tool);
	if (raw === null) {
		// Glob and Grep may omit the folder: they search the working directory, which is the worktree.
		return !writing && tool !== "Read" ? allow(`${tool} searches the worktree`) : deny(`${tool} names no path, so it cannot be checked`);
	}
	const target = path.resolve(cwd, raw);
	if (writing) {
		if (!insideAny(profile.writeDirs, target)) return deny(`${tool} outside the directories this run may change`);
		const root = profile.writeDirs.find((dir) => isInside(dir, target)) ?? "";
		const relative = path.relative(norm(realish(root)), norm(realish(target)));
		if (relative.split(/[\\/]/u).some((segment) => NO_WRITE_SEGMENTS.has(segment))) return deny(`${tool} into Git internals or agent policy files`);
		return allow(`${tool} inside the worktree`);
	}
	return insideAny(profile.readDirs, target) ? allow(`${tool} inside the run's directories`) : deny(`${tool} outside the directories this run may read`);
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

function segmentDecision(profile: ClaudeProfile, segment: Segment, cwd: string): Decision | null {
	const words = withoutAssignments(segment.words);
	for (const target of segment.redirects) {
		if (/^(?:\/dev\/null|nul|&\d)$/iu.test(target)) continue;
		// A target the shell would expand (home, variables) is not the path it looks like.
		if (/^~|[$%]/u.test(target)) return deny("redirect to a target that cannot be resolved");
		if (!insideAny(profile.writeDirs, path.resolve(cwd, target))) return deny("redirect to a file outside the worktree");
	}
	const program = stripName(words[0] ?? "");
	if (program === "") return null;
	if (NEVER_TOOLS.has(program)) return deny(`${program} is never allowed in a factory run`);
	if (SHELLS.has(program) && words.slice(1).some((word) => /^(?:-[a-z]*c[a-z]*|\/[ck])$/iu.test(word))) return deny("a nested shell command cannot be checked");
	if (FETCH_TOOLS.has(program)) {
		const hosts = words.slice(1).map(hostOfReference).filter((host): host is string => host !== null);
		if (hosts.length === 0) return deny(`${program} names no host that can be checked`);
		const outside = hosts.find((host) => !hostAllowed(host, profile.networkHosts));
		if (outside !== undefined) return deny(`host ${outside} is not on the network allowlist`);
	}
	if (program === "git") {
		const git = gitSubcommand(words);
		if (git === null) return null;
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

function bashDecision(profile: ClaudeProfile, input: Record<string, unknown>, cwd: string): Decision {
	const command = stringOf(input.command);
	if (command === null) return deny("Bash without a command");
	const slashed = command.replace(/\\/gu, "/").toLowerCase();
	const hit = profile.protectedText.find((fragment) => slashed.includes(fragment.replace(/\\/gu, "/").toLowerCase()));
	if (hit !== undefined) return deny("the command names a protected folder");
	for (const host of hostsInText(command)) if (!hostAllowed(host, profile.networkHosts)) return deny(`host ${host} is not on the network allowlist`);
	const segments = parseCommand(command);
	if (segments === null) return deny("the command cannot be read completely (substitution, here-document or open quote)");
	const bashRules = rulesOf(profile.allowedTools, "Bash");
	if (bashRules.length === 0) return deny("Bash is not in the profile");
	for (const segment of segments) {
		const refused = segmentDecision(profile, segment, cwd);
		if (refused !== null) return refused;
		const text = normalizeSpaces(withoutAssignments(segment.words).join(" "));
		for (const rule of rulesOf(profile.disallowedTools, "Bash")) {
			const prefix = rule?.replace(/:\*$/u, "");
			if (prefix !== undefined && prefix !== null && (text === prefix || text.startsWith(`${prefix} `))) return deny(`the profile forbids ${prefix}`);
		}
		if (!bashRules.includes(null)) {
			const matched = bashRules.some((rule) => {
				const prefix = (rule ?? "").replace(/:\*$/u, "");
				return text === prefix || text.startsWith(`${prefix} `);
			});
			if (!matched) return deny("the command is not one the profile allows");
		}
	}
	return allow("every part of the command is allowed");
}

function webDecision(profile: ClaudeProfile, input: Record<string, unknown>): Decision {
	const url = stringOf(input.url);
	const host = url === null ? null : hostOfReference(url);
	if (host === null) return deny("WebFetch without a readable address");
	if (!hostAllowed(host, profile.networkHosts)) return deny(`host ${host} is not on the network allowlist`);
	return rulesOf(profile.allowedTools, "WebFetch").includes(`domain:${host}`) ? allow(`WebFetch to ${host}`) : deny("WebFetch is not in the profile for this host");
}

/** The whole decision for one call. Anything unexpected is a denial. */
export function decide(profile: ClaudeProfile, call: HookCall): Decision {
	const tool = stringOf(call.tool_name);
	if (tool === null) return deny("the call names no tool");
	const input = typeof call.tool_input === "object" && call.tool_input !== null && !Array.isArray(call.tool_input) ? (call.tool_input as Record<string, unknown>) : {};
	const cwd = stringOf(call.cwd) ?? profile.writeDirs[0] ?? profile.readDirs[0] ?? process.cwd();
	if (profile.disallowedTools.includes(tool)) return deny(`${tool} is refused by the profile`);
	if (!profile.allowedTools.some((rule) => parseRule(rule).name === tool)) return deny(`${tool} is not in the profile`);
	if (FILE_TOOLS_READ.has(tool) || FILE_TOOLS_WRITE.has(tool)) return fileDecision(profile, tool, input, cwd);
	if (tool === "Bash") return bashDecision(profile, input, cwd);
	if (tool === "WebFetch") return webDecision(profile, input);
	return deny(`${tool} is not a tool the hook knows`);
}
