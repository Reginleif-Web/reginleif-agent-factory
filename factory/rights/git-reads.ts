import type { ExecFileOptions } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { inertGitArgs } from '../lib/git-inert.ts';
import { isSecretName } from '../lib/secret-names.ts';
import { REPLAY_PINS } from './git-config.ts';
import { verdictOf, type GitFlagVerdicts } from './git-flags.ts';
import { execFileHidden } from '../process-hygiene/hidden-process.ts';

// "A secret inside the worktree is never covered by a wide grant" (governance.md "The width of a grant"), for the git subcommands that print
// the CONTENT of tracked files and of history: `diff`, `grep`, `show`, `log -p`, `diff-tree -p`, `blame`, `cat-file -p`. Such a call is wide
// only when it provably cannot print a file whose name is a secret name (lib/secret-names.ts), however the repository holds one now or held
// one once. The proof is not a guess about the call's text but the repository's own answer, names only:
//   - the paths a diff-family call can print are the paths the same call lists with `--raw -z --no-renames` (same revisions, same
//     pathspecs, git reads the pathspec itself, magic included, so nothing here parses one), with the options of REPLAY_PINS, so that the
//     listing does not depend on any configuration the call's own git reads (rights/git-config.ts holds the verdict on every key); a gitlink
//     in the listing (a submodule, whose files print under its name with `diff.submodule=diff`) and a replaced object make the call exact-only;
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

// A call is wide only when the replay lists EVERY file whose content the real call can print, so each flag of a diff-family call needs a verdict
// (rights/git-flags.ts): the replay is asked with the `replay` flags and with no other; a flag with no verdict, or `exact`, makes a content
// reader exact-only. The verdicts are passed in so that this file and grant-scope.ts do not import each other.


const TIMEOUT_MS = 10_000;
const MAX_BUFFER = 32 * 1024 * 1024;
const LOCATION_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CEILING_DIRECTORIES'];

/**
 * How many git processes the replay starts at once, in the whole API process. Derived from the core count, not tuned to a case: one core is
 * always left to the API's own event loop and the database (the same rule the test runs follow), and no fewer than one process may run.
 */
export const REPLAY_CONCURRENCY = Math.max(1, availableParallelism() - 1);

export type GitRun = { ok: true; lines: string[] } | { ok: false; status: number | null };
/** One read-only git call in the worktree. It never throws: a failure, a timeout or a too big output is `ok: false`. */
export type GitRunner = (worktree: string, args: readonly string[]) => Promise<GitRun>;

/** What the runner asks of the operating system: one process, its whole output, or the exit status (`null`: it did not run to an end by itself). */
export type GitExec = (file: string, args: readonly string[], options: ExecFileOptions) => Promise<{ ok: true; stdout: string } | { ok: false; status: number | null }>;

/** The process of a replay: hidden window, recorded in the run's ledger, stdin closed at once (git is never to wait for input). */
const execGit: GitExec = (file, args, options) => new Promise(resolve => {
  try {
    const child = execFileHidden(file, args, options, (error, stdout) => {
      if (error === null) resolve({ ok: true, stdout: String(stdout) });
      else resolve({ ok: false, status: typeof error.code === 'number' ? error.code : null });
    });
    child.stdin?.end();
  } catch {
    resolve({ ok: false, status: null });
  }
});

/** At most `limit` of the given asynchronous jobs at once; the rest wait in the order they came. */
export function limiter(limit: number): <T>(job: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async job => {
    // A finished job hands its place straight to the next waiting one (`running` stays), so a newcomer cannot slip in between and pass the bound.
    if (running >= limit) await new Promise<void>(resume => waiting.push(resume));
    else running += 1;
    try { return await job(); } finally {
      const next = waiting.shift();
      if (next) next(); else running -= 1;
    }
  };
}

// One limiter for every runner of the process, so that the bound holds across requests and not only inside one call.
const shared = limiter(REPLAY_CONCURRENCY);

/**
 * The runner of the API: the worker's inert configuration, no pager, no prompt, no lock, asynchronous (the API never blocks its event loop on a
 * child process: a synchronous git of up to TIMEOUT_MS would stall every other request and the heartbeats), at most REPLAY_CONCURRENCY at once.
 * `exec`, `file` and `prefixArgs` are for tests (a fake git, a slow one); `limit` replaces the shared bound for a runner of its own.
 */
export function createGitRunner(options: { exec?: GitExec; file?: string; prefixArgs?: readonly string[]; limit?: number } = {}): GitRunner {
  const exec = options.exec ?? execGit;
  const gate = options.limit === undefined ? shared : limiter(options.limit);
  return (worktree, args) => gate(async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' };
    for (const name of LOCATION_ENV) delete env[name];
    const result = await exec(options.file ?? 'git', [...(options.prefixArgs ?? []), ...inertGitArgs(), ...args], { cwd: worktree, env, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER });
    // A `-z` listing is NUL-separated and a name may hold a newline: it is split on NUL alone, so that one record never becomes two. Anything else is split on both.
    const separator = args.includes('-z') ? /\0/u : /[\0\n]/u;
    return result.ok ? { ok: true, lines: result.stdout.split(separator).filter(line => line !== '') } : result;
  });
}

const defaultRunner = createGitRunner();

/** The first listed path that has a secret name in any segment (a newline in a name splits it too: the parts are judged as well as the whole). */
const secretAmong = (lines: readonly string[]): string | undefined => lines.find(line => line.split(/[\\/\n]/u).some(isSecretName));

/** A record of `--raw -z`: `:oldmode newmode oldid newid status`, then the path in the next NUL-separated word. */
const RAW_RECORD = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ [A-Z]\d*$/u;
const GITLINK_MODE = '160000';

/** What the replay listed: every path, and the paths that are gitlinks (a submodule entry, on either side of the change). */
export type Listing = { paths: string[]; gitlinks: string[]; unreadable: string | undefined };

/**
 * Reads the words of a `--raw -z --no-renames` listing. A record is a header and one path; the word after a header is always its path, whatever
 * it looks like, and a word where a header belongs that is not one is a path too (the listing of a fake or an older git). Only a word that begins
 * with `:` and is not a header cannot be read: it is `unreadable`, and the call is exact-only.
 */
export function readListing(lines: readonly string[]): Listing {
  const listing: Listing = { paths: [], gitlinks: [], unreadable: undefined };
  for (let index = 0; index < lines.length; index += 1) {
    const word = lines[index]!;
    const header = RAW_RECORD.exec(word);
    if (header === null) {
      if (word.startsWith(':') && listing.unreadable === undefined) listing.unreadable = word;
      listing.paths.push(word);
      continue;
    }
    index += 1;
    const path = lines[index];
    if (path === undefined) { listing.unreadable ??= word; continue; }
    listing.paths.push(path);
    if (header[1] === GITLINK_MODE || header[2] === GITLINK_MODE) listing.gitlinks.push(path);
  }
  return listing;
}

/**
 * An object operand (`HEAD`, `main..topic`, a sha) of a call that prints content: git must resolve each side of it to the kind the call needs.
 * A word git does not know as a revision is a path (the call asked again decides what git makes of it). A blob or a tree where a commit is
 * needed (or a blob where a tree is) is the one way to print a file by its hash, which no name vouches for.
 */
async function operandProblem(run: GitRunner, worktree: string, text: string, kind: 'tree' | 'commit', paths?: string[]): Promise<string | undefined> {
  for (const side of text.split(/\.{2,3}/u)) {
    if (side === '') continue;
    if (side.startsWith('-')) return `${side}: not a revision`;
    const plain = await run(worktree, ['rev-parse', '--verify', '--quiet', side]);
    if (!plain.ok) {
      if (plain.status === 1) {
        // A range with a side git does not know is no path (a path of that shape is exact-only too: the code reads no form it does not know).
        if (paths !== undefined && /\.{2,3}/u.test(text)) return `${side}: not a revision`;
        paths?.push(text);
        continue;
      }
      return `${side}: git could not resolve it`;
    }
    if (!(await run(worktree, ['rev-parse', '--verify', '--quiet', `${side}^{${kind}}`])).ok) return `${side} is not a ${kind}: an object named by its hash is printed whatever its name`;
  }
  return undefined;
}

const beforeSeparator = (parsed: GitParsed): string[] => parsed.operands.slice(0, parsed.separatorAt ?? parsed.operands.length);

/** The flags that cut a walk to its first commits: counted after a pathspec has pruned the history, so they cannot go on a replay that has none. */
const isCountLimit = (name: string): boolean => name === '-n' || name === '--max-count' || name === '--skip' || /^-\d+$/u.test(name);

/**
 * The same call, asked for what it lists (`--raw -z`: the modes and the paths, old and new names both, renames not folded): what a diff-family
 * call can print is the content of exactly these paths. The options that fix the replay's meaning against configuration are REPLAY_PINS
 * (rights/git-config.ts); `followed` is a `log` with one pathspec, which `log.follow` makes follow renames and copies: it is replayed with no
 * pathspec (and so with no count limit, which a pathspec-pruned history would have counted differently), the whole walk's files.
 */
function changedPaths(run: GitRunner, worktree: string, sub: string, parsed: GitParsed, verdicts: GitFlagVerdicts, pathWords: readonly string[], followed: boolean): Promise<GitRun> {
  // Only the flags that choose what is read go on (`--all`, `-n 3`, `--cached`, `--full-diff`...): the others print the same files or fewer.
  const kept = parsed.flags.filter(flag => verdictOf(verdicts, flag.name) === 'replay' && !(followed && isCountLimit(flag.name))).flatMap(flag => flag.words);
  const walks = sub !== 'diff';
  const head = sub === 'diff' ? ['diff'] : sub === 'diff-tree' ? ['diff-tree', '-r', '--no-commit-id'] : [sub, '--format='];
  const pins = [...REPLAY_PINS.format, ...(walks ? [...REPLAY_PINS.merges, ...REPLAY_PINS.root] : []), ...REPLAY_PINS.renames, ...REPLAY_PINS.submodules, ...REPLAY_PINS.programs];
  // A `revision:path` operand of `show` is a blob, printed whole: it is judged by its name, and asked with names it would print the blob.
  const before = beforeSeparator(parsed).filter(text => (sub !== 'show' || !text.includes(':')) && !(followed && pathWords.includes(text)));
  const operands = parsed.separatorAt === null || followed ? before : [...before, '--', ...parsed.operands.slice(parsed.separatorAt)];
  return run(worktree, [...head, ...pins, ...kept, ...operands]);
}

/** Whether the repository holds a replaced object (`refs/replace/`): the call prints the replacement or the original by a key (`core.useReplaceRefs`) the replay cannot pin both ways. */
async function replacedObjects(run: GitRunner, worktree: string): Promise<string | undefined> {
  const refs = await run(worktree, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/replace/']);
  if (!refs.ok) return 'git could not say whether the repository replaces objects';
  return refs.lines.length > 0 ? 'the repository replaces objects (refs/replace/), and which of the two the call prints depends on configuration' : undefined;
}

/** The files `git grep` can search: the tracked files (index and working tree) when no tree is named, the whole of each named tree when one is. */
async function searchedPaths(run: GitRunner, worktree: string, parsed: GitParsed): Promise<GitRun | string> {
  const before = beforeSeparator(parsed);
  const trees: string[] = [];
  for (const text of before) {
    const plain = await run(worktree, ['rev-parse', '--verify', '--quiet', text]);
    if (!plain.ok) {
      if (plain.status === 1) break;
      return `${text}: git could not resolve it`;
    }
    if (!(await run(worktree, ['rev-parse', '--verify', '--quiet', `${text}^{tree}`])).ok) return `${text} is not a tree: an object named by its hash is searched whatever its name`;
    trees.push(text);
  }
  if (trees.length === 0) return run(worktree, ['ls-files', '-z', '--cached', '--', ...parsed.operands]);
  const lines: string[] = [];
  for (const tree of trees) {
    const listed = await run(worktree, ['ls-tree', '-r', '--name-only', '-z', tree]);
    if (!listed.ok) return listed;
    lines.push(...listed.lines);
  }
  return { ok: true, lines };
}

const SELECTS_NO_CONTENT = new Set(['shortlog', 'rev-list', 'rev-parse', 'ls-files', 'ls-tree', 'merge-base', 'describe', 'show-ref']);

/**
 * Why a git call that was already found to be on the allowlist may be covered by an exact grant only, or undefined when it provably cannot
 * print a secret file. `worktree` is the folder git is asked in, or undefined where the worktree is not on this machine. Asynchronous end to
 * end: git runs as a child process that the event loop does not wait for (`createGitRunner`).
 */
export async function gitReadProblem(sub: string, parsed: GitParsed, worktree: string | undefined, verdicts: GitFlagVerdicts, run: GitRunner = defaultRunner): Promise<string | undefined> {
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
    return objectOperands(run, sub, operands, worktree, 'commit', whereIsGit);
  }
  if (sub === 'grep') {
    if (worktree === undefined) return whereIsGit;
    const magic = parsed.operands.find(text => text.startsWith(':'));
    if (magic !== undefined) return `${magic}: a pathspec with magic is not read`;
    const searched = await searchedPaths(run, worktree, parsed);
    if (typeof searched === 'string') return `git grep: ${searched}`;
    if (!searched.ok) return `git grep: git could not list the files it searches`;
    const secret = secretAmong(searched.lines);
    return secret === undefined ? undefined : `git grep would search ${secret}, a secret by name`;
  }
  if (sub !== 'diff' && sub !== 'log' && sub !== 'show' && sub !== 'diff-tree') return `git ${sub} is not known to be free of file content`;

  // A flag nobody has proven is exact-only, whatever else the call is: the replay cannot be trusted to list what it changes.
  const unproven = flags.find(name => verdictOf(verdicts, name) === undefined);
  if (unproven !== undefined) return `git ${sub} ${unproven}: no verdict says that the call lists every file it prints`;
  const verdictsOf = flags.map(name => verdictOf(verdicts, name));
  const patch = verdictsOf.includes('patch') || ((sub === 'diff' || sub === 'show') && !verdictsOf.includes('names-format'));
  if (sub === 'show') {
    // `git show` of a blob prints the blob whatever the format flags say: its operands are checked even when it prints names only.
    const problem = await objectOperands(run, sub, operands, worktree, 'commit', whereIsGit);
    if (problem !== undefined || !patch) return problem;
    // Only `revision:path` operands: what is printed is those paths, whose names the operand check of grant-scope.ts has already judged.
    if (parsed.separatorAt === null && operands.length > 0 && operands.every(colon)) return undefined;
  } else if (!patch) return undefined;
  if (worktree === undefined) return whereIsGit;
  // A flag the replay cannot follow (`--follow`, copy detection): the real call may print a file that no names-only call of the same flags lists.
  const exact = flags.find(name => verdictOf(verdicts, name) === 'exact');
  if (exact !== undefined) return `git ${sub} ${exact}: ${verdicts.get(exact)!.why}`;
  // A pathspec with magic (`:!x`, `:/x`, `:(...)`) is git's own to read, and the asking below does read it; it is still not wide: the code does not
  // parse a form it does not know, and a setting of the worker's own environment (GIT_LITERAL_PATHSPECS...) could read it otherwise.
  const magic = (sub === 'show' ? parsed.operands.slice(parsed.separatorAt ?? parsed.operands.length) : parsed.operands).find(text => text.startsWith(':'));
  if (magic !== undefined) return `${magic}: a pathspec with magic is not read`;
  // The words that are paths, not revisions (a word before no `--` that git does not know as a revision is one; every word after `--` is).
  const pathWords: string[] = [];
  if (sub !== 'show') {
    for (const text of operands) {
      const problem = colon(text) ? `${text}: a revision:path operand of a ${sub} is not read` : await operandProblem(run, worktree, text, sub === 'log' ? 'commit' : 'tree', pathWords);
      if (problem !== undefined) return `git ${sub}: ${problem}`;
    }
  }
  // `log.follow` (any scope of configuration) makes a `log` with exactly one pathspec follow the file under its earlier names and copies, and no option
  // of the replay tracks the same names (rights/git-config.ts): such a call is replayed with no pathspec, for every file of the walk.
  const pathspecs = (parsed.separatorAt === null ? 0 : parsed.operands.length - parsed.separatorAt) + pathWords.length;
  const followed = sub === 'log' && pathspecs === 1;
  const paths = await changedPaths(run, worktree, sub, parsed, verdicts, pathWords, followed);
  if (!paths.ok) return `git ${sub}: git could not list the files the call prints`;
  const listing = readListing(paths.lines);
  if (listing.unreadable !== undefined) return `git ${sub}: git listed ${JSON.stringify(listing.unreadable)}, which is not a file record`;
  // A submodule is one path in the listing, but `diff.submodule=diff` prints its files under it (and a dirty one is printed by a worktree diff): whatever the
  // configuration says, its inner files cannot be judged by name, so the call is exact-only.
  if (listing.gitlinks.length > 0) return `git ${sub} would print inside the submodule ${listing.gitlinks[0]}, whose files cannot be judged by name`;
  const secret = secretAmong(listing.paths);
  if (secret !== undefined) return `git ${sub} would print ${secret}, a secret by name${followed ? ' (in the history the walk covers: a log of one pathspec may follow the file under earlier names)' : ''}`;
  // Asked last, so that a call already refused costs no more git: a replaced object is printed or not by a key the replay cannot pin both ways.
  const replaced = await replacedObjects(run, worktree);
  return replaced === undefined ? undefined : `git ${sub}: ${replaced}`;
}

/** `show` and `cat-file`: every operand is `revision:path` (the path already checked by name) or a commit (a tag that points at one is fine). */
async function objectOperands(run: GitRunner, sub: string, operands: readonly string[], worktree: string | undefined, kind: 'commit', whereIsGit: string): Promise<string | undefined> {
  const plain = operands.filter(text => !text.includes(':'));
  if (plain.length === 0) return undefined;
  if (worktree === undefined) return whereIsGit;
  for (const text of plain) {
    const problem = await operandProblem(run, worktree, text, kind);
    if (problem !== undefined) return `git ${sub}: ${problem}`;
  }
  return undefined;
}
