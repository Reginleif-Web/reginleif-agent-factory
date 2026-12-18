import assert from 'node:assert/strict';
import type { ChildProcess } from "node:child_process";
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { ExecutionFolder } from '../runner/execution-folder.ts';
import { identityOf, identityState, killIdentity, systemProcessControl, systemProcessTable, windowsCreationTime } from '../runner/identity.ts';
import { makeRoot, realSpec } from './runner-harness.ts';
import { eventuallyDead, exited, isAlive, untilFile } from './runner-wait.ts';

const MAIN = fileURLToPath(new URL('../runner/main.ts', import.meta.url));
const ID = 'exec-f9';

function startRunner(root: string): ChildProcess {
  return spawn(process.execPath, [MAIN, '--execution', ID, '--root', root], { stdio: 'ignore', windowsHide: true });
}

test('real process table: a stable creation time for a live process, gone for one that has ended', async () => {
  const a = await systemProcessTable.creationTime(process.pid);
  const b = await systemProcessTable.creationTime(process.pid);
  assert.ok(a.kind === 'ok' && b.kind === 'ok');
  assert.equal(a.createdAt, b.createdAt);
  const self = await identityOf(systemProcessTable, process.pid);
  assert.ok(self !== null);
  assert.equal(await identityState(systemProcessTable, self), 'alive');

  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  const pid = child.pid;
  assert.ok(pid !== undefined);
  await exited(child);
  assert.deepEqual(await systemProcessTable.creationTime(pid), { kind: 'gone' });
  assert.equal(await identityState(systemProcessTable, { pid: process.pid, createdAt: `${self.createdAt}-other` }), 'recycled');
});

test('Windows process table: a process that ends between the lookup and the start-time read is gone on the second question, not unreadable; two unreadable answers in a row stay unreadable', async () => {
  const answers = (...list: { code: number; stdout: string; stderr: string }[]) => {
    const calls: number[] = [];
    const runner = async () => {
      calls.push(calls.length);
      return list[Math.min(calls.length - 1, list.length - 1)] as { code: number; stdout: string; stderr: string };
    };
    return { runner, calls };
  };
  const unreadable = { code: 2, stdout: '', stderr: '' };
  const first = answers(unreadable, { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(await windowsCreationTime(4242, first.runner), { kind: 'gone' });
  assert.equal(first.calls.length, 2);
  const alive = answers(unreadable, { code: 0, stdout: '2026-12-02T11:04:33.2580000Z\n', stderr: '' });
  assert.deepEqual(await windowsCreationTime(4242, alive.runner), { kind: 'ok', createdAt: '2026-12-02T11:04:33.2580000Z' });
  const stuck = answers(unreadable);
  assert.deepEqual(await windowsCreationTime(4242, stuck.runner), { kind: 'unreadable', error: 'powershell exit 2' });
  assert.equal(stuck.calls.length, 2, 'asked twice, not more');
  const plain = answers({ code: 0, stdout: '2026-12-02T11:04:33.2580000Z', stderr: '' });
  await windowsCreationTime(4242, plain.runner);
  assert.equal(plain.calls.length, 1, 'a clean answer is not asked again');
});

test('Windows process table: an unreadable answer says why (cut off by the time bound, could not start, ended by a signal, a failing exit code with its stderr)', async () => {
  const rejecting = (error: object) => async (): Promise<never> => {
    throw Object.assign(new Error('Command failed: powershell.exe -NoProfile ...'), error);
  };
  const text = async (runner: Parameters<typeof windowsCreationTime>[1]): Promise<string> => {
    const answer = await windowsCreationTime(4242, runner);
    assert.equal(answer.kind, 'unreadable');
    return answer.kind === 'unreadable' ? answer.error : '';
  };
  assert.match(await text(rejecting({ killed: true, signal: 'SIGTERM', code: null })), /timed out after 20000 ms/);
  assert.match(await text(rejecting({ code: 'ENOENT' })), /could not run \(ENOENT\)/);
  assert.match(await text(rejecting({ signal: 'SIGKILL', killed: false })), /ended by signal SIGKILL/);
  assert.equal(await text(async () => ({ code: 3221225794, stdout: '', stderr: 'The application failed to initialize\n' })), 'powershell exit 3221225794: The application failed to initialize');
});

test('F9: a runner killed in the middle of a run leaves marker, partial output and the agent, and no result; recovery finds and kills the agent', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  await folder.writeSpec(realSpec(root, [{ out: 'partial\n' }, { hang: true }], { executionId: ID }));

  const runner = startRunner(root);
  t.after(() => {
    if (runner.pid !== undefined && isAlive(runner.pid)) process.kill(runner.pid, 'SIGKILL');
  });
  const runnerExit = exited(runner);

  await untilFile(folder.unitPath, (text) => text.endsWith('}'));
  const marker = await folder.readMarker();
  const unitRecord = await folder.readUnit();
  assert.ok(marker.kind === 'ok' && unitRecord.kind === 'ok');
  assert.equal(marker.value.pid, runner.pid);
  assert.equal((await folder.classify(systemProcessTable)).state, 'running');
  await untilFile(folder.outputPath('stdout'), (text) => text === 'partial\n');

  // The runner dies without any chance to clean up.
  assert.ok(runner.pid !== undefined);
  process.kill(runner.pid, 'SIGKILL');
  await runnerExit;

  const state = await folder.classify(systemProcessTable);
  assert.equal(state.state, 'died');
  assert.equal((await folder.readExit()).kind, 'absent');
  assert.equal((await folder.readResult()).kind, 'absent');
  const partial = await folder.readOutput('stdout', 0);
  assert.ok(partial.kind === 'ok');
  assert.equal(partial.bytes.toString(), 'partial\n');

  // The unit outlived the runner; recovery finds its leader from the folder alone and kills it.
  const agent = await folder.unitLeader();
  assert.ok(agent !== null);
  const before = await identityState(systemProcessTable, agent);
  assert.ok(before === 'alive' || before === 'gone', `unexpected agent state ${before}`);
  const outcome = await killIdentity(systemProcessTable, systemProcessControl, agent);
  assert.ok(outcome === 'killed' || outcome === 'not-running', `unexpected kill outcome ${outcome}`);
  assert.ok(await eventuallyDead(agent.pid), 'the agent is still alive after recovery killed it');
  assert.equal(await identityState(systemProcessTable, agent), 'gone');
});

test('the real runner process runs a whole execution: exit, result and a finished state', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  await folder.writeSpec(realSpec(root, [{ out: 'hello\n' }, { exit: 4 }], { executionId: ID }));
  const runner = startRunner(root);
  assert.equal(await exited(runner), 0);
  const state = await folder.classify(systemProcessTable);
  assert.ok(state.state === 'finished');
  assert.equal(state.exit.exitCode, 4);
  assert.equal(state.exit.reason, 'exited');
  const result = await folder.readResult();
  assert.ok(result.kind === 'ok');
  assert.equal(result.value.stdoutBytes, 6);
});

test('a second real runner for a started execution exits with the already-started code and changes nothing', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  await folder.writeSpec(realSpec(root, [{ hang: true }], { executionId: ID, stopPollMs: 50 }));
  const first = startRunner(root);
  t.after(() => {
    if (first.pid !== undefined && isAlive(first.pid)) process.kill(first.pid, 'SIGKILL');
  });
  const firstExit = exited(first);
  await untilFile(folder.unitPath, (text) => text.endsWith('}'));
  const agent = await folder.unitLeader();
  assert.ok(agent !== null);

  assert.equal(await exited(startRunner(root)), 3);
  assert.equal((await folder.readExit()).kind, 'absent');

  await folder.requestStop('test cleanup', new Date());
  assert.equal(await firstExit, 0);
  assert.ok(await eventuallyDead(agent.pid));
  const exit = await folder.readExit();
  assert.ok(exit.kind === 'ok');
  assert.equal(exit.value.reason, 'stopped');
});

test('the runner refuses bad arguments with its own exit code', async () => {
  const bad = spawn(process.execPath, [MAIN, '--execution', '../x'], { stdio: 'ignore', windowsHide: true });
  assert.equal(await exited(bad), 2);
  const none = spawn(process.execPath, [MAIN], { stdio: 'ignore', windowsHide: true });
  assert.equal(await exited(none), 2);
});

test('a spec file that is not there makes the real runner finish as spec-invalid, not crash', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  assert.equal(await exited(startRunner(root)), 0);
  const exit = await folder.readExit();
  assert.ok(exit.kind === 'ok');
  assert.equal(exit.value.reason, 'spec-invalid');
});
