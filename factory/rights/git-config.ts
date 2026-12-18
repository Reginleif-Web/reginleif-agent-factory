// The verdict on every git configuration key that can change WHICH files' content a wide `git log`, `git show`, `git diff` or `git diff-tree`
// prints (governance.md "The width of a grant", the config rule). The principle: the replay (rights/git-reads.ts) must list every file whose
// content the real call can print UNDER ANY VALUE of any key, wherever the value comes from (the repository's config, the global or system config
// of the agent's git, which need not be the API's own: the agent's git and the replay's git read their configurations separately, and the rights
// path does not run the worker's `assertConfigSafe`). So a key is never trusted to have the same value in both; each is one of:
//   pinned     the replay passes an explicit option that overrides the key, so the replay does not follow it (the option is in REPLAY_PINS);
//   superset   the replay lists at least what the call prints under every value of the key (probed with real git, git 2.51);
//   state      no option can cover it, so the rights check refuses by what the repository holds: a call that is wide only when the replay shows
//              the state is absent (a gitlink in the listing, a replaced object, one pathspec of a `log`);
//   queue      the key changes how the files of the replay's list print, hides some of them, or hands them to a program; it never adds a file;
//   program    the key names a program the call runs; what that program prints is not a list of files and no replay can bound it. This is the
//              class of T18 (security.md, worker/git/hardening.ts), which the config guard and the worker's pins close, not this proof.
// The probes are in tests/rights-git-config-oracle.test.ts (real git, the config given to the real call only, so the replay cannot have seen it).

export type GitConfigVerdict = 'pinned' | 'superset' | 'state' | 'queue' | 'program';

export type GitConfigRow = { keys: readonly string[]; verdict: GitConfigVerdict; why: string };

/** The options every replay of a content reader carries, whatever the call and whatever the configuration (the order is the order on the command line). */
export const REPLAY_PINS = {
  /** NUL-separated records with modes, so that a gitlink (mode 160000) is seen and a name with a newline cannot split into two. */
  format: ['--raw', '-z'],
  /** The listing never folds a rename or a copy: the old and the new name are both listed, whatever `diff.renames` says. */
  renames: ['--no-renames'],
  /** A submodule change is listed whatever `diff.ignoreSubmodules` and `submodule.<name>.ignore` hide. */
  submodules: ['--ignore-submodules=none'],
  /** No program of `diff.external`, `diff.<driver>.command` or `.textconv` is run by the replay. */
  programs: ['--no-ext-diff', '--no-textconv'],
  /** `log`, `show`, `diff-tree`: a merge is listed against each parent, the way `-m` does under the default `log.diffMerges=separate`, and never as the configuration's own choice. */
  merges: ['--diff-merges=separate'],
  /** `log`, `show`, `diff-tree`: the root commit is listed whatever `log.showRoot` says. */
  root: ['--root'],
} as const;

export const GIT_CONFIG_VERDICTS: readonly GitConfigRow[] = [
  { keys: ['log.diffMerges'], verdict: 'pinned', why: 'what -m (and a diff of a merge that --first-parent implies) means: the replay\'s `-m` followed it, so under `combined`, `dense-combined` or `remerge` the replay listed nothing for a merge that the real `log -p --first-parent` printed against its first parent; REPLAY_PINS.merges lists the merge against each parent whatever the key says, and the real modes (combined, dense, remerge) print files that differ from some parent, so they are a subset' },
  { keys: ['diff.renames', 'status.renames', 'diff.renameLimit', 'merge.renames'], verdict: 'pinned', why: 'REPLAY_PINS.renames lists the old and the new name of every change; `diff.renames=copies` is `-C` once, whose sources are files the same diff changes, so it prints nothing the replay does not list (probed: no `copy from` an unchanged file; only a second -C does, and that flag is exact-only)' },
  { keys: ['diff.submodule', 'diff.ignoreSubmodules', 'submodule.<name>.ignore', 'submodule.<name>.update'], verdict: 'state', why: '`diff.submodule=diff` prints the inside of a submodule (the lines of its tracked `.env`) under the name of the gitlink, which the listing shows as one path judged by name; a hidden-change setting would hide the gitlink from the replay. REPLAY_PINS.submodules lists every gitlink whatever the settings say, and a gitlink (mode 160000, old or new side) in the listing makes the call exact-only whatever the configuration: its inner files cannot be judged by name' },
  { keys: ['log.follow'], verdict: 'state', why: 'a `log` with exactly one pathspec acts as `--follow` and prints the history of the file under its earlier names (probed: only `log`, not `show`, `diff-tree` or `diff`), and follow takes copies of unchanged files as sources; no option makes the replay track the same names (a merge listed with -m can send follow another way than the real call goes). So a `log` with one pathspec is replayed without its pathspec and without its count limits: it is wide only when no commit of the walk lists a secret file at all' },
  { keys: ['log.showRoot'], verdict: 'pinned', why: 'REPLAY_PINS.root lists the root commit even when the key hides it from the real call: a superset' },
  { keys: ['core.useReplaceRefs'], verdict: 'state', why: 'with replaced objects the call prints the replacement or the original depending on the key, and the replay cannot list both; a repository that holds any `refs/replace/` ref makes a content reader exact-only (`info/grafts` lives in the repository\'s own .git, outside every agent\'s writable roots)' },
  { keys: ['alias.<name>'], verdict: 'superset', why: 'git never lets an alias shadow a built-in command (probed: `alias.log=show` runs the real `log`), and the allowlist names built-in subcommands only; `-c` and the other global flags are not on the git rule, so the call cannot carry a key of its own' },
  { keys: ['diff.external', 'diff.<driver>.command'], verdict: 'queue', why: 'run by `git diff` only (log, show and diff-tree need --ext-diff, which is not on the allowlist); handed the files of the diff queue, which the replay lists. What the program prints is the program\'s own (T18)' },
  { keys: ['diff.<driver>.textconv', 'diff.<driver>.cachetextconv', 'diff.<driver>.binary', 'diff.<driver>.xfuncname', 'diff.<driver>.wordRegex', 'core.attributesFile'], verdict: 'queue', why: 'convert, hide or cut the lines of the files of the queue (an attribute selects a driver per file; the replay pins attributes to none); the converter program itself is T18\'s' },
  { keys: ['core.fsmonitor', 'core.pager', 'pager.<cmd>', 'core.editor', 'core.sshCommand', 'core.hooksPath', 'filter.<name>.*', 'include.path', 'includeIf.*'], verdict: 'program', why: 'name a program or load more configuration: T18, closed by the config guard and the worker\'s pins; the replay carries the same pins (lib/git-inert.ts)' },
  { keys: ['core.quotePath', 'core.precomposeUnicode', 'core.ignoreCase', 'core.symlinks', 'core.fileMode', 'core.autocrlf', 'core.eol', 'core.safecrlf', 'core.whitespace', 'core.bigFileThreshold', 'core.abbrev', 'core.sparseCheckout', 'core.worktree', 'core.untrackedCache', 'core.preloadIndex'], verdict: 'queue', why: 'how a name is written (the replay uses -z), how a pathspec matches, how a file\'s lines or mode are shown, or which tracked files a worktree diff skips (a subset): never a file outside the queue' },
  { keys: ['diff.algorithm', 'diff.indentHeuristic', 'diff.context', 'diff.interHunkContext', 'diff.noprefix', 'diff.mnemonicPrefix', 'diff.colorMoved', 'diff.colorMovedWS', 'diff.wsErrorHighlight', 'diff.orderFile', 'diff.relative', 'diff.statGraphWidth', 'diff.dirstat', 'color.*', 'format.*', 'pretty.<name>', 'log.date', 'log.decorate', 'log.abbrevCommit', 'log.mailmap', 'log.showSignature', 'notes.displayRef', 'core.notesRef'], verdict: 'queue', why: 'layout, order, context lines, prefixes, colours, headers, notes (a note is text on a commit, not a tracked file) or a cut to a folder (a subset)' },
];

/** The keys of the table, for the test that every row is judged and reasoned. */
export const GIT_CONFIG_KEYS: readonly string[] = GIT_CONFIG_VERDICTS.flatMap(row => row.keys);
