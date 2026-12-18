// The verdict on every flag that a wide `git log`, `git show`, `git diff` or `git diff-tree` may carry (governance.md "The width of a grant").
// The rule: a call that prints content is wide only when the replay (rights/git-reads.ts, the same call asked for names only) lists EVERY file
// whose content or diff lines the real call can print. So a flag is allowed on a wide call only with a proof, and the proof is one of:
//   replay       the flag chooses commits, trees or files, and the replay is asked with it, so the replay lists what the real call reads;
//   names        it prints no file content and the files the real call prints are not more than the replay lists (probed with real git);
//   names-format as `names`, and it also picks a names-only output (`--stat`, `--name-only`...), which `git diff` and `git show` need to avoid a patch;
//   patch        it makes the call a content reader; the files it prints are not more than the replay lists (probed with real git);
//   exact        the real call can print the content of a file the replay cannot list: a content reader that carries it is exact-only.
// A flag with no verdict here is exact-only, whatever else the call is; grant-scope.ts refuses to load while a flag of its allowlist has no
// verdict, or a verdict names a flag that is not on it. Each row names its reason in a line; the probes were run with git 2.51 in a throwaway
// repository (a commit that touches README.md and adds a tracked `.env`, a later commit that adds a file similar to `.env`, a merge).

export type GitFlagVerdict = 'replay' | 'names' | 'names-format' | 'patch' | 'exact';
export type GitFlagVerdicts = ReadonlyMap<string, { verdict: GitFlagVerdict; why: string }>;

type Row = readonly [flag: string, why: string];
const group = (verdict: GitFlagVerdict, rows: readonly Row[]): readonly (readonly [string, GitFlagVerdict, string])[] => rows.map(([flag, why]) => [flag, verdict, why] as const);

const REPLAYED_SELECTION = 'selects commits or refs; the replay is asked with it, so it walks the same commits';
const REPLAYED = group('replay', [
  ['--all', REPLAYED_SELECTION], ['--branches', REPLAYED_SELECTION], ['--tags', REPLAYED_SELECTION], ['--remotes', REPLAYED_SELECTION],
  ['--first-parent', REPLAYED_SELECTION], ['--merges', REPLAYED_SELECTION], ['--no-merges', REPLAYED_SELECTION], ['--reverse', REPLAYED_SELECTION],
  ['--date-order', REPLAYED_SELECTION], ['--topo-order', REPLAYED_SELECTION], ['--author-date-order', REPLAYED_SELECTION], ['--boundary', REPLAYED_SELECTION],
  ['--left-right', REPLAYED_SELECTION], ['--cherry-pick', REPLAYED_SELECTION], ['--cherry-mark', REPLAYED_SELECTION], ['--ancestry-path', REPLAYED_SELECTION],
  ['--full-history', REPLAYED_SELECTION], ['--simplify-by-decoration', REPLAYED_SELECTION], ['--no-walk', REPLAYED_SELECTION], ['--parents', REPLAYED_SELECTION],
  ['--children', REPLAYED_SELECTION], ['-n', REPLAYED_SELECTION], ['--max-count', REPLAYED_SELECTION], ['--skip', REPLAYED_SELECTION], ['--since', REPLAYED_SELECTION], ['--until', REPLAYED_SELECTION],
  ['--after', REPLAYED_SELECTION], ['--before', REPLAYED_SELECTION], ['--author', REPLAYED_SELECTION], ['--committer', REPLAYED_SELECTION], ['--grep', REPLAYED_SELECTION],
  ['--all-match', REPLAYED_SELECTION], ['--invert-grep', REPLAYED_SELECTION], ['-i', REPLAYED_SELECTION], ['--regexp-ignore-case', REPLAYED_SELECTION],
  ['-E', REPLAYED_SELECTION], ['--extended-regexp', REPLAYED_SELECTION], ['-F', REPLAYED_SELECTION], ['--fixed-strings', REPLAYED_SELECTION],
  ['--max-parents', REPLAYED_SELECTION], ['--min-parents', REPLAYED_SELECTION],
  ['--cached', 'chooses the index as the side compared; the replay is asked with it'], ['--staged', 'the same as --cached'],
  ['--merge-base', 'chooses the side compared (the merge base of two commits); the replay is asked with it'],
  ['--root', 'also lists the root commit; the replay is asked with it'],
  ['--full-diff', 'a commit that touches a pathspec file prints ALL its files, not only the pathspec ones (probed: log, show, diff-tree print a tracked .env); the replay is asked with it and lists them all'],
]);

const NAMES = group('names', [
  ['-z', 'NUL-separated output; the same files'],
  ['--color', 'colours only'], ['--no-color', 'colours only'],
  ['--no-renames', 'turns rename detection off: the same files, old and new name apart'],
  ['-M', 'folds a delete and an add into a rename; only files of the diff queue, which the pathspec has already cut (probed with a pathspec: the old name outside it is not printed), and the replay lists both names'],
  ['--find-renames', 'the same as -M'],
  ['-B', 'splits a rewritten file into delete and add: the same file (probed with -M and a pathspec)'], ['--break-rewrites', 'the same as -B'],
  ['-D', 'omits the preimage of a deleted file: less is printed'], ['--irreversible-delete', 'the same as -D'],
  ['-l', 'a limit of the rename detection: less is folded'],
  ['--abbrev', 'object id width only'], ['--full-index', 'object id width only'],
  ['--diff-filter', 'keeps files of some statuses: a subset of the replay'],
  ['--ignore-submodules', 'hides submodule changes: a subset'],
  ['--no-ext-diff', 'no external diff program'], ['--no-textconv', 'no text conversion program'],
  ['--exit-code', 'only the exit status'], ['--quiet', 'prints nothing'],
  ['--no-commit-id', 'the id line of diff-tree only; the replay always passes it'],
  ['--oneline', 'commit line format'], ['--graph', 'draws the ancestry beside the commits; the same commits and files (probed with a pathspec and a merge); never replayed: it garbles the names'],
  ['--decorate', 'ref names beside the commit'], ['--no-decorate', 'ref names beside the commit'],
  ['--abbrev-commit', 'commit id width only'], ['--no-abbrev-commit', 'commit id width only'],
  ['--format', 'commit header text, never file content'], ['--pretty', 'commit header text, never file content'],
  ['--date', 'date format only'], ['--relative-date', 'date format only'],
  ['--source', 'adds the ref a commit was reached from to its line'], ['--log-size', 'adds the size of the log message'],
  ['--use-mailmap', 'author names only'], ['--no-mailmap', 'author names only'], ['--mailmap', 'author names only'], ['--no-notes', 'hides notes'],
  ['-m', 'shows merges against each parent; the replay always passes it, so the replay lists every file a merge changed against any parent'],
  ['-t', 'diff-tree lists tree entries too: names'], ['-r', 'recurses into trees: the replay always does'],
]);

const NAMES_FORMAT = group('names-format', [
  ['--no-patch', 'suppresses the patch'], ['-s', 'suppresses the patch'], ['--raw', 'modes, ids and names only'], ['--stat', 'names with counts only'],
  ['--shortstat', 'counts only'], ['--numstat', 'names with counts only'], ['--dirstat', 'directory names with counts only'],
  ['--compact-summary', 'names with counts only'], ['--summary', 'names of created, deleted and copied files only'],
  ['--name-only', 'names only'], ['--name-status', 'names only'],
]);

const PATCHED_SAME = 'prints a patch; only the files of the call, which the replay lists';
const PATCH = group('patch', [
  ['-p', PATCHED_SAME], ['-u', PATCHED_SAME], ['--patch', PATCHED_SAME], ['--patch-with-stat', PATCHED_SAME], ['--patch-with-raw', PATCHED_SAME],
  ['--word-diff', 'a patch by words: the same files'], ['--color-words', 'a patch by words: the same files'],
  ['--color-moved', 'marks moved lines among the printed files only'],
  ['-U', 'more or fewer context lines of the same file'], ['--unified', 'more or fewer context lines of the same file'],
  ['-W', 'the enclosing function of the same file (probed with -U1000 and a pathspec: no other file is printed)'], ['--function-context', 'the same as -W'],
  ['--inter-hunk-context', 'joins hunks of the same file'],
  ['--minimal', 'diff algorithm'], ['--patience', 'diff algorithm'], ['--histogram', 'diff algorithm'], ['--diff-algorithm', 'diff algorithm'],
  ['--indent-heuristic', 'hunk placement'], ['--no-indent-heuristic', 'hunk placement'],
  ['-w', 'whitespace handling'], ['--ignore-all-space', 'whitespace handling'], ['-b', 'whitespace handling'], ['--ignore-space-change', 'whitespace handling'],
  ['--ignore-space-at-eol', 'whitespace handling'], ['--ignore-blank-lines', 'whitespace handling'], ['--ignore-cr-at-eol', 'whitespace handling'],
  ['--binary', 'prints a binary patch of the same files'], ['--no-prefix', 'path prefix only'], ['--src-prefix', 'path prefix only'], ['--dst-prefix', 'path prefix only'],
  ['--relative', 'cuts the diff to a folder: a subset'], ['--check', 'prints the whitespace errors of the same files, with their lines'],
  ['-S', 'keeps the files whose count of a string changes (a subset)'], ['-G', 'keeps the files whose diff matches a pattern (a subset)'],
  ['--pickaxe-all', 'with -S or -G prints every file of a matching commit, still only the files the replay lists for that commit (probed)'],
  ['--pickaxe-regex', 'the -S string is a pattern'],
  ['-R', 'swaps the sides: the same files'], ['-a', 'treats binary files as text: the same files'], ['--text', 'the same as -a'],
  ['-c', 'a combined diff of a merge: only files changed against every parent, a subset of the replay (-m lists those changed against any)'],
  ['--cc', 'as -c, and drops the uninteresting hunks'], ['--combined-all-paths', 'as -c, and names the file under each parent'],
]);

const EXACT = group('exact', [
  ['-C', 'copy detection: with a second -C (or a repeated --find-copies) git takes every unchanged file of the tree as a copy source and prints "copy from .env" with its lines (probed); the replay lists only the new file. The setting diff.renames=copies is one -C, never two: probed, it prints no copy source that is unchanged (rights/git-config.ts)'],
  ['--find-copies', 'the same as -C'],
  ['--follow', 'prints the history of a file under its earlier names, which the replay does not ask'],
]);

const ALL = [...REPLAYED, ...NAMES, ...NAMES_FORMAT, ...PATCH, ...EXACT];

function build(): GitFlagVerdicts {
  const table = new Map<string, { verdict: GitFlagVerdict; why: string }>();
  for (const [flag, verdict, why] of ALL) {
    if (table.has(flag)) throw new Error(`git flag ${flag} has two verdicts`);
    table.set(flag, { verdict, why });
  }
  return table;
}

/** The verdict of every flag of a wide diff-family call; a name that is not here is exact-only. */
export const GIT_FLAG_VERDICTS: GitFlagVerdicts = build();

/** The verdict of one flag as the argument reader wrote it (`-5` is a count, the same as `-n 5`). */
export const verdictOf = (table: GitFlagVerdicts, name: string): GitFlagVerdict | undefined => /^-\d+$/u.test(name) ? 'replay' : table.get(name)?.verdict;

/** The flags of an allowlist that have no verdict, and the verdicts that name a flag not on it: both empty or the allowlist is not provable. */
export function verdictGaps(table: GitFlagVerdicts, allowlisted: readonly string[]): { unclassified: string[]; stale: string[] } {
  const known = new Set(allowlisted);
  return { unclassified: [...new Set(allowlisted)].filter(name => !table.has(name)), stale: [...table.keys()].filter(name => !known.has(name)) };
}
