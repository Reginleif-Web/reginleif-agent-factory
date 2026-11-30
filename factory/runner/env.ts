// The agent's environment is built from an allowlist, never copied whole from the runner (security T5, T6).
// Anything not named here is absent in the agent, so a credential in the runner's environment cannot leak into it.

/** Names every agent needs to find its tools and its home. Matched case-insensitively on Windows. */
export const BASE_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'USER',
  'USERNAME',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
];

/**
 * Names that never reach an agent, whether copied from the runner's environment or given as literals in the spec:
 * the same families Rig drops from a child's environment (Claude and Anthropic credentials, the Telegram hub).
 */
const DENIED_PREFIXES: readonly string[] = ['CLAUDE', 'ANTHROPIC_', 'TELEGRAM_HUB_'];

export function isDeniedEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return DENIED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export interface AgentEnvInput {
  /** The runner's own environment. */
  base: Readonly<Record<string, string | undefined>>;
  /** Extra names the spec asks to copy from `base`. */
  envAllow: readonly string[];
  /** Literals the adapter chose (not credentials); applied last, replacing a copied variable of the same name. */
  env: Readonly<Record<string, string>>;
  caseInsensitive?: boolean;
}

export function buildAgentEnv(input: AgentEnvInput): Record<string, string> {
  const insensitive = input.caseInsensitive ?? process.platform === 'win32';
  const key = (name: string): string => (insensitive ? name.toUpperCase() : name);
  const wanted = new Set([...BASE_ENV_ALLOWLIST, ...input.envAllow].filter((name) => !isDeniedEnvName(name)).map(key));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.base)) {
    if (value !== undefined && wanted.has(key(name))) out[name] = value;
  }
  for (const [name, value] of Object.entries(input.env)) {
    // The denied families are refused here too: a spec file is a file on disk and must not carry such a value.
    if (isDeniedEnvName(name)) continue;
    // A literal replaces a copied variable of the same name, whatever its case on Windows.
    if (insensitive) for (const existing of Object.keys(out)) if (key(existing) === key(name)) delete out[existing];
    out[name] = value;
  }
  return out;
}
