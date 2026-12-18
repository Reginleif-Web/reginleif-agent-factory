// The permission profile of one Claude run (governance.md "Rights", security.md "Permission profiles"; D31). The server
// computes the rights from the role, the active `permission` records and the live grants; this module only turns them into
// what `claude -p` and the permission hook can enforce: tool rules, directories, hosts. It never decides a right: a right
// it cannot express, or that the role's ceiling does not allow, is dropped and reported, never widened. Claude has a
// per-call hook, so single-use records are fine here (the hook asks per call); the snapshot rule is Codex's.
import * as path from "node:path";

import { PROTECTED_PATH_RIGHT } from "../../lib/protected-paths.ts";
import type { Right, RunRole } from "../api.ts";
import { isValidHost, networkHosts } from "./network.ts";

export const PROFILE_VERSION = 1;

/** Tools every role has: reading inside its directories. Rights add to this, never below it. */
export const BASELINE_TOOLS = ["Read", "Glob", "Grep"] as const;

const READ_TOOLS = ["Read", "Glob", "Grep"];
const WRITE_TOOLS = ["Edit", "Write", "NotebookEdit"];

/**
 * What a role may ever hold, whatever a record says (a profile never grants more than the task's approved scope). A planner,
 * a reviewer and a settling reviewer read and report; only an implementer changes files and runs commands.
 */
export const ROLE_CEILING: Record<RunRole, readonly string[]> = {
	implement: [...READ_TOOLS, ...WRITE_TOOLS, "Bash", "WebFetch"],
	plan: [...READ_TOOLS, "WebFetch"],
	review: [...READ_TOOLS, "WebFetch"],
	settle: [...READ_TOOLS, "WebFetch"],
	// A generation run answers with text; the files it makes are the generator's, never written into a worktree by this role.
	generate: [...READ_TOOLS],
	// The chief engineer decides on the text of its task and has no tool of its own beyond reading that text.
	decide_right: [...READ_TOOLS],
	decide_block: [...READ_TOOLS],
};

/** Refused in every profile, in `claude`'s own rule syntax (the hook refuses the same and more, by parsing the command). */
export const ALWAYS_DISALLOWED: readonly string[] = [
	"WebSearch",
	"Bash(git push:*)",
	"Bash(git remote:*)",
	"Bash(git config:*)",
	"Bash(git reset --hard:*)",
	"Bash(git branch -D:*)",
	"Bash(git branch -d:*)",
	"Bash(git branch --delete:*)",
];

export interface ClaudeProfile {
	readonly version: typeof PROFILE_VERSION;
	readonly role: RunRole;
	/** Claude permission rules: `Read`, `Bash(git status:*)`, `WebFetch(domain:github.com)`. */
	readonly allowedTools: readonly string[];
	readonly disallowedTools: readonly string[];
	/** The run may change files only here (its own worktree). */
	readonly writeDirs: readonly string[];
	/** The run may read files here: its worktree and the folder of its task text. */
	readonly readDirs: readonly string[];
	/** Path fragments no command may name (the executions root, the owner's raf and Claude folders). Matched case-insensitively. */
	readonly protectedText: readonly string[];
	readonly networkHosts: readonly string[];
	/** Rights this profile was built from (`task_runs.profile_rights`). */
	readonly rights: readonly Right[];
}

export interface ProfileInput {
	readonly role: RunRole;
	readonly rights: readonly Right[];
	readonly worktreePath: string;
	readonly taskDir: string;
	readonly protectedText: readonly string[];
	readonly extraNetworkHosts?: readonly string[];
}

export interface BuiltProfile {
	readonly profile: ClaudeProfile;
	readonly dropped: readonly { readonly right: Right; readonly reason: string }[];
}

const SAFE_PREFIX = /^[\w][\w .\-/=@+]{0,119}$/u;

const asObject = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

const strings = (value: unknown): string[] | null => (Array.isArray(value) && value.every((item): item is string => typeof item === "string") ? value : null);

// The conditions a Claude rule can carry, per kind of right: a `tool` right may name its command prefixes, nothing else may hold a condition.
// A right with any other condition is narrower than every rule the profile could write for it, so it is dropped, never written as the
// rule without its condition (that rule would be wider than the right). A grant of the chief engineer, of every width, is the request's own
// call, `{ tool_input }` (modules.md, the permission hook; rights/run-profile.ts): one call, which no Claude rule names exactly (a rule reads
// a command prefix or a path pattern, never the whole input), and whose width (a command allowlist, a tool bounded by the worktree and the
// danger rule) no rule can carry either. It is dropped here; the run's permission hook asks the server's check for its calls
// (permission-hook.ts, rights/check.ts): one decision point.
const READABLE_CONDITIONS: Readonly<Record<string, readonly string[]>> = { tool: ["commands"] };

function conditionProblem(action: string, conditions: unknown): string | undefined {
	const keys = Object.keys(asObject(conditions));
	if (keys.includes("tool_input")) return "one call: no Claude rule names exactly this call, so the server's check decides it through the permission hook";
	const readable = READABLE_CONDITIONS[action] ?? [];
	const extra = keys.find((key) => !readable.includes(key));
	return extra === undefined ? undefined : `the condition ${extra} is narrower than a Claude rule can express`;
}

/** Splits one right into the Claude rules it stands for, a host it adds, or a reason it cannot be used. Never a rule wider than the right. */
function express(right: Right, ceiling: ReadonlySet<string>): { rules: string[]; host?: string } | { reason: string } {
	const action = right.action.toLowerCase();
	const narrower = conditionProblem(action, right.conditions);
	if (narrower !== undefined) return { reason: narrower };
	if (action === "network") {
		const host = right.target.trim().toLowerCase();
		return isValidHost(host) ? { rules: [], host } : { reason: "network target is not a host name" };
	}
	// The brief lets this run change a protected path (lib/protected-paths.ts): no tool rule, the hook reads it from the profile's rights.
	if (action === PROTECTED_PATH_RIGHT) return ceiling.has("Edit") && right.target.trim() !== "" ? { rules: [] } : { reason: "a role that writes no files has no use for a protected path" };
	let tool: string;
	let prefixes: string[] | null = null;
	if (action === "tool") {
		tool = right.target;
		const commands = asObject(right.conditions).commands;
		if (commands !== undefined) {
			prefixes = strings(commands);
			if (prefixes === null) return { reason: "commands condition is not a list of text" };
		}
	} else if (/^(?:bash|shell|exec|powershell)$/u.test(action)) {
		tool = "Bash";
		prefixes = right.target === "*" ? null : [right.target];
	} else {
		return { reason: "not expressible as a Claude tool rule" };
	}
	if (!ceiling.has(tool)) return { reason: `${tool} is above the ceiling of the role` };
	if (tool === "Bash") {
		if (prefixes === null) return { rules: ["Bash"] };
		if (prefixes.length === 0) return { reason: "empty command list" };
		if (!prefixes.every((prefix) => SAFE_PREFIX.test(prefix))) return { reason: "command prefix has characters a rule cannot carry" };
		return { rules: prefixes.map((prefix) => `Bash(${prefix}:*)`) };
	}
	return { rules: [tool] };
}

export function buildProfile(input: ProfileInput): BuiltProfile {
	const ceiling = new Set(ROLE_CEILING[input.role]);
	const hostSet = new Set(networkHosts(input.extraNetworkHosts ?? []));
	const rules = new Set<string>(BASELINE_TOOLS);
	const used: Right[] = [];
	const dropped: { right: Right; reason: string }[] = [];
	for (const right of input.rights) {
		const result = express(right, ceiling);
		if ("reason" in result) {
			dropped.push({ right, reason: result.reason });
			continue;
		}
		for (const rule of result.rules) rules.add(rule);
		if (result.host !== undefined) hostSet.add(result.host);
		used.push(right);
	}
	// A web tool is never open: it is limited to the allowlisted hosts, whatever the right says.
	if (rules.delete("WebFetch")) for (const host of hostSet) rules.add(`WebFetch(domain:${host})`);
	// A bare `Bash` rule already covers its prefixed forms; keeping both would only confuse the owner reading the profile.
	if (rules.has("Bash")) for (const rule of [...rules]) if (rule.startsWith("Bash(")) rules.delete(rule);
	const worktree = path.resolve(input.worktreePath);
	const profile: ClaudeProfile = {
		version: PROFILE_VERSION,
		role: input.role,
		allowedTools: [...rules],
		disallowedTools: [...ALWAYS_DISALLOWED],
		writeDirs: input.role === "implement" ? [worktree] : [],
		readDirs: [worktree, path.resolve(input.taskDir)],
		protectedText: [...input.protectedText],
		networkHosts: [...hostSet],
		rights: used,
	};
	return { profile, dropped };
}
