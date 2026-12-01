// Containment: no process started for an execution outlives the execution unaccounted for. Every process of it is in
// one unit the runner records before the agent starts, and that unit is killed as a whole at the time limit, on stop,
// after a normal exit and by recovery when the runner itself is gone.
import assert from 'node:assert/strict';
import type { ChildProcess } from "node:child_process";
import { execFileSyncHidden as execFileSync, spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';

import { ExecutionFolder } from '../runner/execution-folder.ts';
import { identityOf, identityState, killIdentity, systemProcessControl, systemProcessTable, type ProcessIdentity } from '../runner/identity.ts';
import { killExecution } from '../runner/recovery.ts';
import { realPorts, runExecution } from '../runner/run.ts';
import { ManualScheduler, makeRoot, realSpec } from './runner-harness.ts';
import { eventuallyDead, eventuallyGone, exited, isAlive, untilFile } from './runner-wait.ts';

const MAIN = fileURLToPath(new URL('../runner/main.ts', import.meta.url));
const CRASH_HELPER = fileURLToPath(new URL('./runner-crash-helper.ts', import.meta.url));
const ID = 'exec-contain';

/**
 * A server the agent started and left behind: its own parent has already ended, so no parent chain leads to it.
 * On Windows it also leaves the agent's console (a detached process); on POSIX it stays in the agent's process group,
 * because a process that calls setsid itself escapes any group (the documented limit of the group unit).
 */
const BACKGROUND_SERVER = { orphan: true, detached: process.platform === 'win32' };

async function auxDir(root: string): Promise<string> {
  const dir = join(root, 'aux');
  await mkdir(dir);
  return dir;
}

async function readPid(file: string): Promise<number> {
  return Number(await untilFile(file, (text) => /^\d+$/.test(text)));
}

async function identityOfPid(pid: number): Promise<ProcessIdentity> {
  const identity = await identityOf(systemProcessTable, pid);
  assert.ok(identity !== null, `process ${pid} is not running`);
  return identity;
}

/** A process the test captured is killed at the end whatever the outcome, so a failing test leaves nothing behind. */
function reap(t: TestContext, identity: ProcessIdentity): void {
  t.after(async () => {
    await killIdentity(systemProcessTable, systemProcessControl, identity).catch(() => undefined);
  });
}

function startRunner(t: TestContext, root: string): ChildProcess {
  const runner = spawn(process.execPath, [MAIN, '--execution', ID, '--root', root], { stdio: 'ignore', windowsHide: true });
  t.after(() => {
    if (runner.pid !== undefined && isAlive(runner.pid)) process.kill(runner.pid, 'SIGKILL');
  });
  return runner;
}

test('a normal agent exit leaves no process of the execution behind, a background server included', async (t) => {
  const root = await makeRoot(t);
  const aux = await auxDir(root);
  const pidFile = join(aux, 'server.pid');
  const release = join(aux, 'release');
  const folder = new ExecutionFolder(root, ID);
  await folder.writeSpec(realSpec(root, [{ child: pidFile, ...BACKGROUND_SERVER }, { waitFor: release }, { exit: 0 }], { executionId: ID }));

  const runner = startRunner(t, root);
  const runnerExit = exited(runner);
  const server = await identityOfPid(await readPid(pidFile));
  reap(t, server);
  assert.equal(await identityState(systemProcessTable, server), 'alive');

  // The agent ends by itself now.
  await writeFile(release, 'go');
  assert.equal(await runnerExit, 0);
  assert.ok(await eventuallyGone(systemProcessTable, server), 'the background server outlived the execution');
});

for (const how of ['timeout', 'stopped'] as const) {
  test(`the ${how === 'timeout' ? 'time limit' : 'stop request'} kills the agent and a background server it started`, async (t) => {
    const root = await makeRoot(t);
    const aux = await auxDir(root);
    const pidFile = join(aux, 'server.pid');
    const agentPidFile = join(aux, 'agent.pid');
    const folder = new ExecutionFolder(root, ID);
    await folder.writeSpec(realSpec(root, [{ pid: agentPidFile }, { child: pidFile, ...BACKGROUND_SERVER }, { hang: true }], { executionId: ID }));

    const scheduler = new ManualScheduler();
    const run = runExecution(folder, { ...realPorts(), scheduler });
    await scheduler.armed();
    const server = await identityOfPid(await readPid(pidFile));
    const agent = await identityOfPid(await readPid(agentPidFile));
    reap(t, server);
    reap(t, agent);

    if (how === 'timeout') await scheduler.fireLimit();
    else {
      await folder.requestStop('test', new Date(0));
      await scheduler.tickStopPoll();
    }
    const outcome = await run;
    assert.ok(outcome.outcome === 'finished');
    assert.equal(outcome.exit.reason, how);
    assert.ok(await eventuallyGone(systemProcessTable, agent), `the agent is alive after ${how}`);
    assert.ok(await eventuallyGone(systemProcessTable, server), `the background server is alive after ${how}`);
  });
}

test('a runner that dies mid-run: recovery from the folder alone kills the agent and a background server', async (t) => {
  const root = await makeRoot(t);
  const aux = await auxDir(root);
  const pidFile = join(aux, 'server.pid');
  const agentPidFile = join(aux, 'agent.pid');
  const folder = new ExecutionFolder(root, ID);
  await folder.writeSpec(realSpec(root, [{ pid: agentPidFile }, { child: pidFile, ...BACKGROUND_SERVER }, { hang: true }], { executionId: ID }));

  const runner = startRunner(t, root);
  const runnerExit = exited(runner);
  const server = await identityOfPid(await readPid(pidFile));
  const agent = await identityOfPid(await readPid(agentPidFile));
  reap(t, server);
  reap(t, agent);

  assert.ok(runner.pid !== undefined);
  process.kill(runner.pid, 'SIGKILL');
  await runnerExit;
  assert.equal((await folder.classify(systemProcessTable)).state, 'died');

  assert.equal(await killExecution(folder, systemProcessTable, systemProcessControl), 'killed');
  assert.ok(await eventuallyGone(systemProcessTable, agent), 'the agent is alive after recovery');
  assert.ok(await eventuallyGone(systemProcessTable, server), 'the background server is alive after recovery');
  // A second recovery of the same execution finds nothing to kill and says so.
  assert.equal(await killExecution(folder, systemProcessTable, systemProcessControl), 'not-running');
});

for (const point of ['after-spawn', 'before-go'] as const) {
  test(`a runner killed ${point === 'after-spawn' ? 'right after it spawned the agent, before anything is recorded' : 'after it recorded the unit, before it released the agent'}: nothing is left`, async (t) => {
    const root = await makeRoot(t);
    const aux = await auxDir(root);
    const leaderFile = join(aux, 'leader.pid');
    const folder = new ExecutionFolder(root, ID);
    await folder.writeSpec(realSpec(root, [{ hang: true }], { executionId: ID }));

    const helper = spawn(process.execPath, [CRASH_HELPER, root, ID, point, leaderFile], { stdio: 'ignore', windowsHide: true });
    t.after(() => {
      if (helper.pid !== undefined && isAlive(helper.pid)) process.kill(helper.pid, 'SIGKILL');
    });
    await exited(helper);
    const leaderPid = Number(readFileSync(leaderFile, 'utf8'));
    const leader = await identityOf(systemProcessTable, leaderPid);
    if (leader !== null) reap(t, leader);

    if (point === 'before-go') {
      // The unit is on disk before the agent may start, and names the first process the runner started.
      const unit = await folder.readUnit();
      assert.ok(unit.kind === 'ok', `unit record is ${unit.kind}`);
      assert.equal(unit.value.leader.pid, leaderPid);
      assert.equal(unit.value.kind, process.platform === 'win32' ? 'job' : 'group');
    }

    // Whatever recovery finds, no process the runner started is left behind.
    const outcome = await killExecution(folder, systemProcessTable, systemProcessControl);
    assert.ok(outcome === 'killed' || outcome === 'not-running', `unexpected recovery outcome ${outcome}`);
    assert.ok(await eventuallyDead(leaderPid, 1500), 'the process the runner started is still alive');
  });
}

test('the unit is recorded before the agent runs and ends with the execution', async (t) => {
  const root = await makeRoot(t);
  const aux = await auxDir(root);
  const agentPidFile = join(aux, 'agent.pid');
  const folder = new ExecutionFolder(root, ID);
  await folder.writeSpec(realSpec(root, [{ pid: agentPidFile }, { hang: true }], { executionId: ID, stopPollMs: 50 }));

  const runner = startRunner(t, root);
  const runnerExit = exited(runner);
  const agent = await identityOfPid(await readPid(agentPidFile));
  reap(t, agent);

  const unit = await folder.readUnit();
  assert.ok(unit.kind === 'ok');
  assert.equal(unit.value.executionId, ID);
  assert.equal(unit.value.kind, process.platform === 'win32' ? 'job' : 'group');
  assert.ok(unit.value.leader.createdAt !== null);
  const leader = { pid: unit.value.leader.pid, createdAt: unit.value.leader.createdAt };
  assert.equal(await identityState(systemProcessTable, leader), 'alive');

  await folder.requestStop('test', new Date(0));
  assert.equal(await runnerExit, 0);
  assert.ok(await eventuallyGone(systemProcessTable, leader), 'the unit leader outlived the execution');
  assert.ok(await eventuallyGone(systemProcessTable, agent), 'the agent outlived the execution');
});

test(
  'POSIX: the unit is the agent process group, led by the process the runner started',
  { skip: process.platform === 'win32' ? 'POSIX process groups only; the Windows unit is a job object' : false },
  async (t) => {
    const root = await makeRoot(t);
    const aux = await auxDir(root);
    const agentPidFile = join(aux, 'agent.pid');
    const folder = new ExecutionFolder(root, ID);
    await folder.writeSpec(realSpec(root, [{ pid: agentPidFile }, { hang: true }], { executionId: ID, stopPollMs: 50 }));

    const runner = startRunner(t, root);
    const runnerExit = exited(runner);
    const agent = await identityOfPid(await readPid(agentPidFile));
    reap(t, agent);

    const unit = await folder.readUnit();
    assert.ok(unit.kind === 'ok');
    assert.equal(unit.value.kind, 'group');
    const groupOf = (pid: number): number => Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
    assert.equal(groupOf(unit.value.leader.pid), unit.value.leader.pid);
    assert.equal(groupOf(agent.pid), unit.value.leader.pid);

    await folder.requestStop('test', new Date(0));
    assert.equal(await runnerExit, 0);
  },
);
