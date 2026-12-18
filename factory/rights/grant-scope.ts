import * as fs from 'node:fs';
import * as path from 'node:path';
import { GRANT_SCOPES, type GrantScope } from '../contracts/grant-scopes.ts';
import { isSecretName, isWriteConfigPath } from '../lib/secret-names.ts';
import type { Right } from './check.ts';
import { gitReadProblem, newGitParsed, type GitFlagSets, type GitParsed, type GitRunner } from './git-reads.ts';

// How wide a grant of the chief engineer is (governance.md "Rights", "The width of a grant"; the owner's product decision: the chief
// engineer chooses, so the same kind of call does not cost a new paid request each time). Three widths:
//   exact   the one call: the tool and its whole input, as before. The default, and the only width of a call the code does not know is safe.
//   command a shell tool (Bash, PowerShell) with the same program and subcommand and other arguments that are on the allowlist.
//   tool    the tool, for the rest of the task: a shell tool for any line whose every part is on the allowlist, a file tool for any path inside
//           the task's worktree that is not a secret or (for a write) a configuration path.
// The rule is an ALLOWLIST, never a denylist: a call is wide only when the code positively knows it is safe (read-only, local, no network, no
// code execution, no write outside the worktree). Anything the code does not know (a program, a subcommand, a flag, a path, an input field)
// makes the call exact-only, whatever the model said. `resolveScope` decides what is stored and `grantCovers` applies the same rule again on
// every call. The danger families below are only the words of the reason.

export { GRANT_SCOPES, type GrantScope };

/** The tools that run a command line. Names as the permission hook sends them (modules.md, the permission hook). */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell']);
export type ShellTool = 'Bash' | 'PowerShell';
const isShellTool = (tool: string): tool is ShellTool => SHELL_TOOLS.has(tool);

/**
 * Where the task's worktree is, from the run's record (`task_runs.workspace_id` -> `workspaces.worktree_path`). With no worktree known, a
 * relative path counts as inside it (the agent's working folder is its worktree, and the hook on the machine resolves the path again) and
 * an absolute path is exact-only. When the worktree exists on this machine, links and junctions are resolved too. `git` is how git is asked
 * where a call needs it (rights/git-reads.ts): the API's own runner when absent, a fake one in tests.
 */
export type PathBound = { worktree?: string | null; git?: GitRunner };

/** modules.md, the permission hook: `action` `tool`, `target` the tool name, `conditions` exactly `{ tool_input }`, the tool's whole input. */
export function toolCallOf(call: Right): { tool: string; input: Record<string, unknown> } | undefined {
  const conditions: unknown = call.conditions;
  if (call.action !== 'tool' || call.target.length === 0 || typeof conditions !== 'object' || conditions === null || Array.isArray(conditions)) return undefined;
  if (Object.keys(conditions).length !== 1) return undefined;
  const input: unknown = Reflect.get(conditions, 'tool_input');
  return typeof input === 'object' && input !== null && !Array.isArray(input) ? { tool: call.target, input: input as Record<string, unknown> } : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Paths. A path is inside the worktree when the code can prove it from the text: relative with no `..`, or absolute under the worktree root
// with the same drive and the same case; never a UNC or device path, a drive-relative path, a home path, a stream (`a:b`), a short 8.3 name or
// a name Windows trims (a trailing dot or space). Inside it, a secret (Git internals, `.env*`, credentials, keys) is never wide, and a write
// into configuration that runs code or steers a later run (lib/protected-paths.ts and the folders of CI, hooks and editors) is never wide.

// The names themselves (SECRET_NAMES, WRITE_CONFIG_NAMES) are in lib/secret-names.ts: the worker's permission hook applies the same list.
const CONTROL = /[\u0000-\u001f\u007f]/u;

type ParsedPath = { absolute: false; segments: string[] } | { absolute: true; style: 'win' | 'posix'; drive: string; segments: string[] };
const segmentsOf = (text: string): string[] => text.split(/[\\/]+/u).filter(segment => segment !== '' && segment !== '.');

function parsePath(value: string): ParsedPath | string {
  if (value === '') return 'an empty path';
  if (CONTROL.test(value)) return 'a control character in a path';
  if (/^[\\/]{2}/u.test(value)) return 'a UNC or device path';
  if (value.startsWith('~')) return 'a path from the home folder';
  const drive = /^([A-Za-z]):(.*)$/su.exec(value);
  let rest = value, style: 'win' | 'posix' | null = null, letter = '';
  if (drive) {
    rest = drive[2] ?? '';
    if (!/^[\\/]/u.test(rest)) return 'a drive-relative path';
    style = 'win';
    letter = (drive[1] ?? '').toUpperCase();
  } else if (value.startsWith('\\')) return 'a path from the root of the current drive';
  else if (value.startsWith('/')) style = 'posix';
  if (rest.includes(':')) return 'a colon in a path (a stream or another drive)';
  const segments = segmentsOf(rest);
  return style === null ? { absolute: false, segments } : { absolute: true, style, drive: letter, segments };
}

function segmentsProblem(segments: readonly string[], writes: boolean): string | undefined {
  for (const segment of segments) {
    if (segment === '..') return 'a path that climbs out with ..';
    if (segment.includes('~')) return 'a short (8.3) name or a home path';
    if (/[. ]$/u.test(segment)) return 'a name that ends with a dot or a space';
    if (isSecretName(segment)) return 'names a credential or a secret';
  }
  if (writes && isWriteConfigPath(segments)) return 'writes configuration that runs code or steers a later run';
  return undefined;
}

type Root = { text: string; style: 'win' | 'posix'; drive: string; segments: string[] };
function rootOf(bound: PathBound): Root | undefined {
  if (typeof bound.worktree !== 'string') return undefined;
  const parsed = parsePath(bound.worktree);
  if (typeof parsed === 'string' || !parsed.absolute || parsed.segments.some(segment => segment === '..')) return undefined;
  return { text: bound.worktree, style: parsed.style, drive: parsed.drive, segments: parsed.segments };
}

/** The real path of a path that may not exist yet: the nearest existing ancestor is resolved (links, junctions), the rest is appended. */
function realish(target: string): string {
  const rest: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...rest.reverse()); } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

// Where the worktree is on this machine, the path is followed through links: a link inside the worktree that points out of it, or at a
// secret inside it, is caught. Where it is not (the registry runs on another machine than the worker), the text is all there is; the
// permission hook on the worker resolves the real path again before the tool runs (adapters/claude/permission.ts).
function linkProblem(root: Root, relative: readonly string[], writes: boolean): string | undefined {
  if ((root.style === 'win') !== (process.platform === 'win32')) return undefined;
  let realRoot: string;
  try { realRoot = fs.realpathSync.native(root.text); } catch { return undefined; }
  const real = path.relative(realRoot, realish(path.join(root.text, ...relative)));
  if (real === '..' || real.startsWith(`..${path.sep}`) || path.isAbsolute(real)) return "a link out of the task's worktree";
  return segmentsProblem(segmentsOf(real), writes);
}

function pathProblem(value: string, bound: PathBound, writes: boolean): string | undefined {
  const parsed = parsePath(value);
  if (typeof parsed === 'string') return parsed;
  const root = rootOf(bound);
  let relative = parsed.segments;
  if (parsed.absolute) {
    if (!root) return "an absolute path, and the task's worktree is not known";
    const inside = root.style === parsed.style && root.drive === parsed.drive && parsed.segments.length >= root.segments.length && root.segments.every((segment, index) => segment === parsed.segments[index]);
    if (!inside) return "outside the task's worktree";
    relative = parsed.segments.slice(root.segments.length);
  }
  return segmentsProblem(relative, writes) ?? (root ? linkProblem(root, relative, writes) : undefined);
}

/**
 * Whether the code can PROVE from the file system that a path (already judged by `pathProblem`) is one regular file and not a folder. A program
 * that reads a folder reads every file below it, hidden and credential files included, and an include glob of its own can switch its
 * hidden-file filter off, so a search over a folder is never wide. Only where the worktree is on this machine with the same path style is
 * there anything to prove with; anywhere else (and for a name that does not exist yet) the answer is no, and the call is exact-only.
 */
function isRegularFile(value: string, bound: PathBound): boolean {
  const root = rootOf(bound), parsed = parsePath(value);
  if (!root || typeof parsed === 'string' || (root.style === 'win') !== (process.platform === 'win32')) return false;
  const relative = parsed.absolute ? parsed.segments.slice(root.segments.length) : parsed.segments;
  try { return fs.statSync(path.join(root.text, ...relative)).isFile(); } catch { return false; }
}

const FOLDER_SEARCH = 'a search reads every file below a folder, hidden and credential files too, so it is wide only for named files';

/** A glob pattern below a folder (Glob `pattern`, Grep `glob`, LS `ignore`): never absolute, never climbing out, never aimed at a dotfile or a secret. */
function globProblem(value: string): string | undefined {
  const parsed = parsePath(value);
  if (typeof parsed === 'string') return parsed;
  if (parsed.absolute) return 'a pattern outside the folder';
  for (const segment of parsed.segments) if (segment.startsWith('.') && /[*?[{]/u.test(segment)) return 'a pattern that can match a hidden file';
  return segmentsProblem(parsed.segments, false);
}

// ---------------------------------------------------------------------------------------------------------------------
// File tools: the input fields each one has, and which of them are paths. A field the code does not know makes the call exact-only.

type FieldKind = 'path' | 'glob' | 'globs' | 'text' | 'number' | 'boolean' | 'any';
/** `searches`: the tool reads the content of every file below its `path` (or the worktree), so only a `path` that is provably one file is wide. */
type FileTool = { fields: Readonly<Record<string, FieldKind>>; required: string | null; writes: boolean; searches?: boolean };
const FILE_TOOLS: Readonly<Record<string, FileTool>> = {
  Read: { fields: { file_path: 'path', offset: 'number', limit: 'number', pages: 'text' }, required: 'file_path', writes: false },
  NotebookRead: { fields: { notebook_path: 'path', cell_id: 'text' }, required: 'notebook_path', writes: false },
  // Glob lists names only (a secret's name is not its content) and may omit the folder: it searches the working folder, which is the worktree.
  Glob: { fields: { pattern: 'glob', path: 'path' }, required: null, writes: false },
  // Grep runs `rg --hidden` (Claude Code: only the Git folders are left out), so over a folder it reads `.env` and the like whatever `glob` says:
  // wide only for a `path` that is provably one file, never without a `path`.
  Grep: { fields: { pattern: 'text', path: 'path', glob: 'glob', type: 'text', output_mode: 'text', '-i': 'boolean', '-n': 'boolean', '-A': 'number', '-B': 'number', '-C': 'number', context: 'number', head_limit: 'number', offset: 'number', multiline: 'boolean' }, required: null, writes: false, searches: true },
  LS: { fields: { path: 'path', ignore: 'globs' }, required: 'path', writes: false },
  TodoWrite: { fields: { todos: 'any' }, required: null, writes: false },
  Edit: { fields: { file_path: 'path', old_string: 'text', new_string: 'text', replace_all: 'boolean' }, required: 'file_path', writes: true },
  MultiEdit: { fields: { file_path: 'path', edits: 'any' }, required: 'file_path', writes: true },
  Write: { fields: { file_path: 'path', content: 'text' }, required: 'file_path', writes: true },
  NotebookEdit: { fields: { notebook_path: 'path', new_source: 'text', cell_id: 'text', cell_type: 'text', edit_mode: 'text' }, required: 'notebook_path', writes: true },
};
/** The only tools a width above `exact` can name. Any other tool (the web, an agent, an MCP tool, a tool not known here) is judged call by call. */
export const WIDE_TOOLS: ReadonlySet<string> = new Set([...SHELL_TOOLS, ...Object.keys(FILE_TOOLS)]);

function fileCallProblem(spec: FileTool, input: Record<string, unknown>, bound: PathBound): string | undefined {
  if (spec.required !== null && input[spec.required] === undefined) return `${spec.required} is missing`;
  for (const [field, value] of Object.entries(input)) {
    const kind = Object.hasOwn(spec.fields, field) ? spec.fields[field] : undefined;
    if (kind === undefined) return `input field ${field} is not read`;
    if (kind === 'any') continue;
    if (kind === 'number' || kind === 'boolean') { if (typeof value !== kind) return `${field} is not a ${kind}`; continue; }
    if (kind === 'globs') {
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) return `${field} is not a list of patterns`;
      const problem = (value as string[]).map(globProblem).find(item => item !== undefined);
      if (problem) return `${field}: ${problem}`;
      continue;
    }
    if (typeof value !== 'string') return `${field} is not text`;
    const problem = kind === 'path' ? pathProblem(value, bound, spec.writes) : kind === 'glob' ? globProblem(value) : undefined;
    if (problem) return `${field}: ${problem}`;
  }
  if (spec.searches) {
    const target = input.path;
    if (typeof target !== 'string') return `${FOLDER_SEARCH}: no path is named`;
    if (!isRegularFile(target, bound)) return `path: ${FOLDER_SEARCH}: this path is not provably one file`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// A shell command line, read conservatively: a program and its arguments, and nothing else. A character that lets a line do a second thing,
// hide a program or expand to text the code does not see (`;` `&` `|` a backtick `$` `(` `)` `<` `>` `{` `}` `@` `#` a line break, the typographic
// quotes and dashes PowerShell reads as quotes and dashes, a non-breaking space) makes it unreadable, even inside quotes. Quotes group a word;
// in Bash a backslash outside quotes is an escape and makes the line unreadable, and a glob character or a `~` outside quotes expands.

const SHELL_META = /[;&|`$()<>{}@#\r\n\u0000-\u0008\u000b-\u001f\u007f\u0085\u00a0\u2013-\u2015\u2018-\u201f\u2028\u2029]/u;
const PROGRAM_NAME = /^[a-z][a-z0-9_+-]*$/u;
const SUBCOMMAND_NAME = /^[a-z][a-z0-9-]*$/u;

/** One word of a command line, as the shell passes it on, and what the shell itself would still do with it. */
export type Word = { text: string; quoted: boolean; wholeQuoted: boolean; glob: boolean; tilde: boolean };
export type ShellLine = { ok: true; program: string; subcommand: string | null; args: readonly Word[]; key: string } | { ok: false; reason: string };

function wordsOf(command: string, shell: ShellTool): Word[] | string {
  if (SHELL_META.test(command)) return 'compound command or one with a substitution, an expansion or a redirection';
  if (command.includes("''") || command.includes('""')) return 'an empty or doubled quote';
  const words: Word[] = [];
  let current: Word | null = null;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote !== null) {
      if (char === quote) { quote = null; continue; }
      if (shell === 'Bash' && quote === '"' && char === '\\' && (command[index + 1] === '\\' || command[index + 1] === '"')) return 'an escape inside double quotes';
      current!.text += char;
      continue;
    }
    if (char === ' ' || char === '\t') { if (current) words.push(current); current = null; continue; }
    if (char === "'" || char === '"') {
      // PowerShell quotes a whole word or nothing: a quote inside a word is read differently than it looks.
      if (shell === 'PowerShell' && current !== null) return 'a quote inside a word';
      current ??= { text: '', quoted: false, wholeQuoted: true, glob: false, tilde: false };
      current.quoted = true;
      quote = char;
      continue;
    }
    if (shell === 'PowerShell' && current !== null && current.wholeQuoted && current.quoted) return 'a word that goes on after its closing quote';
    if (shell === 'Bash' && char === '\\') return 'a backslash outside quotes (an escape in Bash; quote a Windows path)';
    current ??= { text: '', quoted: false, wholeQuoted: false, glob: false, tilde: false };
    if (/[*?[\]]/u.test(char)) current.glob = true;
    if (char === '~' && (current.text === '' || /[=:]$/u.test(current.text))) current.tilde = true;
    current.text += char;
  }
  if (quote !== null) return 'an unclosed quote';
  if (current) words.push(current);
  return words;
}

export function readShell(command: unknown, shell: ShellTool = 'Bash'): ShellLine {
  if (typeof command !== 'string' || command.trim() === '') return { ok: false, reason: 'no command line' };
  const words = wordsOf(command, shell);
  if (typeof words === 'string') return { ok: false, reason: words };
  const [first, ...rest] = words;
  if (!first || first.quoted) return { ok: false, reason: 'the program is not a plain name' };
  const program = first.text.toLowerCase().replace(/\.exe$/u, '');
  if (!PROGRAM_NAME.test(program)) return { ok: false, reason: 'the program is not a plain name' };
  const rule = Object.hasOwn(SHELL_ALLOWLIST[shell], program) ? SHELL_ALLOWLIST[shell][program] : undefined;
  if (!rule?.subcommands) return { ok: true, program, subcommand: null, args: rest, key: rule?.key ?? program };
  const [next, ...args] = rest;
  const subcommand = next && !next.quoted ? next.text.toLowerCase() : '';
  if (!SUBCOMMAND_NAME.test(subcommand)) return { ok: false, reason: `no readable subcommand after ${program}` };
  return { ok: true, program, subcommand, args, key: `${rule.key} ${subcommand}` };
}

// ---------------------------------------------------------------------------------------------------------------------
// The allowlist of the shell tools: programs, and per program the subcommands and flags that only read, locally, inside the worktree. Each
// flag names the kind of its value; an operand is a path, a pattern, a git revision or path, or a plain word, as the program reads it.

type ValueKind = 'number' | 'word' | 'pattern' | 'path';
type Flag = { value: ValueKind | null; optional: boolean; givesPattern: boolean; namesOnly: boolean };
type Operands = 'none' | 'words' | 'paths' | 'pattern-paths' | 'git' | 'git-pattern';
export type ProgramRule = {
  key: string; operands: Operands; flags: Readonly<Record<string, Flag>>;
  /** Short flags without a value that may be written together: `ls -la`. */
  clusters?: string;
  /** `-5` is a count: `git log -5`, `head -5`. */
  countShort?: boolean;
  /** PowerShell cmdlet parameters: `-Name value` or `-Name:value`, any case, the full name only. */
  parameters?: boolean;
  subcommands?: Readonly<Record<string, ProgramRule>>;
  /**
   * The program reads the content of every file below a folder operand (`rg`), or of the same-named files of two folders (`diff a b`), and
   * the hidden and credential files with them: it is wide only when every operand is provably one file (`isRegularFile`), or when a flag
   * that lists names only is given (`--files`). With no operand it searches the working folder: exact-only.
   */
  traverses?: boolean;
};

// A compact list: `--name` takes no value, `--name=kind` takes one (attached or the next word), `--name?=kind` takes one only attached,
// a trailing `+` means the flag gives the pattern, so every operand is a path, and a trailing `^` that the flag lists names only, so the
// program reads no content (`rg --files`).
function flagsOf(...specs: string[]): Record<string, Flag> {
  const flags: Record<string, Flag> = {};
  for (const item of specs.join(' ').trim().split(/\s+/u)) {
    if (item === '') continue;
    const match = /^([^=?+^]+)(\?)?(?:=(number|word|pattern|path))?(\+)?(\^)?$/u.exec(item);
    if (!match) throw new Error(`bad flag spec ${item}`);
    flags[match[1]!] = { value: (match[3] as ValueKind | undefined) ?? null, optional: match[2] === '?', givesPattern: match[4] === '+', namesOnly: match[5] === '^' };
  }
  return flags;
}
const rule = (key: string, operands: Operands, flags: string, extra: Partial<ProgramRule> = {}): ProgramRule => ({ key, operands, flags: flagsOf(flags), ...extra });

const GIT_REVS = '--all --branches --tags --remotes --first-parent --merges --no-merges --reverse --date-order --topo-order --author-date-order --boundary --left-right --cherry-pick --cherry-mark --ancestry-path --full-history --simplify-by-decoration --no-walk --parents --children -n=number --max-count=number --skip=number --since=word --until=word --after=word --before=word --author=word --committer=word --grep=word --all-match --invert-grep -i --regexp-ignore-case -E --extended-regexp -F --fixed-strings --max-parents=number --min-parents=number';
const GIT_DIFF = '-p -u --patch --no-patch -s --raw --stat?=word --shortstat --numstat --dirstat?=word --compact-summary --summary --name-only --name-status --patch-with-stat --patch-with-raw -z --color?=word --no-color --word-diff?=word --color-words?=word --color-moved?=word --no-renames -M?=word --find-renames?=word -C?=word --find-copies?=word -B?=word --break-rewrites?=word -D --irreversible-delete -l=number -U=number --unified=number --minimal --patience --histogram --diff-algorithm=word --indent-heuristic --no-indent-heuristic -w --ignore-all-space -b --ignore-space-change --ignore-space-at-eol --ignore-blank-lines --ignore-cr-at-eol --ignore-submodules?=word --no-ext-diff --no-textconv --abbrev?=number --full-index --binary --no-prefix --src-prefix=word --dst-prefix=word --relative?=word --exit-code --quiet --check --diff-filter=word -S=word -G=word --pickaxe-all --pickaxe-regex -R -a --text -W --function-context --inter-hunk-context=number --cached --staged --merge-base';
const GIT_FORMAT = '--oneline --graph --decorate?=word --no-decorate --abbrev-commit --no-abbrev-commit --format=word --pretty?=word --date=word --relative-date --source --log-size --use-mailmap --no-mailmap --mailmap --no-notes -m -c --cc --combined-all-paths --root --follow -t -r --full-diff';

// What the git subcommands that print file content need to know about their flags (rights/git-reads.ts): which flags only choose what is
// read, which cannot make a call print content, which choose a names-only output. A flag of the allowlist outside the second set (`-p`, `-U`,
// `-S`, `--check`, `-c`, `--word-diff`...) makes the call a content reader, so a flag added to the lists above is judged content until named here.
const namesOf = (spec: string): string[] => Object.keys(flagsOf(spec));
const GIT_NAMES_FORMAT = ['--no-patch', '-s', '--raw', '--stat', '--shortstat', '--numstat', '--dirstat', '--compact-summary', '--summary', '--name-only', '--name-status'];
const GIT_FLAG_SETS: GitFlagSets = {
  keep: new Set([...namesOf(GIT_REVS), '--cached', '--staged', '--merge-base', '--root']),
  namesFormat: new Set(GIT_NAMES_FORMAT),
  namesOk: new Set([
    ...namesOf(GIT_REVS), ...namesOf(GIT_FORMAT).filter(name => !['-c', '--cc', '--combined-all-paths'].includes(name)), ...GIT_NAMES_FORMAT,
    '-z', '--color', '--no-color', '--no-renames', '-M', '--find-renames', '-C', '--find-copies', '-B', '--break-rewrites', '-D', '--irreversible-delete', '-l', '--abbrev', '--full-index',
    '--diff-filter', '--no-ext-diff', '--no-textconv', '--ignore-submodules', '--cached', '--staged', '--merge-base', '--exit-code', '--quiet', '--no-commit-id',
  ]),
};

const GIT: ProgramRule = rule('git', 'none', '', {
  subcommands: {
    status: rule('git status', 'git', '-s --short -b --branch --porcelain?=word --long -v --verbose -u?=word --untracked-files?=word --ignored?=word -z --show-stash --ahead-behind --no-ahead-behind --renames --no-renames --find-renames?=word', { clusters: 'sbvz' }),
    diff: rule('git diff', 'git', GIT_DIFF),
    log: rule('git log', 'git', `${GIT_REVS} ${GIT_DIFF} ${GIT_FORMAT}`, { countShort: true }),
    show: rule('git show', 'git', `${GIT_DIFF} ${GIT_FORMAT}`),
    'diff-tree': rule('git diff-tree', 'git', `${GIT_DIFF} ${GIT_FORMAT} --no-commit-id`),
    shortlog: rule('git shortlog', 'git', `${GIT_REVS} -s -e --summary --numbered --email --group=word`, { clusters: 'sne' }),
    'rev-list': rule('git rev-list', 'git', `${GIT_REVS} --count --oneline --abbrev-commit --timestamp`, { countShort: true }),
    'rev-parse': rule('git rev-parse', 'git', '--abbrev-ref?=word --short?=number --verify -q --quiet --show-toplevel --show-prefix --show-cdup --git-dir --git-common-dir --absolute-git-dir --is-inside-work-tree --is-inside-git-dir --is-bare-repository --is-shallow-repository --symbolic --symbolic-full-name --all --branches --tags --remotes --default=word --show-object-format'),
    'ls-files': rule('git ls-files', 'git', '-c -d -m -o -i -s -u -k -z -t -v -f --cached --deleted --modified --others --ignored --stage --unmerged --killed --directory --no-empty-directory --exclude-standard --full-name --error-unmatch --eol --deduplicate --abbrev?=number -x=pattern --exclude=pattern', { clusters: 'cdmoiszt' }),
    'ls-tree': rule('git ls-tree', 'git', '-r -t -d -z -l --long --name-only --name-status --object-only --full-name --full-tree --abbrev?=number --format=word', { clusters: 'rtdzl' }),
    blame: rule('git blame', 'git', '-b -c -l -s -t -e -f -n -p -w --root --show-stats --porcelain --line-porcelain --incremental --show-name --show-number --show-email -L=word -M?=word -C?=word --date=word --abbrev=number --since=word --first-parent'),
    'merge-base': rule('git merge-base', 'git', '--all --octopus --independent --is-ancestor --fork-point'),
    grep: rule('git grep', 'git-pattern', '-n -i -w -l -L -c -v -h -H -E -F -G -P -I -o -p -W -z -q --line-number --ignore-case --word-regexp --files-with-matches --name-only --files-without-match --count --invert-match --extended-regexp --basic-regexp --fixed-strings --perl-regexp --only-matching --show-function --function-context --null --quiet --cached --heading --break --full-name --column --all-match --and --or --not --no-color --color?=word --no-textconv -e=pattern+ -A=number -B=number -C=number --after-context=number --before-context=number --context=number --max-depth=number -m=number --max-count=number --threads=number', { clusters: 'nilLcvhHEFGPIowWzq' }),
    describe: rule('git describe', 'git', '--tags --all --always --long --exact-match --first-parent --contains --abbrev=number --candidates=number --match=pattern --exclude=pattern --dirty?=word --broken?=word'),
    'cat-file': rule('git cat-file', 'git', '-t -s -p -e'),
    'show-ref': rule('git show-ref', 'git', '--heads --tags --branches --head -d --dereference -s --hash?=number --abbrev?=number --verify -q --quiet --exists'),
  },
});
const RG = rule('rg', 'pattern-paths', '-e=pattern+ -f=path+ -g=pattern -t=word -T=word -A=number -B=number -C=number -m=number -M=number -d=number -j=number --regexp=pattern+ --file=path+ --glob=pattern --iglob=pattern --type=word --type-not=word --after-context=number --before-context=number --context=number --max-count=number --max-columns=number --max-depth=number --threads=number --sort=word --sortr=word --files+^ --type-list+^ --count --count-matches --files-with-matches --files-without-match --line-number --no-line-number --ignore-case --smart-case --case-sensitive --fixed-strings --word-regexp --line-regexp --invert-match --only-matching --json --vimgrep --heading --no-heading --with-filename --no-filename --multiline --trim --stats --column --byte-offset --null --text --pcre2 --no-messages --quiet --color=word', { clusters: 'inlcwvxFSsoUNaqHIbP0', traverses: true });

const BASH: Readonly<Record<string, ProgramRule>> = {
  git: GIT,
  rg: RG,
  pwd: rule('pwd', 'none', '-L -P'),
  echo: rule('echo', 'words', '', { clusters: 'neE' }),
  ls: rule('ls', 'paths', '--all --almost-all --human-readable --recursive --reverse --directory --classify', { clusters: 'aAlhRrtSs1dFpiQgGomcCxXUnv' }),
  cat: rule('cat', 'paths', '--number --number-nonblank --show-all --show-ends --show-tabs --squeeze-blank', { clusters: 'AbeEnstTuv' }),
  head: rule('head', 'paths', '-n=number -c=number --lines=number --bytes=number -q -v --quiet --silent --verbose', { countShort: true }),
  tail: rule('tail', 'paths', '-n=number -c=number --lines=number --bytes=number -q -v --quiet --silent --verbose', { countShort: true }),
  wc: rule('wc', 'paths', '--lines --words --bytes --chars --max-line-length', { clusters: 'lwcmL' }),
  // No -r or -R: grep would read every file below a folder, dotfiles (`.env`) included, and a folder operand alone is an error. `rg` and `diff` read a
  // folder (rg skips hidden files only until a glob of its own includes them, and not `credentials.json`), so they are `traverses` rules.
  grep: rule('grep', 'pattern-paths', '-e=pattern+ -f=path+ -m=number -A=number -B=number -C=number --regexp=pattern+ --file=path+ --max-count=number --after-context=number --before-context=number --context=number --ignore-case --line-number --files-with-matches --files-without-match --count --word-regexp --invert-match --line-regexp --with-filename --no-filename --only-matching --extended-regexp --fixed-strings --basic-regexp --no-messages --quiet --silent --text', { clusters: 'inlLcwvxHhoEFGsqZa' }),
  find: rule('find', 'paths', '-name=pattern -iname=pattern -path=pattern -ipath=pattern -wholename=pattern -iwholename=pattern -regex=pattern -iregex=pattern -type=word -maxdepth=number -mindepth=number -newer=path -size=word -mtime=word -mmin=word -atime=word -amin=word -ctime=word -cmin=word -empty -print -print0 -not ! -a -o -and -or -prune -true -false -readable -writable -executable -depth -xdev -mount'),
  diff: rule('diff', 'paths', '-U=number --unified=number --brief --report-identical-files --ignore-case --ignore-all-space --ignore-space-change --ignore-blank-lines --text --side-by-side --new-file', { clusters: 'uqswbBiNaty', traverses: true }),
};

const GET_CHILD_ITEM = rule('get-childitem', 'paths', '-path=path -literalpath=path -filter=pattern -include=pattern -exclude=pattern -recurse -depth=number -file -directory -hidden -force -name -readonly -system -attributes=word', { parameters: true });
const GET_CONTENT = rule('get-content', 'paths', '-path=path -literalpath=path -totalcount=number -head=number -first=number -tail=number -last=number -raw -encoding=word -readcount=number -delimiter=word', { parameters: true });
const SELECT_STRING = rule('select-string', 'pattern-paths', '-pattern=pattern+ -path=path -literalpath=path -simplematch -casesensitive -context=word -list -notmatch -allmatches -quiet -raw -noemphasis -encoding=word', { parameters: true });
const GET_LOCATION = rule('get-location', 'none', '', { parameters: true });
const TEST_PATH = rule('test-path', 'paths', '-path=path -literalpath=path -pathtype=word -isvalid', { parameters: true });
const WRITE_OUTPUT = rule('write-output', 'words', '-noenumerate', { parameters: true });
const POWERSHELL: Readonly<Record<string, ProgramRule>> = {
  git: GIT, rg: RG,
  'get-childitem': GET_CHILD_ITEM, gci: GET_CHILD_ITEM, ls: GET_CHILD_ITEM, dir: GET_CHILD_ITEM,
  'get-content': GET_CONTENT, gc: GET_CONTENT, cat: GET_CONTENT, type: GET_CONTENT,
  'select-string': SELECT_STRING, sls: SELECT_STRING,
  'get-location': GET_LOCATION, gl: GET_LOCATION, pwd: GET_LOCATION,
  'test-path': TEST_PATH,
  'write-output': WRITE_OUTPUT, write: WRITE_OUTPUT, echo: WRITE_OUTPUT,
};

/** The allowlist, per shell tool: a program name as typed (lower case, no `.exe`) to its rule. A PowerShell alias names the cmdlet's rule. */
export const SHELL_ALLOWLIST: Readonly<Record<ShellTool, Readonly<Record<string, ProgramRule>>>> = { Bash: BASH, PowerShell: POWERSHELL };

// The danger families: only the words of the reason a call is exact-only. The decision is the allowlist; a program missing here is still
// exact-only when it is not on the allowlist.
const DANGER_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  'deletes or overwrites': ['rm', 'rmdir', 'del', 'erase', 'rd', 'unlink', 'shred', 'rimraf', 'remove-item', 'ri', 'mv', 'move', 'move-item', 'mi', 'rename-item', 'ren', 'rni', 'dd', 'truncate', 'mkfs', 'format', 'diskpart', 'tee', 'cp', 'copy', 'copy-item', 'cpi', 'set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content', 'clc', 'new-item', 'ni', 'robocopy', 'xcopy', 'tar', 'unzip', 'expand-archive', 'ln', 'mklink', 'sed', 'sort'], // removal-guard: data-only
  'changes rights or runs as another user': ['chmod', 'chown', 'chgrp', 'icacls', 'takeown', 'cacls', 'sudo', 'su', 'doas', 'runas', 'passwd', 'reg', 'crontab', 'schtasks'],
  'touches credentials': ['gpg', 'ssh-keygen', 'ssh-add', 'keytool', 'cmdkey', 'security', 'pass', 'op', 'aws', 'gcloud', 'az'],
  'stops processes or the machine': ['kill', 'killall', 'pkill', 'taskkill', 'stop-process', 'spps', 'shutdown', 'reboot', 'restart-computer', 'stop-computer'],
  'reaches the network': ['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'ssh', 'scp', 'sftp', 'rsync', 'ftp', 'nc', 'ncat', 'netcat', 'telnet', 'certutil', 'bitsadmin'],
  'installs or builds, fetching and running code': ['pip', 'pip3', 'pipx', 'uv', 'conda', 'gem', 'apt', 'apt-get', 'yum', 'dnf', 'brew', 'choco', 'winget', 'scoop', 'npx', 'bunx', 'pnpx', 'npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'dotnet', 'mvn', 'gradle', 'make', 'cmake', 'msbuild'],
  'publishes or changes infrastructure': ['gh', 'docker', 'podman', 'kubectl', 'helm', 'terraform'],
  'runs code or another program': ['sh', 'bash', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh', 'wsl', 'eval', 'exec', 'env', 'xargs', 'nohup', 'start', 'start-process', 'saps', 'start-job', 'measure-command', 'foreach-object', 'where-object', 'invoke-expression', 'iex', 'invoke-command', 'icm', 'source', 'awk', 'gawk', 'command', 'builtin', 'nice', 'timeout', 'time', 'watch', 'stdbuf', 'setsid', 'node', 'python', 'python3', 'py', 'perl', 'ruby', 'php', 'deno', 'tsx', 'ts-node'],
};
const DANGER_FAMILY = new Map(Object.entries(DANGER_FAMILIES).flatMap(([reason, programs]) => programs.map(program => [program, reason] as const)));

function bashExpands(word: Word): string | undefined {
  if (word.tilde) return `${word.text}: a ~ the shell expands to the home folder`;
  return undefined;
}

function shellPathProblem(word: Word, shell: ShellTool, bound: PathBound): string | undefined {
  if (shell === 'Bash' && word.glob) return `${word.text}: a glob the shell expands`;
  if (shell === 'Bash') { const expands = bashExpands(word); if (expands) return expands; }
  if (shell === 'PowerShell' && /[*?[\],]/u.test(word.text)) return `${word.text}: a wildcard or a list PowerShell expands`;
  const problem = pathProblem(word.text, bound, false);
  return problem ? `${word.text}: ${problem}` : undefined;
}

// A git operand is a revision, a path, or `revision:path`; git keeps it inside the repository, so the code checks only what can leave it or
// name a secret: an absolute path, a `..`, a home path, a secret name.
function gitOperandProblem(word: Word, shell: ShellTool, bound: PathBound): string | undefined {
  if (shell === 'Bash' && word.glob) return `${word.text}: a glob the shell expands`;
  if (shell === 'Bash') { const expands = bashExpands(word); if (expands) return expands; }
  if (shell === 'PowerShell' && word.text.includes(',')) return `${word.text}: a list PowerShell expands`;
  if (word.text.startsWith('~')) return `${word.text}: a path from the home folder`;
  if (/^(?:[A-Za-z]:|[\\/])/u.test(word.text)) { const problem = pathProblem(word.text, bound, false); return problem ? `${word.text}: ${problem}` : undefined; }
  for (const segment of word.text.split(/[\\/:]+/u)) {
    if (segment === '..') return `${word.text}: a path that climbs out with ..`;
    if (isSecretName(segment)) return `${word.text}: names a credential or a secret`;
  }
  return undefined;
}

function valueProblem(kind: ValueKind, word: Word, attached: boolean, shell: ShellTool, bound: PathBound): string | undefined {
  if (kind === 'path') return shellPathProblem(word, shell, bound);
  if (shell === 'Bash') {
    const expands = bashExpands(word);
    if (expands) return expands;
    // `--name=a*` expands only to words that start with `--name=`, so the flag stays the same; a separate word may expand to anything.
    if (word.glob && !attached) return `${word.text}: a glob the shell expands`;
  }
  if (kind === 'number' && !/^\d+$/u.test(word.text)) return `${word.text}: not a number`;
  return undefined;
}

function operandsProblem(rule: ProgramRule, operands: readonly Word[], patternGiven: boolean, namesOnly: boolean, shell: ShellTool, bound: PathBound): string | undefined {
  if (rule.operands === 'none') return operands.length === 0 ? undefined : `${rule.key} takes no operand`;
  let rest = operands;
  if ((rule.operands === 'pattern-paths' || rule.operands === 'git-pattern') && !patternGiven && rest.length > 0) {
    const problem = valueProblem('pattern', rest[0]!, false, shell, bound);
    if (problem) return problem;
    rest = rest.slice(1);
  }
  for (const word of rest) {
    const problem = rule.operands === 'words' ? valueProblem('word', word, false, shell, bound)
      : rule.operands === 'git' || rule.operands === 'git-pattern' ? gitOperandProblem(word, shell, bound)
        : shellPathProblem(word, shell, bound);
    if (problem) return problem;
  }
  if (rule.traverses && !namesOnly) {
    // Every operand is already inside the worktree and not a secret by name; what is left is that it is not a folder (the folder's own
    // hidden and credential files) and that there is one at all (with none the program reads the working folder).
    if (rest.length === 0) return `${rule.key}: ${FOLDER_SEARCH}, and no file is named`;
    const folder = rest.find(word => !isRegularFile(word.text, bound));
    if (folder) return `${folder.text}: ${FOLDER_SEARCH}, and this is not provably one file`;
  }
  return undefined;
}

/** `sink` (git only): the flags with the words each took and the operands, as the code read them, for rights/git-reads.ts. */
function argsProblem(rule: ProgramRule, args: readonly Word[], shell: ShellTool, bound: PathBound, sink?: GitParsed): string | undefined {
  const parameters = rule.parameters === true;
  const operands: Word[] = [];
  let patternGiven = false, namesOnly = false, flagsEnded = false;
  const note = (name: string, ...words: Word[]): void => { sink?.flags.push({ name, words: words.map(word => word.text) }); };
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    const text = word.text;
    if (!flagsEnded && !parameters && text === '--' && !word.quoted) { flagsEnded = true; if (sink) sink.separatorAt = operands.length; continue; }
    const looksLikeFlag = !flagsEnded && ((text.startsWith('-') && text !== '-') || (!word.quoted && Object.hasOwn(rule.flags, text)));
    if (!looksLikeFlag) { operands.push(word); continue; }
    // A quoted `-Name` is a positional string to PowerShell, not a parameter: what it means depends on the cmdlet.
    if (parameters && word.quoted) return `${text}: a quoted parameter name`;
    let name = text, attached: string | undefined;
    const separator = parameters ? text.indexOf(':') : text.startsWith('--') ? text.indexOf('=') : -1;
    if (separator > 0) { name = text.slice(0, separator); attached = text.slice(separator + 1); }
    const lookup = parameters ? name.toLowerCase() : name;
    let flag = Object.hasOwn(rule.flags, lookup) ? rule.flags[lookup] : undefined;
    if (!flag && !parameters && !text.startsWith('--')) {
      if (rule.countShort && /^-\d+$/u.test(text)) { note(text, word); continue; }
      const head = text.slice(0, 2);
      const headFlag = Object.hasOwn(rule.flags, head) ? rule.flags[head] : undefined;
      if (headFlag && headFlag.value !== null && text.length > 2) { flag = headFlag; name = head; attached = text.slice(2); }
      else if (rule.clusters && text.length > 1 && [...text.slice(1)].every(letter => rule.clusters!.includes(letter))) { note(text, word); continue; }
    }
    if (!flag) return `${name}: not on the allowlist of ${rule.key}`;
    if (flag.givesPattern) patternGiven = true;
    if (flag.namesOnly) namesOnly = true;
    if (flag.value === null) {
      if (attached !== undefined) return `${name} takes no value`;
      note(name, word);
      continue;
    }
    if (attached !== undefined) {
      const problem = valueProblem(flag.value, { ...word, text: attached }, true, shell, bound);
      if (problem) return `${name}: ${problem}`;
      note(name, word);
      continue;
    }
    if (flag.optional) { note(name, word); continue; }
    const value = args[index + 1];
    if (!value) return `${name} has no value`;
    index += 1;
    const problem = valueProblem(flag.value, value, false, shell, bound);
    if (problem) return `${name}: ${problem}`;
    note(name, word, value);
  }
  const problem = operandsProblem(rule, operands, patternGiven, namesOnly, shell, bound);
  if (problem === undefined && sink) {
    // The pattern of `git grep` (the first operand when no `-e` gave one) is not an operand of the file or revision kind.
    const patternTaken = (rule.operands === 'pattern-paths' || rule.operands === 'git-pattern') && !patternGiven && operands.length > 0;
    sink.operands = operands.slice(patternTaken ? 1 : 0).map(word => word.text);
    const separatorAt = sink.separatorAt === null ? null : sink.separatorAt - (patternTaken ? 1 : 0);
    sink.separatorAt = separatorAt;
    sink.unreadable = separatorAt !== null && separatorAt < 0;
  }
  return problem;
}

async function shellCallProblem(shell: ShellTool, command: unknown, bound: PathBound): Promise<string | undefined> {
  const line = readShell(command, shell);
  if (!line.ok) return line.reason;
  const rule = Object.hasOwn(SHELL_ALLOWLIST[shell], line.program) ? SHELL_ALLOWLIST[shell][line.program] : undefined;
  if (!rule) {
    const family = DANGER_FAMILY.get(line.program);
    return family ? `${line.program} ${family}` : `${line.program} is not on the allowlist of the wide widths`;
  }
  const sub = rule.subcommands && line.subcommand !== null ? (Object.hasOwn(rule.subcommands, line.subcommand) ? rule.subcommands[line.subcommand] : undefined) : rule;
  if (!sub) return `${line.key} is not on the allowlist of the wide widths`;
  if (line.program !== 'git' || line.subcommand === null) return argsProblem(sub, line.args, shell, bound);
  const parsed = newGitParsed();
  return argsProblem(sub, line.args, shell, bound, parsed) ?? await gitReadProblem(line.subcommand, parsed, visibleWorktree(bound), GIT_FLAG_SETS, bound.git);
}

/** The worktree as a folder git can be asked in, or undefined where it is not on this machine (the same visibility as `linkProblem` and `isRegularFile`). */
function visibleWorktree(bound: PathBound): string | undefined {
  const root = rootOf(bound);
  if (!root || (root.style === 'win') !== (process.platform === 'win32')) return undefined;
  try { return fs.statSync(root.text).isDirectory() ? root.text : undefined; } catch { return undefined; }
}

const SHELL_INPUT_FIELDS = new Set(['command', 'description', 'timeout', 'run_in_background']);

/**
 * Why the call may be covered by an exact grant only, or undefined when a wider grant may cover it: a shell line whose every part is on the
 * allowlist, or a file-tool call whose every path is inside the task's worktree and is not a secret (or, for a write, configuration).
 * Asynchronous because judging a git call may ask git (rights/git-reads.ts), and the API never waits for a child process with its event loop.
 *
 * The answer is kept per call object and worktree for as long as the call object lives, so that the one request that reads the call several
 * times (the reading of its widths, then the check against each live grant) asks git once, and calls that run at the same time share one asking.
 * A call object is made per request (api/handlers/rights.ts) and never changed after it is read, so nothing outlives its request.
 */
export function exactOnlyBecause(call: Right, bound: PathBound = {}): Promise<string | undefined> {
  const where = bound.worktree ?? '';
  let known = settled.get(call);
  if (!known) settled.set(call, known = new Map());
  let answer = known.get(where);  if (!answer) {
    const mine = known;
    known.set(where, answer = judge(call, bound).catch(error => { mine.delete(where); throw error; }));
  }
  return answer;
}

const settled = new WeakMap<Right, Map<string, Promise<string | undefined>>>();

async function judge(call: Right, bound: PathBound): Promise<string | undefined> {
  const tool = toolCallOf(call);
  if (!tool) return 'not a tool call';
  if (!WIDE_TOOLS.has(tool.tool)) return `${tool.tool} is judged call by call`;
  if (isShellTool(tool.tool)) {
    const extra = Object.keys(tool.input).find(key => !SHELL_INPUT_FIELDS.has(key));
    if (extra !== undefined) return `input field ${extra} is not read`;
    return shellCallProblem(tool.tool, tool.input.command, bound);
  }
  return fileCallProblem(FILE_TOOLS[tool.tool]!, tool.input, bound);
}

// ---------------------------------------------------------------------------------------------------------------------

export type ResolvedScope = { scope: GrantScope; key: string | null; narrowedBecause?: string };
const exact = (narrowedBecause?: string): ResolvedScope => ({ scope: 'exact', key: null, ...(narrowedBecause === undefined ? {} : { narrowedBecause }) });

/**
 * The width the code stores for the width the engineer chose, for the call the request names. It is never wider than the engineer chose and
 * is `exact` whenever the call is not positively known to be safe (`exactOnlyBecause`), and for a command width on a tool that has no command
 * line. Narrowing is not a refusal: the grant is still given, for the call itself.
 */
export async function resolveScope(call: Right, chosen: GrantScope | undefined, bound: PathBound = {}): Promise<ResolvedScope> {
  if (chosen === undefined || chosen === 'exact') return exact();
  const why = await exactOnlyBecause(call, bound);
  if (why !== undefined) return exact(why);
  const tool = toolCallOf(call)!;
  if (chosen === 'tool') return { scope: 'tool', key: tool.tool };
  if (!isShellTool(tool.tool)) return exact('command scope is for a shell tool');
  const line = readShell(tool.input.command, tool.tool);
  return line.ok ? { scope: 'command', key: line.key } : exact(line.reason);
}

/** Whether a stored scope with its key covers the call; the same allowlist and path bound as `resolveScope`, applied to the call itself. */
export async function grantCovers(grant: { right: Right; scope: string | null | undefined; scopeKey: string | null | undefined }, call: Right, bound: PathBound = {}): Promise<boolean> {
  if (grant.scope !== 'command' && grant.scope !== 'tool') return false;
  const held = toolCallOf(grant.right), asked = toolCallOf(call);
  if (!held || !asked || held.tool !== asked.tool || grant.scopeKey == null) return false;
  // The width is compared first: judging a call may ask git (rights/git-reads.ts), which a grant of another tool or program never needs.
  if (grant.scope === 'tool') return grant.scopeKey === asked.tool && await exactOnlyBecause(call, bound) === undefined;
  if (!isShellTool(asked.tool)) return false;
  const line = readShell(asked.input.command, asked.tool);
  return line.ok && line.key === grant.scopeKey && await exactOnlyBecause(call, bound) === undefined;
}
