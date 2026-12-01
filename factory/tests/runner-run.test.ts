import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, readdir, watch, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { ExecutionFolder } from '../runner/execution-folder.ts';
import { systemProcessControl } from '../runner/identity.ts';
import { DEFAULT_STOP_POLL_MS, RunnerError, realSpawnAgent, runExecution, type RunnerPorts } from '../runner/run.ts';
import {
  RUNNER_CREATED,
  RUNNER_PID,
  FakeTable,
  baseSpec,
  fakeHarness,
  makeRoot,
  realSpec,
  writeOutput,
  yieldToLoop,
} from './runner-harness.ts';

const ID = 'exec-1';

async function prepared(t: Parameters<typeof makeRoot>[0], spec: Parameters<typeof baseSpec>[1] = {}): Promise<ExecutionFolder> {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  await folder.writeSpec(baseSpec(root, { executionId: ID, ...spec }));
  return folder;
}

/** Real agents, fake timers and a fake process table: the real tree kill is used. */
function realPortsOf(harness: ReturnType<typeof fakeHarness>): RunnerPorts {
  return { ...harness.ports, spawnAgent: realSpawnAgent, control: systemProcessControl };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits for the OS to finish tearing a killed process down; bounded, and only for the OS, never for the code under test. */
async function eventuallyDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 250; i++) {
    if (!isAlive(pid)) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  return !isAlive(pid);
}

/** Resolves with the integer the agent wrote to `file`, driven by file-system events. */
async function readPidFile(file: string): Promise<number> {
  const ac = new AbortController();
  const events = watch(dirname(file), { signal: ac.signal });
  const tryRead = async (): Promise<number | null> => {
    const text = await readFile(file, 'utf8').catch(() => '');
    return /^\d+$/.test(text) ? Number(text) : null;
  };
  try {
    const first = await tryRead();
    if (first !== null) return first;
    for await (const _event of events) {
      const pid = await tryRead();
      if (pid !== null) return pid;
    }
  } finally {
    ac.abort();
  }
  throw new Error('pid file never appeared');
}

test('the marker is the first thing written: it exists, with the runner identity, before the agent is started', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  let seen: unknown = null;
  h.agents.onSpawn = async () => {
    seen = await folder.readMarker();
  };
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();
  h.agents.end(h.agents.lastPid, { code: 0, signal: null });
  await run;
  assert.deepEqual(seen, {
    kind: 'ok',
    value: { executionId: ID, pid: RUNNER_PID, createdAt: RUNNER_CREATED, startedAt: h.clockReads[0] },
  });
});

test('the marker is written even when the spec is absent; the run then ends as spec-invalid with exit and result', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  const h = fakeHarness();
  const outcome = await runExecution(folder, h.ports);
  assert.equal(outcome.outcome, 'finished');
  assert.equal((await folder.readMarker()).kind, 'ok');
  const exit = await folder.readExit();
  assert.ok(exit.kind === 'ok');
  assert.equal(exit.value.reason, 'spec-invalid');
  assert.equal((await folder.readResult()).kind, 'ok');
  assert.deepEqual(h.agents.spawned, []);
});

test('an invalid spec ends as spec-invalid and starts nothing', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  await folder.ensureDir();
  await writeFile(folder.specPath, '{"command": 3}');
  const h = fakeHarness();
  await runExecution(folder, h.ports);
  const exit = await folder.readExit();
  assert.ok(exit.kind === 'ok');
  assert.equal(exit.value.reason, 'spec-invalid');
  assert.deepEqual(h.agents.spawned, []);
});

test('crash before the marker: when the runner identity cannot be read, no marker is written and the folder reads as not-started', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  h.table.unreadable = true;
  await assert.rejects(runExecution(folder, h.ports), RunnerError);
  assert.equal((await folder.readMarker()).kind, 'absent');
  assert.deepEqual(await folder.classify(new FakeTable()), { state: 'not-started' });
  assert.deepEqual(h.agents.spawned, []);
});

test('a second runner for the same execution finds the marker and touches nothing', async (t) => {
  const folder = await prepared(t);
  const first = fakeHarness();
  const run = runExecution(folder, first.ports);
  await first.scheduler.armed();

  const second = fakeHarness();
  const outcome = await runExecution(folder, second.ports);
  assert.deepEqual(outcome, { outcome: 'already-started' });
  assert.deepEqual(second.agents.spawned, []);
  assert.equal((await folder.readExit()).kind, 'absent');

  first.agents.end(first.agents.lastPid, { code: 0, signal: null });
  await run;
});

test('time limit: the limit timer is maxSeconds, and when it fires the whole tree is killed and the reason is timeout', async (t) => {
  const folder = await prepared(t, { maxSeconds: 90 });
  const h = fakeHarness();
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();
  assert.equal(h.scheduler.afters[0]?.ms, 90_000);
  await h.scheduler.fireLimit();
  const outcome = await run;
  assert.deepEqual(h.agents.killed, [h.agents.lastPid]);
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.reason, 'timeout');
  assert.equal(outcome.exit.signal, 'SIGKILL');
  const result = await folder.readResult();
  assert.ok(result.kind === 'ok');
  assert.equal(result.value.reason, 'timeout');
});

test('stop request: the stop file is polled; once it exists the tree is killed and the reason is stopped', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();
  assert.equal(h.scheduler.everys[0]?.ms, DEFAULT_STOP_POLL_MS);

  await h.scheduler.tickStopPoll(); // no stop file yet
  assert.deepEqual(h.agents.killed, []);
  await folder.requestStop('user asked', new Date(0));
  await h.scheduler.tickStopPoll();
  const outcome = await run;
  assert.deepEqual(h.agents.killed, [h.agents.lastPid]);
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.reason, 'stopped');
});

test('the stop poll interval comes from the spec when it gives one', async (t) => {
  const folder = await prepared(t, { stopPollMs: 250 });
  const h = fakeHarness();
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();
  assert.equal(h.scheduler.everys[0]?.ms, 250);
  h.agents.end(h.agents.lastPid, { code: 0, signal: null });
  await run;
});

test('a stop request that is already there before the start: the agent is never started', async (t) => {
  const folder = await prepared(t);
  await folder.requestStop('too early', new Date(0));
  const h = fakeHarness();
  const outcome = await runExecution(folder, h.ports);
  assert.deepEqual(h.agents.spawned, []);
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.reason, 'stopped');
  assert.equal((await folder.readResult()).kind, 'ok');
});

test('a stop request that arrives after the agent ended on its own does not change the reason', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();
  h.agents.end(h.agents.lastPid, { code: 0, signal: null });
  await folder.requestStop('late', new Date(0));
  await h.scheduler.tickStopPoll();
  const outcome = await run;
  assert.deepEqual(h.agents.killed, []);
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.reason, 'exited');
});

test('exit then result: the agent exit code is recorded, the result carries sizes and the report, no temp file is left', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  h.agents.onSpawn = async (request) => {
    writeOutput(request, 'out-1\n', 'err-1\n');
    await writeFile(folder.reportPath, JSON.stringify({ summary: 'done', files: 2 }));
  };
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();
  h.agents.end(h.agents.lastPid, { code: 3, signal: null });
  const outcome = await run;
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.exitCode, 3);
  assert.equal(outcome.exit.reason, 'exited');

  const exit = await folder.readExit();
  const result = await folder.readResult();
  assert.ok(exit.kind === 'ok' && result.kind === 'ok');
  assert.equal(result.value.stdoutBytes, 6);
  assert.equal(result.value.stderrBytes, 6);
  assert.deepEqual(result.value.report, { summary: 'done', files: 2 });
  assert.equal(result.value.exitCode, 3);
  assert.equal(result.value.startedAt, h.clockReads[0]);
  assert.ok(exit.value.endedAt <= result.value.endedAt || exit.value.endedAt === result.value.endedAt);
  assert.deepEqual((await readdir(folder.dir)).sort(), [
    'exit.json',
    'report.json',
    'result.json',
    'spec.json',
    'started.json',
    'stderr.log',
    'stdout.log',
    'unit.json',
  ]);
  assert.deepEqual(await folder.classify(h.table), { state: 'finished', exit: exit.value });
});

test('a reader that polls while the run ends never sees a torn file, and never a result without an exit', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();
  let done = false;
  const finished = run.finally(() => {
    done = true;
  });
  h.agents.end(h.agents.lastPid, { code: 0, signal: null });
  let sawResult = false;
  while (!done) {
    const result = await folder.readResult();
    const exit = await folder.readExit();
    assert.ok(result.kind === 'ok' || result.kind === 'absent', `result read as ${result.kind}`);
    assert.ok(exit.kind === 'ok' || exit.kind === 'absent', `exit read as ${exit.kind}`);
    if (result.kind === 'ok') {
      sawResult = true;
      assert.equal(exit.kind, 'ok', 'a result without an exit');
    }
    await yieldToLoop();
  }
  await finished;
  assert.equal((await folder.readResult()).kind, 'ok');
  assert.equal(sawResult || (await folder.readResult()).kind === 'ok', true);
});

test('when an exit file is already there the first end wins and the result is built from it', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  const earlier = {
    executionId: ID,
    reason: 'stopped',
    exitCode: null,
    signal: 'SIGKILL',
    endedAt: '2030-01-01T00:00:30.000Z',
  };
  h.agents.onSpawn = async () => {
    await writeFile(folder.exitPath, JSON.stringify(earlier));
  };
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();
  h.agents.end(h.agents.lastPid, { code: 0, signal: null });
  const outcome = await run;
  assert.ok(outcome.outcome === 'finished');
  assert.deepEqual(outcome.exit, earlier);
  const result = await folder.readResult();
  assert.ok(result.kind === 'ok');
  assert.equal(result.value.reason, 'stopped');
  assert.equal(result.value.endedAt, earlier.endedAt);
});

test('output is append-only and readable by offset while the agent still runs', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  let request: Parameters<typeof writeOutput>[0] | null = null;
  h.agents.onSpawn = (r) => {
    request = r;
    writeOutput(r, 'first ');
  };
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();

  const a = await folder.readOutput('stdout', 0);
  assert.ok(a.kind === 'ok');
  assert.equal(a.bytes.toString(), 'first ');
  assert.ok(request !== null);

  // A second runner-side append between two reads: offsets stay valid and only the new part is returned.
  await appendFile(folder.outputPath('stdout'), 'second');
  const b = await folder.readOutput('stdout', a.nextOffset);
  assert.ok(b.kind === 'ok');
  assert.equal(b.bytes.toString(), 'second');
  assert.equal(b.nextOffset, 12);
  assert.equal((await folder.readOutput('stderr', 0)).kind, 'ok');

  h.agents.end(h.agents.lastPid, { code: 0, signal: null });
  await run;
});

test('unit.json holds the leader pid and creation time, and is written before the agent is released', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();
  const unit = await folder.readUnit();
  assert.ok(unit.kind === 'ok');
  assert.equal(unit.value.kind, 'job');
  assert.equal(unit.value.leader.pid, h.agents.lastPid);
  assert.equal(unit.value.leader.createdAt, `fake:${h.agents.lastPid}`);
  assert.deepEqual(await folder.unitLeader(), { pid: h.agents.lastPid, createdAt: `fake:${h.agents.lastPid}` });
  assert.deepEqual(h.agents.released, [h.agents.lastPid]);
  h.agents.end(h.agents.lastPid, { code: 0, signal: null });
  await run;
});

test('the unit record is on disk when the agent is released', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  const original = h.agents.spawnAgent;
  let recordedAtRelease: unknown = null;
  const ports = {
    ...h.ports,
    spawnAgent: async (request: Parameters<typeof original>[0]) => {
      const agent = await original(request);
      return {
        ...agent,
        go: async () => {
          recordedAtRelease = (await folder.readUnit()).kind;
          await agent.go();
        },
      };
    },
  };
  const run = runExecution(folder, ports);
  await h.scheduler.armed();
  assert.equal(recordedAtRelease, 'ok');
  h.agents.end(h.agents.lastPid, { code: 0, signal: null });
  await run;
});

test('when the leader identity cannot be read nothing is started: spawn-failed, the leader is killed, no agent released', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  h.agents.onSpawn = () => {
    h.table.unreadable = true;
  };
  const outcome = await runExecution(folder, h.ports);
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.reason, 'spawn-failed');
  assert.match(outcome.exit.detail ?? '', /identity of the unit leader/);
  assert.deepEqual(h.agents.killed, [h.agents.lastPid]);
  assert.deepEqual(h.agents.released, []);
  assert.equal((await folder.readUnit()).kind, 'absent');
});

test('when the agent cannot be released the unit is killed and the run ends as spawn-failed', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  h.agents.goFailWith = new Error('gate pipe broken');
  const outcome = await runExecution(folder, h.ports);
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.reason, 'spawn-failed');
  assert.match(outcome.exit.detail ?? '', /gate pipe broken/);
  assert.deepEqual(h.agents.killed, [h.agents.lastPid]);
});

test('a start error reported by the unit ends as spawn-failed with its message', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  const run = runExecution(folder, h.ports);
  await h.scheduler.armed();
  h.agents.end(h.agents.lastPid, { code: null, signal: null, startError: 'cannot find the command' });
  const outcome = await run;
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.reason, 'spawn-failed');
  assert.equal(outcome.exit.detail, 'cannot find the command');
});

test('a command that cannot be started ends as spawn-failed with a message, and the output files stay closed', async (t) => {
  const folder = await prepared(t);
  const h = fakeHarness();
  h.agents.failWith = new Error('spawn fake-agent ENOENT');
  const outcome = await runExecution(folder, h.ports);
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.reason, 'spawn-failed');
  assert.match(outcome.exit.detail ?? '', /ENOENT/);
  assert.equal((await folder.readUnit()).kind, 'absent');
  assert.equal((await folder.readResult()).kind, 'ok');
});

test('a real nonexistent command ends as spawn-failed', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  await folder.writeSpec(baseSpec(root, { executionId: ID, command: join(root, 'no-such-program') }));
  const h = fakeHarness();
  const outcome = await runExecution(folder, realPortsOf(h));
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.reason, 'spawn-failed');
});

test('real agent: exit code passes through, stdout and stderr land in separate files and are read by offset', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  await folder.writeSpec(realSpec(root, [{ out: 'to-out\n' }, { err: 'to-err\n' }, { out: 'more-out\n' }, { exit: 7 }], { executionId: ID }));
  const h = fakeHarness();
  const outcome = await runExecution(folder, realPortsOf(h));
  assert.ok(outcome.outcome === 'finished');
  assert.equal(outcome.exit.reason, 'exited');
  assert.equal(outcome.exit.exitCode, 7);

  const out = await folder.readOutput('stdout', 0);
  const err = await folder.readOutput('stderr', 0);
  assert.ok(out.kind === 'ok' && err.kind === 'ok');
  assert.equal(out.bytes.toString(), 'to-out\nmore-out\n');
  assert.equal(err.bytes.toString(), 'to-err\n');
  const tail = await folder.readOutput('stdout', 7);
  assert.ok(tail.kind === 'ok');
  assert.equal(tail.bytes.toString(), 'more-out\n');
  const result = await folder.readResult();
  assert.ok(result.kind === 'ok');
  assert.equal(result.value.stdoutBytes, 16);
  assert.equal(result.value.stderrBytes, 7);
});

test('real agent: report.json written in its working folder is carried into the result', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  await folder.ensureDir();
  await folder.writeSpec(realSpec(folder.dir, [{ report: { verdict: 'ok', items: [1, 2] } }, { exit: 0 }], { executionId: ID }));
  const outcome = await runExecution(folder, realPortsOf(fakeHarness()));
  assert.ok(outcome.outcome === 'finished');
  const result = await folder.readResult();
  assert.ok(result.kind === 'ok');
  assert.deepEqual(result.value.report, { verdict: 'ok', items: [1, 2] });
});

test('real agent: the environment is built from the allowlist, the denied families and canary secrets never arrive', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, ID);
  await folder.writeSpec(
    realSpec(root, [{ env: true }, { exit: 0 }], {
      executionId: ID,
      envAllow: ['MY_ALLOWED_VAR', 'ANTHROPIC_SNEAKY'],
      env: { LITERAL_VAR: 'lit', CLAUDE_LITERAL: 'no' },
    }),
  );
  const h = fakeHarness({
    ...process.env,
    CANARY_SECRET_TOKEN: 'canary-value',
    CLAUDE_CODE_OAUTH_TOKEN: 'canary-value',
    ANTHROPIC_API_KEY: 'canary-value',
    TELEGRAM_HUB_TOKEN: 'canary-value',
    ANTHROPIC_SNEAKY: 'canary-value',
    MY_ALLOWED_VAR: 'allowed',
  });
  await runExecution(folder, realPortsOf(h));
  const out = await folder.readOutput('stdout', 0);
  assert.ok(out.kind === 'ok');
  const names = (JSON.parse(out.bytes.toString().trim()) as string[]).map((n) => n.toUpperCase());
  assert.ok(names.includes('MY_ALLOWED_VAR'));
  assert.ok(names.includes('LITERAL_VAR'));
  for (const denied of ['CANARY_SECRET_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'TELEGRAM_HUB_TOKEN', 'ANTHROPIC_SNEAKY', 'CLAUDE_LITERAL']) {
    assert.ok(!names.includes(denied), `${denied} reached the agent`);
  }
  assert.equal(names.filter((n) => /^(CLAUDE|ANTHROPIC_|TELEGRAM_HUB_)/.test(n)).length, 0);
});

test('real agent: the time limit and a stop request kill the agent and the process it started', async (t) => {
  for (const how of ['timeout', 'stopped'] as const) {
    const root = await makeRoot(t);
    const pidFile = join(root, 'aux', 'grandchild.pid');
    await mkdir(dirname(pidFile));
    const folder = new ExecutionFolder(root, ID);
    await folder.writeSpec(realSpec(root, [{ child: pidFile }, { hang: true }], { executionId: ID }));
    const h = fakeHarness();
    const run = runExecution(folder, realPortsOf(h));
    await h.scheduler.armed();
    const grandchild = await readPidFile(pidFile);
    const agent = await folder.unitLeader();
    assert.ok(agent !== null);
    assert.ok(isAlive(grandchild) && isAlive(agent.pid));

    if (how === 'timeout') await h.scheduler.fireLimit();
    else {
      await folder.requestStop('test', new Date(0));
      await h.scheduler.tickStopPoll();
    }
    const outcome = await run;
    assert.ok(outcome.outcome === 'finished');
    assert.equal(outcome.exit.reason, how);
    assert.ok(await eventuallyDead(agent.pid), `agent still alive after ${how}`);
    assert.ok(await eventuallyDead(grandchild), `grandchild still alive after ${how}`);
  }
});
