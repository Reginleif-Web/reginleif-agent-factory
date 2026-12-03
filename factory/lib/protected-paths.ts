// The paths an agent never authors: whatever is written there configures or steers a LATER run (a Claude hook, a setting, an
// instruction file the next agent reads as its rules) or the Git of the worktree. One list, used by every write channel of the
// permission hook (adapters/claude/permission.ts) and by the collect step that refuses a change to them (worker/git/workspace.ts).
// security.md T-item "Agent-authored configuration", agent-adapters.md "Worktrees".

/** A folder with this name anywhere in a path holds Git internals or the policy of an agent. */
export const PROTECTED_SEGMENTS: readonly string[] = [".git", ".claude", ".codex", ".raf", ".agent-rig"];
/** A file with this name anywhere in a tree is read by the next agent as its rules or its tools (instruction files, project MCP servers). */
export const PROTECTED_BASENAMES: readonly string[] = ["claude.md", "claude.local.md", "agents.md", ".mcp.json"];

/** The right a task's brief carries to let a run change protected paths; the target is a repository-relative path or folder. */
export const PROTECTED_PATH_RIGHT = "change_protected_path";

const fold = (value: string): string => value.toLowerCase();

/** Slash-separated segments of a repository-relative path, empty and `.` ones dropped. */
export const segmentsOf = (relative: string): string[] => relative.split(/[\\/]+/u).filter((segment) => segment !== "" && segment !== ".");

/** True when the repository-relative path is protected. Case is folded on every platform: Windows and macOS read `.CLAUDE` as `.claude`. */
export function isProtectedPath(relative: string): boolean {
	const segments = segmentsOf(relative).map(fold);
	if (segments.some((segment) => PROTECTED_SEGMENTS.includes(segment))) return true;
	const last = segments[segments.length - 1];
	return last !== undefined && PROTECTED_BASENAMES.includes(last);
}

/** Why a path is protected, in words for a finding; null when it is not. */
export function protectedReason(relative: string): string | null {
	if (!isProtectedPath(relative)) return null;
	return `${relative.replace(/\\/gu, "/")} is a Git internal, an agent policy file or an instruction file`;
}

/** True when a shell word with glob characters could expand to a protected name (`.cl*`, `CLAUDE.m?`). A word with no glob character is judged by `isProtectedPath`. */
export function globCouldBeProtected(word: string): boolean {
	const names = [...PROTECTED_SEGMENTS, ...PROTECTED_BASENAMES];
	for (const segment of segmentsOf(word)) {
		if (!/[*?[{]/u.test(segment)) continue;
		// A bare `*` or `?` never matches a name that starts with a dot (dotglob is off), but `CLAUDE.m*` and `.cl*` do match.
		const pattern = new RegExp(`^${fold(segment).replace(/[.+^$()|\\]/gu, "\\$&").replace(/\*/gu, ".*").replace(/\?/gu, ".").replace(/\{([^}]*)\}/gu, (_all, inner: string) => `(?:${inner.replace(/,/gu, "|")})`)}$`, "u");
		if (names.some((name) => pattern.test(name) && !(name.startsWith(".") && /^[*?[]/u.test(segment)))) return true;
	}
	return false;
}

/** True when a right of the brief covers the path: the right names the path itself or a folder above it. */
export function allowedByBrief(relative: string, allowed: readonly string[]): boolean {
	const own = segmentsOf(relative).map(fold);
	return allowed.some((entry) => {
		const grant = segmentsOf(entry).map(fold);
		return grant.length > 0 && grant.length <= own.length && grant.every((segment, index) => segment === own[index]);
	});
}

/** Paths of `relatives` that are protected and not covered by `allowed`, in the given order. */
export function refusedPaths(relatives: readonly string[], allowed: readonly string[] = []): string[] {
	return relatives.filter((relative) => isProtectedPath(relative) && !allowedByBrief(relative, allowed));
}
