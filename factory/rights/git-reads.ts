import { inertGitArgs } from '../lib/git-inert.ts';
import { isSecretName } from '../lib/secret-names.ts';
import { spawnSyncHidden } from '../process-hygiene/hidden-process.ts';

// "A secret inside the worktree is never covered by a wide grant" (governance.md "The width of a grant"), for the git subcommands that print
// the CONTENT of tracked files and of history: `diff`, `grep`, `show`, `log -p`, `diff-tree -p`, `blame`, `cat-file -p`. Such a call is wide
// only when it provably cannot print a file whose name is a secret name (lib/secret-names.ts), however the repository holds one now or held
// one once. The proof is not a guess about the call's text but the repository's own answer, names only:
//   - the paths a diff-family call can print are the paths the same call lists with `--name-only --no-renames` (same revisions, same
//     pathspecs, git reads the pathspec itself, magic included, so nothing here parses one);
//   - the files `git grep` can search are the files `git ls-files` (the index and the working tree) or `git ls-tree -r` (a named tree) list;
//   - an object operand that is not a commit or tree (a blob, which `show`, `cat-file` and a blob-to-blob `diff` print whole whatever the
//     flags say) is never wide, and a `revision:path` operand is as wide as its path is not a secret by name (the operand check of
//     grant-scope.ts has already refused a secret segment).
// Where git cannot be asked (the worktree is not on this machine, git fails or is too slow, the output is too big) the call is exact-only.
// Calls that print names and metadata only (`status`, `log` without a patch, `ls-files`, `rev-parse`, `show-ref`, `describe`, `shortlog`,
// `rev-list`, `merge-base`, `log --stat`, `show --name-only`...) are not asked: a secret's name is not its content.

/** What the argument reader of grant-scope.ts saw: the flags that were given, with the words each took, and the operands (the pattern of `git grep` is not one). */
export type GitParsed = { flags: { name: string; words: string[] }[]; operands: string[]; separatorAt: number | null; unreadable: boolean };
export const newGitParsed = (): GitParsed => ({ flags: [], operands: [], separatorAt: null, unreadable: false });

/** The sets of flag names the allowlist of grant-scope.ts knows, passed in so that the two files do not import each other. */
export type GitFlagSets = {
  /** Flags that only choose which commits, trees or files a call reads (`--cached`, `--all`, `-n 3`, `--since=...`): kept when the call is asked again. */
  keep: ReadonlySet<string>;
  /** Flags that cannot make a call print file content; a flag outside it (`-p`, `-U`, `-S`, `--check`...) makes a diff-family call a content reader. */
  namesOk: ReadonlySet<string>;
  /** Flags that choose a names-only output format; `git diff` and `git show` print a patch unless one is given. */
  namesFormat: ReadonlySet<string>;
};

const TIMEOUT_MS = 10_000;
const MAX_BUFFER = 32 * 1024 * 1024;
const LOCATION_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CEILING_DIRECTORIES'];

type Run = { ok: true; lines: string[] } | { ok: false; status: number | null };

/** One read-only git call in the worktree: the worker's inert configuration, no pager, no prompt, no lock; a failure, a timeout or a too big output is `ok: false`. */
function run(worktree: string, args: readonly string[]): Run {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' };
  for (const name of LOCATION_ENV) delete env[name];
  const result = spawnSyncHidden('git', [...inertGitArgs(), ...args], { cwd: worktree, env, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error || result.status !== 0) return { ok: false, status: result.error ? null : result.status };
  return { ok: true, lines: String(result.stdout).split(/[\0\n]/u).filter(line => line !== '') };
}

/** The first listed path that has a secret name in any segment. */
const secretAmong = (lines: readonly string[]): string | undefined => lines.find(line => line.split(/[\\/]/u).some(isSecretName));

/**
 * An object operand (`HEAD`, `main..topic`, a sha) of a call that prints content: git must resolve each side of it to the kind the call needs.
 * A word git does not know as a revision is a path (the call asked again decides what git makes of it). A blob or a tree where a commit is
 * needed (or a blob where a tree is) is the one way to print a file by its hash, which no name vouches for.
 */
function operandProblem(worktree: string, text: string, kind: 'tree' | 'commit'): string | undefined {
  for (const side of text.split(/\.{2,3}/u)) {
    if (side === '') continue;
    if (side.startsWith('-')) return `${side}: not a revision`;
    const plain = run(worktree, ['rev-parse', '--verify', '--quiet', side]);
    if (!plain.ok) {
      if (plain.status === 1) continue;
      return `${side}: git could not resolve it`;
    }
    if (!run(worktree, ['rev-parse', '--verify', '--quiet', `${side}^{${kind}}`]).ok) return `${side} is not a ${kind}: an object named by its hash is printed whatever its name`;
  }
  return undefined;
}

const beforeSeparator = (parsed: GitParsed): string[] => parsed.operands.slice(0, parsed.separatorAt ?? parsed.operands.length);

/** The same call, asked for names only: what a diff-family call can print is the content of exactly these paths (old and new names both, renames not folded). */
function changedPaths(worktree: string, sub: string, parsed: GitParsed, sets: GitFlagSets): Run {
  const kept = parsed.flags.filter(flag => sets.keep.has(flag.name) || /^-\d+$/u.test(flag.name)).flatMap(flag => flag.words);
  const head = sub === 'diff' ? ['diff', '--name-only'] : sub === 'diff-tree' ? ['diff-tree', '-r', '--name-only', '-m', '--no-commit-id'] : [sub, '--name-only', '-m', '--format='];
  // A `revision:path` operand of `show` is a blob, printed whole: it is judged by its name, and asked with names it would print the blob.
  const before = beforeSeparator(parsed).filter(text => sub !== 'show' || !text.includes(':'));
  const operands = parsed.separatorAt === null ? before : [...before, '--', ...parsed.operands.slice(parsed.separatorAt)];
  return run(worktree, [...head, '-z', '--no-renames', '--no-ext-diff', '--no-textconv', ...kept, ...operands]);
}

/** The files `git grep` can search: the tracked files (index and working tree) when no tree is named, the whole of each named tree when one is. */
function searchedPaths(worktree: string, parsed: GitParsed): Run | string {
  const before = beforeSeparator(parsed);
  const trees: string[] = [];
  for (const text of before) {
    const plain = run(worktree, ['rev-parse', '--verify', '--quiet', text]);
    if (!plain.ok) {
      if (plain.status === 1) break;
      return `${text}: git could not resolve it`;
    }
    if (!run(worktree, ['rev-parse', '--verify', '--quiet', `${text}^{tree}`]).ok) return `${text} is not a tree: an object named by its hash is searched whatever its name`;
    trees.push(text);
  }
  if (trees.length === 0) return run(worktree, ['ls-files', '-z', '--cached', '--', ...parsed.operands]);
  const lines: string[] = [];
  for (const tree of trees) {
    const listed = run(worktree, ['ls-tree', '-r', '--name-only', '-z', tree]);
    if (!listed.ok) return listed;
    lines.push(...listed.lines);
  }
  return { ok: true, lines };
}

const SELECTS_NO_CONTENT = new Set(['shortlog', 'rev-list', 'rev-parse', 'ls-files', 'ls-tree', 'merge-base', 'describe', 'show-ref']);

/**
 * Why a git call that was already found to be on the allowlist may be covered by an exact grant only, or undefined when it provably cannot
 * print a secret file. `worktree` is the folder git is asked in, or undefined where the worktree is not on this machine.
 */
export function gitReadProblem(sub: string, parsed: GitParsed, worktree: string | undefined, sets: GitFlagSets): string | undefined {
  const flags = parsed.flags.map(flag => flag.name);
  if (SELECTS_NO_CONTENT.has(sub)) return undefined;
  if (parsed.unreadable) return `git ${sub}: its operands cannot be read`;
  const whereIsGit = `git ${sub} can print file content, and it is wide only where the worktree is on this machine and git can say which files it reads`;
  const colon = (text: string): boolean => text.includes(':');
  const operands = beforeSeparator(parsed);

  if (sub === 'status') return flags.some(name => /^-[a-z]*v[a-z]*$/u.test(name) || name === '--verbose') ? 'git status -v prints the staged diff' : undefined;
  if (sub === 'blame') return parsed.operands.length > 0 ? undefined : 'git blame names no file';
  if (sub === 'cat-file') {
    if (flags.some(name => name === '-t' || name === '-s' || name === '-e')) return undefined;
    return objectOperands(sub, operands, worktree, 'commit', whereIsGit);
  }
  if (sub === 'grep') {
    if (worktree === undefined) return whereIsGit;
    const magic = parsed.operands.find(text => text.startsWith(':'));
    if (magic !== undefined) return `${magic}: a pathspec with magic is not read`;
    const searched = searchedPaths(worktree, parsed);
    if (typeof searched === 'string') return `git grep: ${searched}`;
    if (!searched.ok) return `git grep: git could not list the files it searches`;
    const secret = secretAmong(searched.lines);
    return secret === undefined ? undefined : `git grep would search ${secret}, a secret by name`;
  }
  if (sub !== 'diff' && sub !== 'log' && sub !== 'show' && sub !== 'diff-tree') return `git ${sub} is not known to be free of file content`;

  const patch = flags.some(name => !sets.namesOk.has(name) && !/^-\d+$/u.test(name)) || ((sub === 'diff' || sub === 'show') && !flags.some(name => sets.namesFormat.has(name)));
  if (sub === 'show') {
    // `git show` of a blob prints the blob whatever the format flags say: its operands are checked even when it prints names only.
    const problem = objectOperands(sub, operands, worktree, 'commit', whereIsGit);
    if (problem !== undefined || !patch) return problem;
    // Only `revision:path` operands: what is printed is those paths, whose names the operand check of grant-scope.ts has already judged.
    if (parsed.separatorAt === null && operands.length > 0 && operands.every(colon)) return undefined;
  } else if (!patch) return undefined;
  if (worktree === undefined) return whereIsGit;
  if (flags.includes('--follow')) return `git ${sub} --follow prints the history of a file under its earlier names`;
  // A pathspec with magic (`:!x`, `:/x`, `:(...)`) is git's own to read, and the asking below does read it; it is still not wide: the code does not
  // parse a form it does not know, and a setting of the worker's own environment (GIT_LITERAL_PATHSPECS...) could read it otherwise.
  const magic = (sub === 'show' ? parsed.operands.slice(parsed.separatorAt ?? parsed.operands.length) : parsed.operands).find(text => text.startsWith(':'));
  if (magic !== undefined) return `${magic}: a pathspec with magic is not read`;
  if (sub !== 'show') {
    for (const text of operands) {
      const problem = colon(text) ? `${text}: a revision:path operand of a ${sub} is not read` : operandProblem(worktree, text, sub === 'log' ? 'commit' : 'tree');
      if (problem !== undefined) return `git ${sub}: ${problem}`;
    }
  }
  const paths = changedPaths(worktree, sub, parsed, sets);
  if (!paths.ok) return `git ${sub}: git could not list the files the call prints`;
  const secret = secretAmong(paths.lines);
  return secret === undefined ? undefined : `git ${sub} would print ${secret}, a secret by name`;
}

/** `show` and `cat-file`: every operand is `revision:path` (the path already checked by name) or a commit (a tag that points at one is fine). */
function objectOperands(sub: string, operands: readonly string[], worktree: string | undefined, kind: 'commit', whereIsGit: string): string | undefined {
  const plain = operands.filter(text => !text.includes(':'));
  if (plain.length === 0) return undefined;
  if (worktree === undefined) return whereIsGit;
  for (const text of plain) {
    const problem = operandProblem(worktree, text, kind);
    if (problem !== undefined) return `git ${sub}: ${problem}`;
  }
  return undefined;
}
