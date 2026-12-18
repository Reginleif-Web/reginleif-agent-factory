// Layout and file formats of one execution folder: `<root>/<execution_id>/`.
// The adapter (writes the spec), the runner (everything else) and worker recovery (reads) all import this module and
// nothing else knows a file name. Every reader returns a value and never throws (F10): an absent file, a file that
// cannot be read and a file that is not what it should be are three different answers.
import { constants } from 'node:fs';
import { mkdir, open, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

import { writeFileAtomic as writeOwnedAtomic, writeFileExclusive as writeOwnedExclusive } from '../deploy/owned-write.ts';
import { identityReading, type ProcessIdentity, type ProcessTable } from './identity.ts';

/** `~/.agent-rig/factory/executions`; tests pass their own root. */
export function defaultExecutionsRoot(home: string = homedir()): string {
  return join(home, '.agent-rig', 'factory', 'executions');
}

const EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** The id becomes a folder name, so it is checked before any path is built (no separators, no dots). */
export function assertExecutionId(id: string): string {
  if (!EXECUTION_ID.test(id)) throw new Error(`invalid execution id: ${JSON.stringify(id)}`);
  return id;
}

/** What the adapter writes: the command is built by the adapter, the runner only runs it. */
export const specSchema = z.object({
  executionId: z.string(),
  command: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().min(1),
  /** Literal variables the adapter chooses to give the agent (applied after the allowlist). */
  env: z.record(z.string(), z.string()).default({}),
  /** Names copied from the runner's own environment, on top of the base allowlist. */
  envAllow: z.array(z.string()).default([]),
  /** `run.maxSeconds`: the runner kills the agent tree when it passes. */
  maxSeconds: z.number().positive(),
  /** How often the runner looks for the stop-request file; a default is used when absent. */
  stopPollMs: z.number().int().positive().optional(),
});
export type ExecutionSpec = z.infer<typeof specSchema>;
export type ExecutionSpecInput = z.input<typeof specSchema>;

/** First thing the runner writes. `createdAt` is the creation time of the runner process (identity = pid + creation time). */
export const markerSchema = z.object({
  executionId: z.string(),
  pid: z.number().int().positive(),
  createdAt: z.string().min(1),
  startedAt: z.string().min(1),
});
export type RunnerMarker = z.infer<typeof markerSchema>;

/**
 * The containment unit of the execution: everything the runner starts for it lives in this unit, which is written
 * before the agent may start. `job`: a Windows job object, held by the launcher process, so the leader is that launcher
 * and its death takes the whole unit with it. `group`: a POSIX process group, so the leader is the group's leader.
 * Killing the leader (by its identity) ends the unit, which is how recovery finds an execution from its folder alone.
 */
export const unitSchema = z.object({
  executionId: z.string(),
  kind: z.enum(['job', 'group']),
  leader: z.object({ pid: z.number().int().positive(), createdAt: z.string().min(1) }),
  preparedAt: z.string().min(1),
});
export type UnitRecord = z.infer<typeof unitSchema>;

export const END_REASONS = ['exited', 'timeout', 'stopped', 'spawn-failed', 'spec-invalid'] as const;
export type EndReason = (typeof END_REASONS)[number];

/** Written once, exclusively: the first end wins. */
export const exitSchema = z.object({
  executionId: z.string(),
  reason: z.enum(END_REASONS),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  endedAt: z.string().min(1),
  detail: z.string().optional(),
});
export type ExitRecord = z.infer<typeof exitSchema>;

/** Written after `exit`, atomically; the worker collects it. `report` is the agent's own `report.json`, when it left one. */
export const resultSchema = z.object({
  executionId: z.string(),
  reason: z.enum(END_REASONS),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  startedAt: z.string().min(1),
  endedAt: z.string().min(1),
  stdoutBytes: z.number().int().nonnegative(),
  stderrBytes: z.number().int().nonnegative(),
  report: z.unknown().nullable(),
});
export type ExecutionResult = z.infer<typeof resultSchema>;

export const stopRequestSchema = z.object({
  requestedAt: z.string().min(1),
  reason: z.string().optional(),
});
export type StopRequest = z.infer<typeof stopRequestSchema>;

export type Read<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'absent' }
  /** The file exists but cannot be read (permissions, a folder where a file should be, a sharing violation). */
  | { kind: 'unreadable'; error: string }
  /** The file was read and is not valid: cut, corrupt or of another shape. */
  | { kind: 'invalid'; error: string };

export type StreamName = 'stdout' | 'stderr';

export type OutputRead =
  | { kind: 'ok'; bytes: Buffer; offset: number; nextOffset: number; size: number }
  | { kind: 'absent' }
  | { kind: 'unreadable'; error: string };

/** The lookup table of recovery: what a folder says about its execution right now. */
export type ExecutionState =
  /** No marker: the runner never started; nothing to attach to, the step may start it. */
  | { state: 'not-started' }
  /** An exit file exists: the end is known, collect it. */
  | { state: 'finished'; exit: ExitRecord }
  /** Marker, no exit, and the runner is alive with the marker's identity: attach. */
  | { state: 'running'; marker: RunnerMarker }
  /** Marker, no exit, the runner is gone or its pid belongs to another process now: it died (F9). */
  | { state: 'died'; marker: RunnerMarker; unit: UnitRecord | null }
  /** The folder or the process table cannot be read: the answer is unknown, never a guess (D16, F10). */
  | { state: 'unclear'; reason: string };

const MAX_JSON_BYTES = 4 * 1024 * 1024;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbsent(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<Read<T>> {
  let text: string;
  try {
    const info = await stat(path);
    if (info.size > MAX_JSON_BYTES) return { kind: 'invalid', error: `file too large: ${info.size} bytes` };
    text = await readFile(path, 'utf8');
  } catch (err) {
    return isAbsent(err) ? { kind: 'absent' } : { kind: 'unreadable', error: errorText(err) };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return { kind: 'invalid', error: errorText(err) };
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? { kind: 'ok', value: parsed.data } : { kind: 'invalid', error: parsed.error.message };
}

/**
 * Whole-file atomic write: a temp file in the same folder, then rename over the target. A reader sees all or nothing. A
 * failed write removes its temp file by the identity recorded when it was made (deploy/owned-write.ts).
 */
export async function writeFileAtomic(path: string, text: string): Promise<void> {
  await writeOwnedAtomic(path, text);
}

/**
 * Atomic and exclusive: the target appears complete or not at all, and an existing target is never replaced.
 * (A hard link of the finished temp file fails with EEXIST when the target exists.) Returns false when it existed.
 */
export function writeFileExclusive(path: string, text: string): Promise<boolean> {
  return writeOwnedExclusive(path, text);
}

export class ExecutionFolder {
  readonly root: string;
  readonly executionId: string;
  readonly dir: string;

  constructor(root: string, executionId: string) {
    this.root = root;
    this.executionId = assertExecutionId(executionId);
    this.dir = join(root, this.executionId);
  }

  get specPath(): string {
    return join(this.dir, 'spec.json');
  }
  get markerPath(): string {
    return join(this.dir, 'started.json');
  }
  get unitPath(): string {
    return join(this.dir, 'unit.json');
  }
  get stopPath(): string {
    return join(this.dir, 'stop.json');
  }
  get exitPath(): string {
    return join(this.dir, 'exit.json');
  }
  get resultPath(): string {
    return join(this.dir, 'result.json');
  }
  /** The agent may leave its own report here; the runner copies it into `result`. */
  get reportPath(): string {
    return join(this.dir, 'report.json');
  }
  outputPath(stream: StreamName): string {
    return join(this.dir, `${stream}.log`);
  }

  async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  // adapter

  async writeSpec(spec: ExecutionSpecInput): Promise<void> {
    const parsed = specSchema.parse(spec);
    if (parsed.executionId !== this.executionId) throw new Error('spec execution id does not match its folder');
    await this.ensureDir();
    await writeFileAtomic(this.specPath, JSON.stringify(parsed));
  }

  // readers (never throw)

  readSpec(): Promise<Read<ExecutionSpec>> {
    return readJson(this.specPath, specSchema);
  }
  readMarker(): Promise<Read<RunnerMarker>> {
    return readJson(this.markerPath, markerSchema);
  }
  readUnit(): Promise<Read<UnitRecord>> {
    return readJson(this.unitPath, unitSchema);
  }
  readStopRequest(): Promise<Read<StopRequest>> {
    return readJson(this.stopPath, stopRequestSchema);
  }
  readExit(): Promise<Read<ExitRecord>> {
    return readJson(this.exitPath, exitSchema);
  }
  readResult(): Promise<Read<ExecutionResult>> {
    return readJson(this.resultPath, resultSchema);
  }

  /** The agent's report, whatever JSON it is; `null` when there is none or it is not valid JSON. */
  async readReport(): Promise<unknown> {
    const read = await readJson(this.reportPath, z.unknown());
    return read.kind === 'ok' ? (read.value ?? null) : null;
  }

  /** Bytes `[offset, offset + maxBytes)` of an output stream, and where to continue. Output is append-only, so offsets are stable. */
  async readOutput(stream: StreamName, offset: number, maxBytes = 1 << 20): Promise<OutputRead> {
    if (!Number.isSafeInteger(offset) || offset < 0) return { kind: 'unreadable', error: `bad offset: ${offset}` };
    let handle;
    try {
      handle = await open(this.outputPath(stream), constants.O_RDONLY);
    } catch (err) {
      return isAbsent(err) ? { kind: 'absent' } : { kind: 'unreadable', error: errorText(err) };
    }
    try {
      const { size } = await handle.stat();
      const length = Math.max(0, Math.min(maxBytes, size - offset));
      const bytes = Buffer.alloc(length);
      if (length > 0) {
        const { bytesRead } = await handle.read(bytes, 0, length, offset);
        return { kind: 'ok', bytes: bytes.subarray(0, bytesRead), offset, nextOffset: offset + bytesRead, size };
      }
      return { kind: 'ok', bytes, offset, nextOffset: Math.min(offset, size), size };
    } catch (err) {
      return { kind: 'unreadable', error: errorText(err) };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async outputSize(stream: StreamName): Promise<number> {
    try {
      return (await stat(this.outputPath(stream))).size;
    } catch {
      return 0;
    }
  }

  // worker

  /** Asks the runner to stop the agent. Nothing is deleted: the file stays as the record of the request. */
  async requestStop(reason: string | undefined, now: Date = new Date()): Promise<void> {
    await this.ensureDir();
    const request: StopRequest = reason === undefined ? { requestedAt: now.toISOString() } : { requestedAt: now.toISOString(), reason };
    await writeFileExclusive(this.stopPath, JSON.stringify(request));
  }

  /**
   * The recovery lookup table. exit = collect; alive by identity = attach; marker without exit and gone = died;
   * no marker = not started; an unreadable folder = unclear.
   */
  async classify(table: ProcessTable): Promise<ExecutionState> {
    const exit = await this.readExit();
    if (exit.kind === 'ok') return { state: 'finished', exit: exit.value };
    if (exit.kind !== 'absent') return { state: 'unclear', reason: `exit file: ${exit.kind}: ${exit.error}` };

    const marker = await this.readMarker();
    if (marker.kind === 'absent') {
      // A folder that cannot be listed at all also reads as absent files; tell the two apart.
      try {
        if (!(await stat(this.dir)).isDirectory()) return { state: 'unclear', reason: 'folder: not a directory' };
      } catch (err) {
        if (!isAbsent(err)) return { state: 'unclear', reason: `folder: ${errorText(err)}` };
      }
      return { state: 'not-started' };
    }
    if (marker.kind !== 'ok') return { state: 'unclear', reason: `marker: ${marker.kind}: ${marker.error}` };

    const reading = await identityReading(table, { pid: marker.value.pid, createdAt: marker.value.createdAt });
    const alive = reading.state;

    // The exit file is the authority and is read once more after the process table, whatever the table answered: the runner writes it a
    // few milliseconds before its process ends, so a table read of a process that is exiting can fail ("unreadable") or still say
    // "alive" while the exit file already exists (engineer run C3). The table only decides running / died / unclear while there is no exit.
    // The file is written atomically (owned-write.ts), so an existing file is whole: one that does not parse is corruption, `unclear`.
    const again = await this.readExit();
    if (again.kind === 'ok') return { state: 'finished', exit: again.value };
    if (again.kind !== 'absent') return { state: 'unclear', reason: `exit file: ${again.kind}: ${again.error}` };

    if (reading.state === 'unreadable') return { state: 'unclear', reason: `process table unreadable: ${reading.error}` };
    if (alive === 'alive') return { state: 'running', marker: marker.value };

    const unit = await this.readUnit();
    return { state: 'died', marker: marker.value, unit: unit.kind === 'ok' ? unit.value : null };
  }

  /** Identity of the unit leader recorded by the runner, when it recorded one. Killing it ends the whole unit. */
  async unitLeader(): Promise<ProcessIdentity | null> {
    const unit = await this.readUnit();
    if (unit.kind !== 'ok') return null;
    return { pid: unit.value.leader.pid, createdAt: unit.value.leader.createdAt };
  }
}
