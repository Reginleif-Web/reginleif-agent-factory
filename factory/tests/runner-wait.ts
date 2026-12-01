// Waits for the runner tests that are driven by the file system and the OS, never by a fixed delay.
import { readFile, watch } from 'node:fs/promises';
import type { ChildProcess } from 'node:child_process';
import { dirname } from 'node:path';

import { identityState, type ProcessIdentity, type ProcessTable } from '../runner/identity.ts';

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Bounded wait for the OS to finish tearing a killed process down; never for the code under test. */
export async function eventuallyDead(pid: number, attempts = 250): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (!isAlive(pid)) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  return !isAlive(pid);
}

/** Same as `eventuallyDead` for an identity: the process of this pid and creation time is gone (a reused pid counts as gone). */
export async function eventuallyGone(table: ProcessTable, identity: ProcessIdentity, attempts = 250): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if ((await identityState(table, identity)) !== 'alive') return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  return (await identityState(table, identity)) !== 'alive';
}

/**
 * How long a file written by a process the test has just started may take to appear. The scripted agents write their first line at
 * once (a whole runner test, start to end, takes about 2 s on this machine), so 30 s is a failure bound, not a wait: a process that
 * never writes fails the test with the file's name instead of leaving it to hang. It is a deadline of the test, not a delay.
 */
export const FILE_BOUND_MS = 30_000;

/** Resolves with `work`'s result, or fails with `what` when it has not finished within `ms` (a failure deadline; the timer is always cleared). */
export async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves once `file` holds the text `ready` accepts; driven by file-system events of its folder. Fails after `boundMs`. */
export async function untilFile(file: string, ready: (text: string) => boolean, boundMs = FILE_BOUND_MS): Promise<string> {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, boundMs);
  const iterator = watch(dirname(file), { signal: ac.signal })[Symbol.asyncIterator]();
  const tryRead = async (): Promise<string | null> => {
    const text = await readFile(file, 'utf8').catch(() => '');
    return ready(text) ? text : null;
  };
  let pending: Promise<IteratorResult<unknown>> | undefined;
  try {
    // The watcher is started by the first `next()`, so the first read comes after it: no event can slip between them.
    pending = iterator.next();
    const first = await tryRead();
    if (first !== null) return first;
    for (;;) {
      const event = await pending;
      if (event.done === true) break;
      const text = await tryRead();
      if (text !== null) return text;
      pending = iterator.next();
    }
  } catch (error) {
    // The abort of the bound ends the pending wait with an AbortError: say which file and how long, not "aborted".
    if (ac.signal.aborted && timedOut) throw new Error(`${file} never became ready within ${boundMs} ms`);
    throw error;
  } finally {
    // The wait that is still pending ends with the abort; that ending is expected, not a failure.
    clearTimeout(timer);
    pending?.catch(() => undefined);
    ac.abort();
  }
  throw new Error(`${file} never became ready`);
}

export function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode);
    else child.once('exit', (code) => resolve(code));
  });
}
