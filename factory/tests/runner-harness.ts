// Shared fakes for the runner tests: a manual scheduler and clock, a fake process table, a fake agent factory and a
// temp root that is removed after each test. Nothing here waits on wall-clock time.
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';

import { ownedTempDir } from './owned-temp.ts';
import type { ExecutionSpecInput } from '../runner/execution-folder.ts';
import type { CreationTime, ProcessControl, ProcessTable } from '../runner/identity.ts';
import type { AgentExit, AgentProcess, RunnerPorts, Scheduler, SpawnAgent, SpawnRequest } from '../runner/run.ts';

export const FAKE_AGENT = fileURLToPath(new URL('./runner-fake-agent.ts', import.meta.url));

/** A private temp root, removed after the test by the identity it was made with (tests/owned-temp.ts). */
export function makeRoot(t: TestContext): Promise<string> {
  return ownedTempDir(t, 'af-test-runner-');
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Timer {
  ms: number;
  fn: () => void | Promise<void>;
  cancelled: boolean;
}

/** Records every timer the runner asks for; the test decides when each one fires. */
export class ManualScheduler implements Scheduler {
  readonly afters: Timer[] = [];
  readonly everys: Timer[] = [];
  private readonly armedSignal = deferred<void>();

  after(ms: number, fn: () => void | Promise<void>): () => void {
    const timer: Timer = { ms, fn, cancelled: false };
    this.afters.push(timer);
    this.checkArmed();
    return () => {
      timer.cancelled = true;
    };
  }

  every(ms: number, fn: () => void | Promise<void>): () => void {
    const timer: Timer = { ms, fn, cancelled: false };
    this.everys.push(timer);
    this.checkArmed();
    return () => {
      timer.cancelled = true;
    };
  }

  private checkArmed(): void {
    if (this.afters.length > 0 && this.everys.length > 0) this.armedSignal.resolve();
  }

  /** Resolves once the time limit and the stop poll are both registered, which is after the agent started. */
  armed(): Promise<void> {
    return this.armedSignal.promise;
  }

  async fireLimit(): Promise<void> {
    const timer = this.afters[0];
    if (timer === undefined || timer.cancelled) throw new Error('no armed time limit');
    await timer.fn();
  }

  async tickStopPoll(): Promise<void> {
    const timer = this.everys[0];
    if (timer === undefined || timer.cancelled) throw new Error('no armed stop poll');
    await timer.fn();
  }
}

/** A process table the test controls. With `everyPidAlive` any unknown pid reads as a live process. */
export class FakeTable implements ProcessTable {
  private readonly entries = new Map<number, string>();
  unreadable = false;
  /** The reason a read that cannot be answered gives. */
  unreadableError = 'fake table unreadable';
  /** The next this many reads cannot be answered (a transient failure), then the table answers again. */
  unreadableReads = 0;
  /** Reads asked so far, answered or not. */
  reads = 0;
  everyPidAlive = false;

  set(pid: number, createdAt: string): void {
    this.entries.set(pid, createdAt);
  }

  remove(pid: number): void {
    this.entries.delete(pid);
  }

  async creationTime(pid: number): Promise<CreationTime> {
    this.reads++;
    if (this.unreadableReads > 0) {
      this.unreadableReads--;
      return { kind: 'unreadable', error: this.unreadableError };
    }
    if (this.unreadable) return { kind: 'unreadable', error: this.unreadableError };
    const known = this.entries.get(pid);
    if (known !== undefined) return { kind: 'ok', createdAt: known };
    return this.everyPidAlive ? { kind: 'ok', createdAt: `fake:${pid}` } : { kind: 'gone' };
  }
}

/** Fake agents: no real process. `exited` is resolved by the test, or by the fake tree kill. */
export class FakeAgents {
  readonly spawned: SpawnRequest[] = [];
  readonly killed: number[] = [];
  /** Runs inside `spawnAgent` after the request is recorded; the output descriptors are open there. */
  onSpawn: ((request: SpawnRequest) => void | Promise<void>) | null = null;
  failWith: Error | null = null;
  /** Leaders whose agent was released (`go()` succeeded), in order. */
  readonly released: number[] = [];
  /** Makes `go()` reject, as when the gate pipe of the leader is broken. */
  goFailWith: Error | null = null;
  private nextPid = 5000;
  private readonly exits = new Map<number, Deferred<AgentExit>>();

  readonly spawnAgent: SpawnAgent = async (request) => {
    this.spawned.push(request);
    await this.onSpawn?.(request);
    if (this.failWith !== null) throw this.failWith;
    const pid = this.nextPid++;
    const exit = deferred<AgentExit>();
    this.exits.set(pid, exit);
    const agent: AgentProcess = {
      pid,
      kind: 'job',
      go: async () => {
        if (this.goFailWith !== null) throw this.goFailWith;
        this.released.push(pid);
      },
      exited: exit.promise,
    };
    return agent;
  };

  readonly control: ProcessControl = {
    killTree: async (pid) => {
      this.killed.push(pid);
      this.end(pid, { code: null, signal: 'SIGKILL' });
    },
  };

  end(pid: number, exit: AgentExit): void {
    this.exits.get(pid)?.resolve(exit);
  }

  get lastPid(): number {
    return this.nextPid - 1;
  }
}

export function writeOutput(request: SpawnRequest, stdout: string, stderr = ''): void {
  if (stdout !== '') writeSync(request.stdoutFd, stdout);
  if (stderr !== '') writeSync(request.stderrFd, stderr);
}

export const RUNNER_PID = 100;
export const RUNNER_CREATED = 'runner-created';

export interface Harness {
  ports: RunnerPorts;
  table: FakeTable;
  scheduler: ManualScheduler;
  agents: FakeAgents;
  /** Every instant the runner read from the clock, in order. */
  readonly clockReads: string[];
}

/** Ports with fake agents. The clock advances one second per read, from a fixed instant. */
export function fakeHarness(env: Record<string, string | undefined> = {}): Harness {
  const table = new FakeTable();
  table.set(RUNNER_PID, RUNNER_CREATED);
  table.everyPidAlive = true;
  const scheduler = new ManualScheduler();
  const agents = new FakeAgents();
  const clockReads: string[] = [];
  let seconds = 0;
  const ports: RunnerPorts = {
    table,
    control: agents.control,
    clock: () => {
      const now = new Date(Date.UTC(2030, 0, 1, 0, 0, seconds++));
      clockReads.push(now.toISOString());
      return now;
    },
    scheduler,
    spawnAgent: agents.spawnAgent,
    env,
    pid: RUNNER_PID,
  };
  return { ports, table, scheduler, agents, clockReads };
}

export function baseSpec(cwd: string, overrides: Partial<ExecutionSpecInput> = {}): ExecutionSpecInput {
  return { executionId: 'exec-1', command: 'fake-agent', args: [], cwd, maxSeconds: 60, ...overrides };
}

/** A spec that runs the fake agent script as a real process. */
export function realSpec(cwd: string, steps: unknown[], overrides: Partial<ExecutionSpecInput> = {}): ExecutionSpecInput {
  return baseSpec(cwd, { command: process.execPath, args: [FAKE_AGENT, JSON.stringify(steps)], ...overrides });
}

/** Lets pending promise callbacks run without any timer. */
export async function yieldToLoop(times = 1): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}
