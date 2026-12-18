// Process identity is pid plus creation time, compared as an exact string. A pid alone is never enough: the system
// reuses pids, so a stored pid may belong to an unrelated process by the time someone looks at it (identity-recycle).
import { execFileHidden as execFile } from "../process-hygiene/hidden-process.ts";
import { readFile } from 'node:fs/promises';

export interface ProcessIdentity {
  pid: number;
  /** Opaque and exact; only equality is meaningful. Produced by one `ProcessTable` implementation per platform. */
  createdAt: string;
}

export type CreationTime =
  | { kind: 'ok'; createdAt: string }
  /** No process has this pid. */
  | { kind: 'gone' }
  /** The table could not answer. Never read as "gone": the caller must not conclude anything from it. */
  | { kind: 'unreadable'; error: string };

export interface ProcessTable {
  creationTime(pid: number): Promise<CreationTime>;
}

export type IdentityState =
  | 'alive'
  /** The pid is free: the process of this identity is gone. */
  | 'gone'
  /** The pid belongs to another process now. It is not the one asked about and is never touched. */
  | 'recycled'
  | 'unreadable';

/** One question to the table and its answer with the reason kept: an unreadable table never reaches a caller as a bare word. */
export type IdentityReading = { state: 'alive' | 'gone' | 'recycled' } | { state: 'unreadable'; error: string };

export async function identityReading(table: ProcessTable, identity: ProcessIdentity): Promise<IdentityReading> {
  const now = await table.creationTime(identity.pid);
  if (now.kind === 'gone') return { state: 'gone' };
  if (now.kind === 'unreadable') return { state: 'unreadable', error: now.error };
  return { state: now.createdAt === identity.createdAt ? 'alive' : 'recycled' };
}

/** The state alone, for a caller that has nothing to say about why a table could not answer (it then treats it as not known). */
export async function identityState(table: ProcessTable, identity: ProcessIdentity): Promise<IdentityState> {
  return (await identityReading(table, identity)).state;
}

/** Identity of a live process by pid, or null when it is gone or cannot be read. */
export async function identityOf(table: ProcessTable, pid: number): Promise<ProcessIdentity | null> {
  const now = await table.creationTime(pid);
  return now.kind === 'ok' ? { pid, createdAt: now.createdAt } : null;
}

export interface ProcessControl {
  /**
   * Kills the leader of a containment unit and everything in the unit. Windows: the tree of the launcher, which
   * closes its job object; POSIX: the process group the pid leads (safe after the leader exited, see below).
   */
  killTree(pid: number): Promise<void>;
}

export type KillOutcome = 'killed' | 'not-running' | 'recycled' | 'unreadable';

export type KillReading = { outcome: 'killed' | 'not-running' | 'recycled' } | { outcome: 'unreadable'; error: string };

/** Kills the tree only while the pid still has the recorded creation time; a recycled pid is left alone. The reason of an unreadable table is kept. */
export async function killReading(table: ProcessTable, control: ProcessControl, identity: ProcessIdentity): Promise<KillReading> {
  const reading = await identityReading(table, identity);
  if (reading.state === 'gone') return { outcome: 'not-running' };
  if (reading.state === 'recycled') return { outcome: 'recycled' };
  if (reading.state === 'unreadable') return { outcome: 'unreadable', error: reading.error };
  await control.killTree(identity.pid);
  return { outcome: 'killed' };
}

/** `killReading` for a caller that needs only the outcome. */
export async function killIdentity(table: ProcessTable, control: ProcessControl, identity: ProcessIdentity): Promise<KillOutcome> {
  return (await killReading(table, control, identity)).outcome;
}

/**
 * How long one question to the system (a PowerShell start and a lookup) may take before it is cut off and read as unreadable.
 * Measured on the owner's machine (Windows 11) under light load: 0.25 s one at a time, 0.9 s with 16 in parallel. The machine runs under
 * heavy sustained load as a normal condition, where a read takes many times that, so the bound is about 80 times the idle read. A cut-off read is unreadable, and the callers that decide something from the table ask again (worker/recovery.ts, ensureUnitDead).
 */
export const TABLE_READ_TIMEOUT_MS = 20_000;

function run(file: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { windowsHide: true, timeout: TABLE_READ_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (error === null) return resolve({ code: 0, stdout, stderr });
      const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
      if (typeof code === 'number') return resolve({ code, stdout, stderr });
      reject(error);
    });
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Why a started program gave no answer: cut off by the time bound, ended by a signal, could not start, or anything else, each said as such. */
export function failureText(program: string, err: unknown): string {
  const failure = err as { killed?: unknown; signal?: unknown; code?: unknown } | null;
  if (failure !== null && typeof failure === 'object') {
    const signal = typeof failure.signal === 'string' ? failure.signal : null;
    if (failure.killed === true) return `${program} timed out after ${TABLE_READ_TIMEOUT_MS} ms and was ended${signal === null ? '' : ` (${signal})`}`;
    if (signal !== null) return `${program} ended by signal ${signal}`;
    if (typeof failure.code === 'string') return `${program} could not run (${failure.code}): ${errorText(err)}`;
  }
  return `${program} failed: ${errorText(err)}`;
}

/** A program that answered with a non-zero exit code: the code and whatever it wrote to stderr. */
function exitText(program: string, code: number, stderr: string): string {
  const detail = stderr.trim();
  return detail === '' ? `${program} exit ${code}` : `${program} exit ${code}: ${detail}`;
}

async function linuxCreationTime(pid: number): Promise<CreationTime> {
  let stat: string;
  try {
    stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ESRCH can also surface while the process is being torn down.
    return code === 'ENOENT' || code === 'ESRCH' ? { kind: 'gone' } : { kind: 'unreadable', error: errorText(err) };
  }
  // The command name sits in parentheses and may hold spaces and parentheses: split after the last ")".
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const startTicks = rest[19];
  if (startTicks === undefined || !/^\d+$/.test(startTicks)) return { kind: 'unreadable', error: 'unexpected /proc stat format' };
  try {
    const system = await readFile('/proc/stat', 'utf8');
    const boot = /^btime (\d+)$/m.exec(system)?.[1];
    if (boot === undefined) return { kind: 'unreadable', error: 'no btime in /proc/stat' };
    // Boot time plus ticks since boot: exact, and identical for every reader of the same process.
    return { kind: 'ok', createdAt: `boot:${boot}:${startTicks}` };
  } catch (err) {
    return { kind: 'unreadable', error: errorText(err) };
  }
}

type Runner = typeof run;

/** Exit code of the script below for "the process exists but its start time cannot be read". */
const START_TIME_UNREADABLE = 2;

/**
 * One question to the process table. Exit codes are explicit: Get-Process on an absent pid leaves `$?` false, which would make powershell exit 1 and
 * read as unreadable. 0 with no output = no such process; 2 = the process exists but its start time cannot be read.
 * A process that ends between Get-Process finding it and StartTime reading it answers 2 as well (the runner of a live run ends this way, a few
 * milliseconds after it writes its exit file: the engineer run C3 of 2 Dec was read as `Unclear` exactly then). That is not "cannot be read": the
 * next question finds the pid free. So an answer of 2 is asked once more; only two answers of 2 in a row are unreadable.
 * The second question is only for the case with no exit file (a process that ends while it is read, so that gone is told from unreadable):
 * a run that has an exit file never reaches this read (ExecutionFolder.classify decides from the file first and again after the table).
 */
export async function windowsCreationTime(pid: number, runner: Runner = run): Promise<CreationTime> {
  const script = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if (-not $p) { exit 0 }; try { $p.StartTime.ToUniversalTime().ToString('o') } catch { exit ${START_TIME_UNREADABLE} }; exit 0`;
  try {
    let out = await runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    if (out.code === START_TIME_UNREADABLE) out = await runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    if (out.code !== 0) return { kind: 'unreadable', error: exitText('powershell', out.code, out.stderr) };
    const text = out.stdout.trim();
    return text === '' ? { kind: 'gone' } : { kind: 'ok', createdAt: text };
  } catch (err) {
    return { kind: 'unreadable', error: failureText('powershell', err) };
  }
}

async function psCreationTime(pid: number): Promise<CreationTime> {
  try {
    const out = await run('ps', ['-o', 'lstart=', '-p', String(pid)]);
    const text = out.stdout.trim();
    if (out.code === 0 && text !== '') return { kind: 'ok', createdAt: text };
    return out.code === 1 && text === '' ? { kind: 'gone' } : { kind: 'unreadable', error: exitText('ps', out.code, out.stderr) };
  } catch (err) {
    return { kind: 'unreadable', error: failureText('ps', err) };
  }
}

/** The platform's real process table. Node has no creation time of its own, so each platform asks the system. */
export const systemProcessTable: ProcessTable = {
  creationTime(pid: number): Promise<CreationTime> {
    if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve({ kind: 'unreadable', error: `bad pid: ${pid}` });
    if (process.platform === 'win32') return windowsCreationTime(pid);
    if (process.platform === 'linux') return linuxCreationTime(pid);
    return psCreationTime(pid);
  },
};

export const systemProcessControl: ProcessControl = {
  async killTree(pid: number): Promise<void> {
    if (process.platform === 'win32') {
      // exit 128 = no such process: already gone, which is what was wanted.
      await run('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
      return;
    }
    try {
      // Only the group is signalled, never the bare pid: after the leader is gone its pid may belong to a stranger,
      // while a pid that still leads a group cannot be reused.
      process.kill(-pid, 'SIGKILL');
    } catch {
      // the group is empty already
    }
  },
};
