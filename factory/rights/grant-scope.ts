import { GRANT_SCOPES, type GrantScope } from '../contracts/grant-scopes.ts';
import type { Right } from './check.ts';

// How wide a grant of the chief engineer is (governance.md "Rights", "The width of a grant"; the owner's product decision: the chief
// engineer chooses, so the same kind of call does not cost a new paid request each time). Three widths:
//   exact   the one call: the tool and its whole input, as before. The default and the only width of a dangerous call.
//   command a shell tool (Bash, PowerShell) with the same program and subcommand and any arguments: `git diff` covers `git diff --stat main`.
//           The stored key is the normalized program, plus the subcommand for the programs that have one: `git diff`, `ls`, `npm test`.
//   tool    the tool, with any input, for the rest of the task: `Read` of any file, `Bash` for any plain command.
// Everything here is code: the model's word for the width is data, `resolveScope` decides what is stored, and `grantCovers` decides what
// a stored grant covers, on every call, with the same danger rule again (a dangerous call is covered by an exact grant only).

export { GRANT_SCOPES, type GrantScope };

/** The tools that run a command line. Names as the permission hook sends them (modules.md, the permission hook). */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell']);
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite'];
const WRITE_TOOLS = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'];
/** The only tools a width above `exact` can name. Any other tool (the web, an agent, an MCP tool, a tool not known here) is judged call by call. */
export const WIDE_TOOLS: ReadonlySet<string> = new Set([...SHELL_TOOLS, ...READ_TOOLS, ...WRITE_TOOLS]);

/** modules.md, the permission hook: `action` `tool`, `target` the tool name, `conditions` exactly `{ tool_input }`, the tool's whole input. */
export function toolCallOf(call: Right): { tool: string; input: Record<string, unknown> } | undefined {
  const conditions: unknown = call.conditions;
  if (call.action !== 'tool' || call.target.length === 0 || typeof conditions !== 'object' || conditions === null || Array.isArray(conditions)) return undefined;
  if (Object.keys(conditions).length !== 1) return undefined;
  const input: unknown = Reflect.get(conditions, 'tool_input');
  return typeof input === 'object' && input !== null && !Array.isArray(input) ? { tool: call.target, input: input as Record<string, unknown> } : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// A shell command line, read conservatively. A command line is a program and its arguments, and nothing else: any character that
// lets a line do a second thing or hide a program (`;` `&` `|` a backtick `$` `(` `)` `<` `>` and a line break) makes it unreadable,
// even inside quotes. That refuses some harmless lines (`grep "a|b" file`): they are asked for exactly, never guessed at.

const SHELL_META = /[;&|`$()<>\r\n]/u;
const PROGRAM_NAME = /^[a-z][a-z0-9_+-]*$/u;
const SUBCOMMAND_NAME = /^[a-z][a-z0-9-]*$/u;

export type ShellLine = { ok: true; program: string; subcommand: string | null; args: readonly string[]; key: string } | { ok: false; reason: string };

/** Programs whose first argument is a subcommand, with the subcommands that are safe for a wide grant. Any other subcommand is a call of its own. */
export const SAFE_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(['status', 'diff', 'log', 'show', 'add', 'commit', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'describe', 'shortlog', 'grep', 'cat-file', 'show-ref', 'rev-list', 'merge-base', 'check-ignore', 'diff-tree', 'name-rev']),
  npm: new Set(['test', 't', 'ls', 'list', 'll', 'la', 'why', 'explain', 'outdated', 'view', 'info', 'root', 'prefix', 'bin']),
  pnpm: new Set(['test', 't', 'ls', 'list', 'why', 'outdated', 'view', 'info', 'root', 'bin']),
  yarn: new Set(['test', 'list', 'why', 'outdated', 'info']),
  bun: new Set(['test']),
  cargo: new Set(['build', 'check', 'test', 'clippy', 'fmt', 'doc', 'tree', 'metadata']),
  go: new Set(['build', 'test', 'vet', 'fmt', 'list', 'version']),
  dotnet: new Set(['build', 'test']),
};

export function readShell(command: unknown): ShellLine {
  if (typeof command !== 'string' || command.trim() === '') return { ok: false, reason: 'no command line' };
  if (SHELL_META.test(command)) return { ok: false, reason: 'compound command or one with a substitution or a redirection' };
  const [first = '', ...rest] = command.trim().split(/\s+/u);
  const program = first.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/u, '');
  if (!PROGRAM_NAME.test(program)) return { ok: false, reason: 'the program is not a plain name' };
  if (!Object.hasOwn(SAFE_SUBCOMMANDS, program)) return { ok: true, program, subcommand: null, args: rest, key: program };
  const subcommand = (rest[0] ?? '').toLowerCase();
  if (!SUBCOMMAND_NAME.test(subcommand)) return { ok: false, reason: `no readable subcommand after ${program}` };
  return { ok: true, program, subcommand, args: rest.slice(1), key: `${program} ${subcommand}` };
}

// ---------------------------------------------------------------------------------------------------------------------
// The danger rule. security.md "Dangerous operations" lists operations by action id, which names no shell line, so for a tool call the
// code classifies the call itself, conservatively: whatever deletes, publishes, rewrites history, touches credentials, reaches the
// network, installs, changes rights, stops processes, or runs another program the line does not name is dangerous; so is whatever the
// code cannot read completely. The list errs towards exact: a program missing from it is covered by a wide grant, so the list names
// the families, not single cases.

const DANGEROUS_PROGRAMS: Readonly<Record<string, readonly string[]>> = {
  'deletes or overwrites': ['rm', 'rmdir', 'del', 'erase', 'rd', 'unlink', 'shred', 'rimraf', 'remove-item', 'ri', 'mv', 'move', 'move-item', 'mi', 'rename-item', 'ren', 'dd', 'truncate', 'mkfs', 'format', 'diskpart', 'tee', 'cp', 'copy', 'copy-item', 'set-content', 'out-file', 'clear-content'],
  'changes rights or runs as another user': ['chmod', 'chown', 'chgrp', 'icacls', 'takeown', 'cacls', 'sudo', 'su', 'doas', 'runas', 'passwd', 'reg', 'crontab', 'schtasks'],
  'touches credentials': ['gpg', 'ssh-keygen', 'ssh-add', 'keytool', 'cmdkey', 'security', 'pass', 'op', 'aws', 'gcloud', 'az'],
  'stops processes or the machine': ['kill', 'killall', 'pkill', 'taskkill', 'stop-process', 'spps', 'shutdown', 'reboot', 'restart-computer', 'stop-computer'],
  'reaches the network': ['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'ssh', 'scp', 'sftp', 'rsync', 'ftp', 'nc', 'ncat', 'netcat', 'telnet'],
  'installs from the network': ['pip', 'pip3', 'pipx', 'uv', 'conda', 'gem', 'apt', 'apt-get', 'yum', 'dnf', 'brew', 'choco', 'winget', 'scoop', 'npx', 'bunx', 'pnpx'],
  'publishes or changes infrastructure': ['gh', 'docker', 'podman', 'kubectl', 'helm', 'terraform'],
  'runs another program that the line does not name': ['sh', 'bash', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh', 'eval', 'exec', 'env', 'xargs', 'nohup', 'start', 'start-process', 'invoke-expression', 'iex', 'invoke-command', 'icm', 'source', 'awk', 'gawk', 'command', 'builtin', 'nice', 'timeout', 'time', 'watch', 'stdbuf', 'setsid'],
};
const DANGEROUS_PROGRAM = new Map(Object.entries(DANGEROUS_PROGRAMS).flatMap(([reason, programs]) => programs.map(program => [program, reason] as const)));

// An argument that turns a harmless program into a dangerous one, for the programs that have it.
const INLINE_CODE = new Set(['node', 'python', 'python3', 'perl', 'ruby', 'php', 'bun', 'deno']);
const INLINE_CODE_FLAG = /^(?:--eval|--command|--print|-[A-Za-z]*[ecp][A-Za-z]*)$/u;
const FIND_ACTIONS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);
const GIT_FLAGS = ['--amend', '--force', '--force-with-lease', '--no-verify', '--output', '--hard', '--delete'];

// What a command line or a path names that holds a credential or a secret, and the places whose files make code run or change rights.
const SECRET_PATH = /(?:^|[\\/=])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.kube|id_(?:rsa|dsa|ecdsa|ed25519)[^\\/]*|credentials?(?:\.[^\\/]*)?|secrets?(?:\.[^\\/]*)?)(?:[\\/]|$)|\.(?:pem|pfx|p12|key|kdbx)$/iu;
const unquoted = (token: string): string => token.replace(/^["']+|["']+$/gu, '');
const CONFIG_PATH = /(?:^|[\\/])(?:\.git|\.github|\.claude|\.codex|\.raf|\.husky)(?:[\\/]|$)/iu;

function dangerOfShell(line: ShellLine & { ok: true }): string | undefined {
  const { program, subcommand, args } = line;
  const family = DANGEROUS_PROGRAM.get(program);
  if (family) return `${program} ${family}`;
  const safe = SAFE_SUBCOMMANDS[program];
  if (safe && !safe.has(subcommand ?? '')) return `${program} ${subcommand}: not a subcommand that is safe for a wide grant`;
  if (INLINE_CODE.has(program) && args.some(arg => INLINE_CODE_FLAG.test(arg))) return `${program} with inline code`;
  if (program === 'find' && args.some(arg => FIND_ACTIONS.has(arg))) return 'find that acts on what it finds';
  if (program === 'sed' && args.some(arg => /^-[a-z]*i/u.test(arg) || arg === '--in-place' || arg.startsWith('--in-place='))) return 'sed in place';
  if (program === 'sort' && args.some(arg => arg === '-o' || arg.startsWith('--output'))) return 'sort that writes a file';
  if (program === 'git' && args.some(arg => GIT_FLAGS.some(flag => arg === flag || arg.startsWith(`${flag}=`)) || (subcommand === 'add' && arg === '-f'))) return 'git that forces, rewrites history or writes outside the repository';
  if ([program, ...(subcommand === null ? [] : [subcommand]), ...args].some(token => SECRET_PATH.test(unquoted(token)))) return 'names a credential or a secret';
  return undefined;
}

const SHELL_INPUT_FIELDS = new Set(['command', 'description', 'timeout', 'run_in_background']);
const PATH_FIELDS = ['file_path', 'path', 'notebook_path'];

/** Why the call may be covered by an exact grant only, or undefined when a wider grant may cover it. Read the whole call: the tool and its whole input. */
export function dangerOfCall(call: Right): string | undefined {
  const tool = toolCallOf(call);
  if (!tool) return 'not a tool call';
  if (!WIDE_TOOLS.has(tool.tool)) return `${tool.tool} is judged call by call`;
  if (SHELL_TOOLS.has(tool.tool)) {
    const extra = Object.keys(tool.input).find(key => !SHELL_INPUT_FIELDS.has(key));
    if (extra !== undefined) return `input field ${extra} is not read`;
    const line = readShell(tool.input.command);
    return line.ok ? dangerOfShell(line) : line.reason;
  }
  for (const field of PATH_FIELDS) {
    const value = tool.input[field];
    if (value === undefined) continue;
    if (typeof value !== 'string') return `${field} is not a path`;
    if (SECRET_PATH.test(unquoted(value))) return 'names a credential or a secret';
    if (WRITE_TOOLS.includes(tool.tool) && CONFIG_PATH.test(value)) return 'writes into configuration that runs code or changes rights';
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------

export type ResolvedScope = { scope: GrantScope; key: string | null; narrowedBecause?: string };
const exact = (narrowedBecause?: string): ResolvedScope => ({ scope: 'exact', key: null, ...(narrowedBecause === undefined ? {} : { narrowedBecause }) });

/**
 * The width the code stores for the width the engineer chose, for the call the request names. It is never wider than the engineer chose and
 * is `exact` whenever the chosen width does not fit the call: a dangerous call, a command scope on a tool that has no command line, a
 * command line that cannot be read. Narrowing is not a refusal: the grant is still given, for the call itself.
 */
export function resolveScope(call: Right, chosen: GrantScope | undefined): ResolvedScope {
  if (chosen === undefined || chosen === 'exact') return exact();
  const danger = dangerOfCall(call);
  if (danger !== undefined) return exact(danger);
  const tool = toolCallOf(call)!;
  if (chosen === 'tool') return { scope: 'tool', key: tool.tool };
  if (!SHELL_TOOLS.has(tool.tool)) return exact('command scope is for a shell tool');
  const line = readShell(tool.input.command);
  return line.ok ? { scope: 'command', key: line.key } : exact(line.reason);
}

/** Whether a stored scope with its key can cover the call at all, whatever else the grant says; the right the grant was copied from names the tool. */
export function grantCovers(grant: { right: Right; scope: string | null | undefined; scopeKey: string | null | undefined }, call: Right): boolean {
  if (grant.scope !== 'command' && grant.scope !== 'tool') return false;
  const held = toolCallOf(grant.right), asked = toolCallOf(call);
  if (!held || !asked || held.tool !== asked.tool || grant.scopeKey == null) return false;
  if (dangerOfCall(call) !== undefined) return false;
  if (grant.scope === 'tool') return grant.scopeKey === asked.tool;
  const line = readShell(asked.input.command);
  return SHELL_TOOLS.has(asked.tool) && line.ok && line.key === grant.scopeKey;
}
