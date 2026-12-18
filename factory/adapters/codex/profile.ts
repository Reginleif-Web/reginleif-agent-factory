// The sandbox profile of one Codex run (governance.md "Rights", the snapshot rule; security.md "Permission profiles"; D31).
// Codex has no per-call hook: all a profile can do is choose the sandbox mode of the job, once, at its start (`read-only` or
// `workspace-write`; `danger-full-access` is never an option). So the profile is a snapshot, and only a right that a
// snapshot can hold enters it: not a single-use right, and not a right narrower than a sandbox mode (a path, a command
// prefix, a host). Such a right is dropped with its reason, never widened into the mode; the server then has the action done
// as a step of its own, or in a new attempt. The adapter never decides a right: it only turns the server's into a mode.
import type { Right, RunRole } from "../api.ts";

export const PROFILE_VERSION = 1;
export const SANDBOX_MODES = ["read-only", "workspace-write"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

/** The right that selects a sandbox mode: `{ action: "sandbox", target: "workspace-write" }`. */
export const SANDBOX_ACTION = "sandbox";

/** What a role may ever hold, whatever a record says: a planner, a reviewer and a settling reviewer read and report; only an implementer changes files. */
export const ROLE_CEILING: Record<RunRole, SandboxMode> = {
	implement: "workspace-write",
	plan: "read-only",
	review: "read-only",
	settle: "read-only",
	generate: "read-only",
	decide_right: "read-only",
	decide_block: "read-only",
};

export interface CodexProfile {
	readonly version: typeof PROFILE_VERSION;
	readonly role: RunRole;
	/** The mode of the job's sandbox. Read-only unless a right the role's ceiling allows says otherwise. */
	readonly sandbox: SandboxMode;
	/** Rights this profile was built from (`task_runs.profile_rights`). */
	readonly rights: readonly Right[];
}

export interface BuiltCodexProfile {
	readonly profile: CodexProfile;
	readonly dropped: readonly { readonly right: Right; readonly reason: string }[];
}

const asObject = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

const isSingleUse = (right: Right): boolean => {
	const conditions = asObject(right.conditions);
	return conditions.once === true || conditions.reuse === "once";
};

const hasConditions = (right: Right): boolean => Object.keys(asObject(right.conditions)).length > 0;

/** The mode a right selects, or the reason it cannot be part of a Codex profile. */
function express(role: RunRole, right: Right): { mode: SandboxMode } | { reason: string } {
	if (isSingleUse(right)) return { reason: "a single-use right cannot enter a Codex sandbox: the sandbox is a snapshot" };
	if (right.action.toLowerCase() !== SANDBOX_ACTION) return { reason: "a Codex sandbox expresses only its mode, not this right" };
	if (hasConditions(right)) return { reason: "narrower than the sandbox can express" };
	const target = right.target.toLowerCase();
	if (!(SANDBOX_MODES as readonly string[]).includes(target)) return { reason: `${right.target} is not a sandbox mode of a factory run` };
	if (target === "workspace-write" && ROLE_CEILING[role] !== "workspace-write") return { reason: "workspace-write is above the ceiling of the role" };
	return { mode: target as SandboxMode };
}

export function buildCodexProfile(input: { readonly role: RunRole; readonly rights: readonly Right[] }): BuiltCodexProfile {
	const used: Right[] = [];
	const dropped: { right: Right; reason: string }[] = [];
	let sandbox: SandboxMode = "read-only";
	for (const right of input.rights) {
		const result = express(input.role, right);
		if ("reason" in result) {
			dropped.push({ right, reason: result.reason });
			continue;
		}
		used.push(right);
		if (result.mode === "workspace-write") sandbox = "workspace-write";
	}
	return { profile: { version: PROFILE_VERSION, role: input.role, sandbox, rights: used }, dropped };
}
