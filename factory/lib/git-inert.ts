// What makes one Git invocation of the worker independent of the repository's own configuration, as far as any command-line
// setting can (security.md T18, "Agent-writable Git configuration"). An agent can rewrite the repository's shared config
// between the worker's check of it and the Git call; the config guard (worker/git/hardening.ts `assertConfigSafe`) cannot
// close that window, so the invocation itself carries the settings of every key that makes Git run a program, and the calls
// that carry a secret read no repository config at all (`runRemoteGit`). One list, used by every Git the worker or an
// adapter starts, so a key is never forgotten at one site.

/**
 * `-c` settings that no repository or worktree config can undo (the command line is the last scope Git reads). Each names a
 * program-running or signing key; what a key is NOT listed here for (a driver named by an agent: `filter.<name>.*`,
 * `diff.<name>.*`, `merge.<name>.*`) is closed by other means: aliases never shadow a built-in command, the attributes that
 * would select a driver are pinned (`GIT_ATTR_SOURCE`, see `attributesPin`), and the worker passes `--no-ext-diff
 * --no-textconv` to every `diff`.
 */
export const INERT_GIT_CONFIG: readonly (readonly [string, string])[] = [
	["core.hooksPath", "/dev/null"],
	["core.fsmonitor", "false"],
	["core.pager", "cat"],
	["core.askPass", ""],
	["core.sshCommand", "ssh -o BatchMode=yes"],
	["core.editor", "true"],
	["sequence.editor", "true"],
	["core.attributesFile", "/dev/null"],
	["protocol.ext.allow", "never"],
	["gc.auto", "0"],
	["maintenance.auto", "false"],
	["receive.denyCurrentBranch", "refuse"],
	["commit.gpgSign", "false"],
	["tag.gpgSign", "false"],
	["push.gpgSign", "false"],
	["log.showSignature", "false"],
];

/** `--no-pager` and the `-c` list: the arguments that go before the subcommand of any Git the worker or an adapter starts. */
export function inertGitArgs(): string[] {
	const args = ["--no-pager"];
	for (const [key, value] of INERT_GIT_CONFIG) args.push("-c", `${key}=${value}`);
	return args;
}

/** The empty tree of each object format: a source of attributes that holds none. */
const EMPTY_TREE = {
	sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
	sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
} as const;

export type ObjectFormat = keyof typeof EMPTY_TREE;

/**
 * Environment that makes Git read attributes from an empty tree instead of the worktree's `.gitattributes` (Git 2.40 and
 * later; an older Git ignores the variable). The attributes inside a worktree are the ones an agent can write from within
 * its own sandbox, and an attribute is what selects a `filter`, `diff` or `merge` driver; without them a driver an agent
 * configured is never selected. (`$GIT_DIR/info/attributes` is still read: it lives in the repository's own `.git`, outside
 * every agent's writable roots; security.md names it as the residual.)
 */
export function attributesPin(format: ObjectFormat): Record<string, string> {
	return { GIT_ATTR_SOURCE: EMPTY_TREE[format] };
}
