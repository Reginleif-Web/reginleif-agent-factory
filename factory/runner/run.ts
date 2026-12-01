// The runner core: runs one agent from a spec file and records everything in the execution folder.
// It never talks to the server and holds no credentials. Every effect on the machine goes through a port, so tests
// drive it with a manual clock and scheduler and a fake process table.
import type { ChildProcess } from "node:child_process";
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { open, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OwnedDir } from '../deploy/owned.ts';
import { buildAgentEnv } from './env.ts';
import {
  type EndReason,
  type ExecutionFolder,
  type ExecutionResult,
  type ExitRecord,
  type ExecutionSpec,
  type UnitRecord,
  writeFileAtomic,
  writeFileExclusive,
} from './execution-folder.ts';
import { identityOf, type ProcessControl, type ProcessTable, systemProcessControl, systemProcessTable } from './identity.ts';
import { ensureUnitLauncher } from './unit-launcher.ts';

export interface AgentExit {
  code: number | null;
  signal: string | null;
  /** Set when the agent never ran because the unit could not start it (no such command, bad directory). */
  startError?: string;
}

/**
 * The containment unit of one execution. Starting it is two phases: `spawnAgent` creates the unit with its leader
 * process, which starts nothing yet; the runner records the leader in the folder; only then `go()` releases the agent.
 * So a runner that dies at any point finds (or leaves) a unit that is already recorded or still empty.
 */
export interface AgentProcess {
  /** The leader of the unit. Killing its identity ends everything in the unit. */
  pid: number;
  /** `job`: Windows job object held by the leader; `group`: POSIX process group the leader leads. */
  kind: UnitRecord['kind'];
  /** Releases the agent. Until it is called nothing of the agent exists; a leader whose runner died never starts it. */
  go(): Promise<void>;
  /** Resolves once, when the leader (and with it the agent) has ended. */
  exited: Promise<AgentExit>;
}

export interface SpawnRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  /** File descriptors of the append-only output files, to be inherited as the agent's stdout and stderr. */
  stdoutFd: number;
  stderrFd: number;
}

/** Rejects when the process cannot be started at all (no such command, bad cwd). */
export type SpawnAgent = (request: SpawnRequest) => Promise<AgentProcess>;

export interface Scheduler {
  after(ms: number, fn: () => void | Promise<void>): () => void;
  every(ms: number, fn: () => void | Promise<void>): () => void;
}

export interface RunnerPorts {
  table: ProcessTable;
  control: ProcessControl;
  clock: () => Date;
  scheduler: Scheduler;
  spawnAgent: SpawnAgent;
  /** The runner's own environment: the source of the allowlisted variables. */
  env: Readonly<Record<string, string | undefined>>;
  /** The runner's own pid. */
  pid: number;
}

export const DEFAULT_STOP_POLL_MS = 1000;

/**
 * The real unit. The leader is a process that holds the unit and waits for a gate line on its stdin before it starts
 * the agent; end of input at the gate means the runner died, and the leader exits having started nothing.
 *
 * Windows: the leader is a small compiled launcher (unit-launcher.cs, built by unit-launcher.ts) that creates an unnamed
 * job object with KILL_ON_JOB_CLOSE, puts itself in it and starts the agent inside it. Every descendant of the agent
 * stays in the job (detached or not, parent alive or not), and the job ends with the launcher's death, so killing the
 * launcher ends everything. The launcher is spawned detached so the unit does not depend on the job libuv puts its
 * non-detached children in (that job dies with the runner; the unit must stay findable by recovery instead). Nested
 * jobs work inside the job `rig exec` puts the runner in (Windows 8 and later).
 *
 * POSIX: the leader is a `sh` that leads its own process group (setsid) and `exec`s the agent after the gate, so the
 * agent is the group's leader and every descendant that does not call setsid itself is in the group. A process that
 * calls setsid or setpgid escapes the group; that is the one limit of the POSIX unit.
 */
/** The launcher's exit code for "the agent could not be started"; the error file then holds the reason. */
const LAUNCHER_START_FAILED = 70001;
/** The POSIX leader's exit code for the same (127 is the shell's own "command not found"). */
const SH_START_FAILED = 127;

const SH_LEADER =
  'read -r _ || exit 0; err=$1; shift; ' +
  'if ! command -v "$1" >/dev/null 2>&1; then printf "spawn %s ENOENT" "$1" > "$err"; exit 127; fi; ' +
  'exec "$@" </dev/null';

/** libuv's argument quoting for CreateProcess: quote on space, tab or quote; double the backslashes before a quote. */
function quoteWindowsArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[ \t"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    out += ch === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${ch}`;
    backslashes = 0;
  }
  return `${out}${'\\'.repeat(backslashes * 2)}"`;
}

/**
 * The gate of the Windows launcher: base64 (UTF-8) lines, so any text (non-ASCII, spaces, even a newline in a value)
 * is the same bytes whatever the console code page. Command line, working directory, one NAME=value line per
 * environment variable, then an empty line.
 */
function windowsGate(request: SpawnRequest): string {
  const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
  const commandLine = [request.command, ...request.args].map(quoteWindowsArg).join(' ');
  const env = Object.entries(request.env).map(([name, value]) => b64(`${name}=${value}`));
  return [b64(commandLine), b64(request.cwd), ...env, ''].join('\n');
}

export const realSpawnAgent: SpawnAgent = async (request) => {
  const windows = process.platform === 'win32';
  // A private folder this run makes; the launcher (this run's own child) writes the start error into it. It is removed by the
  // identity recorded at creation, entry by entry, never by its path.
  const errorDir = await OwnedDir.make(tmpdir(), 'unit-');
  const errorFile = join(errorDir.path, 'start-error.txt');
  const dropErrorDir = async (): Promise<void> => {
    await errorDir.adoptChildren();
    await errorDir.remove();
  };
  const startFailedCode = windows ? LAUNCHER_START_FAILED : SH_START_FAILED;
  const stdio: ['pipe', number, number] = ['pipe', request.stdoutFd, request.stderrFd];

  let child: ChildProcess;
  try {
    const launcher = windows ? await ensureUnitLauncher() : '';
    child = await new Promise<ChildProcess>((resolve, reject) => {
      const started = windows
        ? spawn(launcher, [errorFile], { env: process.env, stdio, windowsHide: true, detached: true })
        : spawn('/bin/sh', ['-c', SH_LEADER, 'sh', errorFile, request.command, ...request.args], {
            cwd: request.cwd,
            env: request.env,
            stdio,
            detached: true,
          });
      started.once('error', reject);
      started.once('spawn', () => {
        started.off('error', reject);
        resolve(started);
      });
    });
  } catch (err) {
    await dropErrorDir().catch(() => undefined);
    throw err;
  }
  // Later errors (a failed kill, a broken gate pipe) must not crash the runner.
  child.on('error', () => undefined);
  child.stdin?.on('error', () => undefined);

  const exited = new Promise<AgentExit>((done) => {
    child.once('close', (code, signal) => {
      void (async () => {
        let startError: string | undefined;
        if (code === startFailedCode) {
          const text = await readFile(errorFile, 'utf8').catch(() => '');
          if (text.trim() !== '') startError = text.trim();
        }
        await dropErrorDir().catch(() => undefined);
        done(startError === undefined ? { code, signal } : { code: null, signal: null, startError });
      })();
    });
  });

  const go = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const stdin = child.stdin;
      if (stdin === null) return reject(new Error('the unit leader has no gate'));
      const gate = windows ? windowsGate(request) : 'go';
      stdin.write(`${gate}\n`, (err) => {
        if (err) return reject(err);
        stdin.end();
        resolve();
      });
    });

  return { pid: child.pid as number, kind: windows ? 'job' : 'group', go, exited };
};

export const realScheduler: Scheduler = {
  after(ms, fn) {
    const timer = setTimeout(() => void fn(), ms);
    return () => clearTimeout(timer);
  },
  every(ms, fn) {
    const timer = setInterval(() => void fn(), ms);
    return () => clearInterval(timer);
  },
};

export function realPorts(): RunnerPorts {
  return {
    table: systemProcessTable,
    control: systemProcessControl,
    clock: () => new Date(),
    scheduler: realScheduler,
    spawnAgent: realSpawnAgent,
    env: process.env,
    pid: process.pid,
  };
}

export type RunOutcome =
  /** The agent ran (or could not) and `exit` then `result` are written. */
  | { outcome: 'finished'; exit: ExitRecord }
  /** A marker already exists for this execution: another runner owns it, nothing was touched. */
  | { outcome: 'already-started' };

export class RunnerError extends Error {}

/**
 * The whole life of one execution. Order of effects: marker, then (spec, unit spawn, unit record, agent release, output), then `exit`,
 * then `result`. `bindStop` hands the caller a way to stop the agent (the entry point wires a termination signal to it).
 */
export async function runExecution(
  folder: ExecutionFolder,
  ports: RunnerPorts,
  bindStop?: (stop: (reason: EndReason) => void) => void,
): Promise<RunOutcome> {
  // 1. The marker comes first, before the spec is even read.
  const own = await identityOf(ports.table, ports.pid);
  if (own === null) throw new RunnerError('cannot read the runner process identity; no marker written');
  await folder.ensureDir();
  const startedAt = ports.clock().toISOString();
  const marker = { executionId: folder.executionId, pid: own.pid, createdAt: own.createdAt, startedAt };
  if (!(await writeFileExclusive(folder.markerPath, JSON.stringify(marker)))) return { outcome: 'already-started' };

  const finish = async (reason: EndReason, status: AgentExit, detail?: string): Promise<RunOutcome> => {
    const endedAt = ports.clock().toISOString();
    const exit: ExitRecord = {
      executionId: folder.executionId,
      reason,
      exitCode: status.code,
      signal: status.signal,
      endedAt,
      ...(detail === undefined ? {} : { detail }),
    };
    // The first end wins: when an exit file is already there, the result is built from it.
    let written: ExitRecord = exit;
    if (!(await writeFileExclusive(folder.exitPath, JSON.stringify(exit)))) {
      const existing = await folder.readExit();
      if (existing.kind === 'ok') written = existing.value;
    }
    const result: ExecutionResult = {
      executionId: folder.executionId,
      reason: written.reason,
      exitCode: written.exitCode,
      signal: written.signal,
      startedAt,
      endedAt: written.endedAt,
      stdoutBytes: await folder.outputSize('stdout'),
      stderrBytes: await folder.outputSize('stderr'),
      report: await folder.readReport(),
    };
    await writeFileAtomic(folder.resultPath, JSON.stringify(result));
    return { outcome: 'finished', exit: written };
  };

  const noExit: AgentExit = { code: null, signal: null };

  // 2. The spec.
  const specRead = await folder.readSpec();
  if (specRead.kind !== 'ok') {
    return finish('spec-invalid', noExit, specRead.kind === 'absent' ? 'spec file is absent' : `${specRead.kind}: ${specRead.error}`);
  }
  const spec: ExecutionSpec = specRead.value;

  // A stop that was requested before the agent started: the agent is never started.
  const requested = await folder.readStopRequest();
  if (requested.kind === 'ok' || requested.kind === 'invalid') return finish('stopped', noExit, 'stop requested before start');

  // 3. Start the agent; its output goes to append-only files it inherits.
  const stdoutFile = await open(folder.outputPath('stdout'), 'a');
  const stderrFile = await open(folder.outputPath('stderr'), 'a');
  let agent: AgentProcess;
  try {
    const env = buildAgentEnv({ base: ports.env, envAllow: spec.envAllow, env: spec.env });
    agent = await ports.spawnAgent({
      command: spec.command,
      args: spec.args,
      cwd: spec.cwd,
      env,
      stdoutFd: stdoutFile.fd,
      stderrFd: stderrFile.fd,
    });
  } catch (err) {
    return finish('spawn-failed', noExit, err instanceof Error ? err.message : String(err));
  } finally {
    // The child holds its own copies of the descriptors from here on.
    await stdoutFile.close().catch(() => undefined);
    await stderrFile.close().catch(() => undefined);
  }

  // 4. The unit is recorded before the agent exists: from here a runner that dies anywhere leaves a unit that recovery
  // finds from the folder and kills whole. The leader is still waiting at its gate.
  const abandon = (detail: string): Promise<RunOutcome> => {
    void agent.exited.catch(() => undefined);
    return ports.control
      .killTree(agent.pid)
      .catch(() => undefined)
      .then(() => finish('spawn-failed', noExit, detail));
  };
  const leader = await identityOf(ports.table, agent.pid);
  if (leader === null) return abandon('cannot read the identity of the unit leader; the agent was not started');
  const unit: UnitRecord = {
    executionId: folder.executionId,
    kind: agent.kind,
    leader: { pid: leader.pid, createdAt: leader.createdAt },
    preparedAt: ports.clock().toISOString(),
  };
  await writeFileAtomic(folder.unitPath, JSON.stringify(unit));
  try {
    await agent.go();
  } catch (err) {
    return abandon(`the agent could not be released: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 5. Time limit, stop request, signal: the first to arrive decides the reason; the agent's exit ends the wait.
  let ended = false;
  let endReason: EndReason = 'exited';
  let killing: Promise<void> | null = null;
  void agent.exited.then(() => {
    ended = true;
  });
  const terminate = (reason: EndReason): void => {
    if (ended || killing !== null) return;
    endReason = reason;
    killing = ports.control.killTree(agent.pid).catch(() => undefined);
  };
  bindStop?.(terminate);

  const cancels: Array<() => void> = [];
  cancels.push(ports.scheduler.after(spec.maxSeconds * 1000, () => terminate('timeout')));
  cancels.push(
    ports.scheduler.every(spec.stopPollMs ?? DEFAULT_STOP_POLL_MS, async () => {
      if (ended || killing !== null) return;
      const request = await folder.readStopRequest();
      // An unreadable file is tried again at the next poll; a present one, valid or not, is a request.
      if (request.kind === 'ok' || request.kind === 'invalid') terminate('stopped');
    }),
  );

  try {
    const status = await agent.exited;
    if (killing !== null) await killing;
    // Whatever the agent left behind (a background server) dies with the unit. On Windows the job ends with the
    // launcher, which has exited; on POSIX the group is signalled while its leader pid is still reserved by the group.
    if (agent.kind === 'group') await ports.control.killTree(agent.pid).catch(() => undefined);
    if (status.startError !== undefined) return await finish('spawn-failed', noExit, status.startError);
    return await finish(endReason, status);
  } finally {
    for (const cancel of cancels) cancel();
  }
}
