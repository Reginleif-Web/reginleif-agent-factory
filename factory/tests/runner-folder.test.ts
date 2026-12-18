import assert from 'node:assert/strict';
import { appendFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import {
  ExecutionFolder,
  assertExecutionId,
  defaultExecutionsRoot,
  writeFileAtomic,
  writeFileExclusive,
} from '../runner/execution-folder.ts';
import { identityState, killIdentity, type ProcessControl } from '../runner/identity.ts';
import { FakeTable, baseSpec, makeRoot } from './runner-harness.ts';

const marker = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ executionId: 'e1', pid: 100, createdAt: 'c1', startedAt: '2030-01-01T00:00:00.000Z', ...over });
const exitRecord = JSON.stringify({ executionId: 'e1', reason: 'exited', exitCode: 0, signal: null, endedAt: '2030-01-01T00:01:00.000Z' });

test('layout: one folder per execution under the root, fixed file names', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  assert.equal(folder.dir, join(root, 'e1'));
  assert.deepEqual(
    [folder.specPath, folder.markerPath, folder.unitPath, folder.stopPath, folder.exitPath, folder.resultPath, folder.reportPath].map(
      (p) => p.slice(folder.dir.length + 1),
    ),
    ['spec.json', 'started.json', 'unit.json', 'stop.json', 'exit.json', 'result.json', 'report.json'],
  );
  assert.equal(folder.outputPath('stdout').slice(folder.dir.length + 1), 'stdout.log');
  assert.equal(folder.outputPath('stderr').slice(folder.dir.length + 1), 'stderr.log');
});

test('the default root is under the home folder, in .agent-rig/factory/executions', () => {
  assert.equal(defaultExecutionsRoot('/h'), join('/h', '.agent-rig', 'factory', 'executions'));
});

test('an execution id that could leave the folder is refused', async (t) => {
  const root = await makeRoot(t);
  for (const bad of ['', '..', '../x', 'a/b', 'a\\b', '.hidden', 'a b', 'x'.repeat(129)]) {
    assert.throws(() => assertExecutionId(bad), /invalid execution id/, JSON.stringify(bad));
    assert.throws(() => new ExecutionFolder(root, bad));
  }
  assert.equal(assertExecutionId('exec_1-A'), 'exec_1-A');
});

test('the spec is written whole and read back; defaults are filled in; no temp file is left', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  await folder.writeSpec(baseSpec(root, { executionId: 'e1' }));
  const read = await folder.readSpec();
  assert.equal(read.kind, 'ok');
  if (read.kind === 'ok') {
    assert.deepEqual(read.value.env, {});
    assert.deepEqual(read.value.envAllow, []);
    assert.equal(read.value.maxSeconds, 60);
  }
  assert.deepEqual(await readdir(folder.dir), ['spec.json']);
});

test('reads never throw: absent, invalid json, wrong shape, and a folder in place of a file', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  assert.deepEqual(await folder.readSpec(), { kind: 'absent' });
  await folder.ensureDir();
  await writeFile(folder.specPath, '{"command": ');
  assert.equal((await folder.readSpec()).kind, 'invalid');
  await writeFile(folder.markerPath, JSON.stringify({ pid: 'x' }));
  assert.equal((await folder.readMarker()).kind, 'invalid');
  await mkdir(folder.exitPath);
  assert.equal((await folder.readExit()).kind, 'unreadable');
  assert.equal((await folder.readResult()).kind, 'absent');
});

test('output is read by offset: a range, the next offset, the end, and growth between reads', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  await folder.ensureDir();
  assert.deepEqual(await folder.readOutput('stdout', 0), { kind: 'absent' });
  assert.equal(await folder.outputSize('stdout'), 0);

  await writeFile(folder.outputPath('stdout'), 'hello ');
  const first = await folder.readOutput('stdout', 0);
  assert.ok(first.kind === 'ok');
  assert.equal(first.bytes.toString(), 'hello ');
  assert.equal(first.nextOffset, 6);

  await appendFile(folder.outputPath('stdout'), 'world');
  const second = await folder.readOutput('stdout', first.nextOffset);
  assert.ok(second.kind === 'ok');
  assert.equal(second.bytes.toString(), 'world');
  assert.equal(second.offset, 6);
  assert.equal(second.nextOffset, 11);

  const capped = await folder.readOutput('stdout', 2, 3);
  assert.ok(capped.kind === 'ok');
  assert.equal(capped.bytes.toString(), 'llo');
  assert.equal(capped.nextOffset, 5);

  const atEnd = await folder.readOutput('stdout', 11);
  assert.ok(atEnd.kind === 'ok');
  assert.equal(atEnd.bytes.length, 0);
  assert.equal(atEnd.nextOffset, 11);

  const beyond = await folder.readOutput('stdout', 50);
  assert.ok(beyond.kind === 'ok');
  assert.equal(beyond.bytes.length, 0);
  assert.equal(beyond.nextOffset, 11);

  assert.equal((await folder.readOutput('stdout', -1)).kind, 'unreadable');
  assert.equal((await folder.readOutput('stdout', 1.5)).kind, 'unreadable');
  assert.equal(await folder.outputSize('stdout'), 11);
});

test('exclusive write never replaces; atomic write replaces whole; neither leaves a temp file', async (t) => {
  const root = await makeRoot(t);
  const target = join(root, 'f.json');
  assert.equal(await writeFileExclusive(target, 'one'), true);
  assert.equal(await writeFileExclusive(target, 'two'), false);
  await writeFileAtomic(target, 'three');
  assert.deepEqual(await readdir(root), ['f.json']);
  const folder = new ExecutionFolder(root, 'e1');
  await folder.requestStop('first', new Date(0));
  await folder.requestStop('second', new Date(1000));
  const stop = await folder.readStopRequest();
  assert.ok(stop.kind === 'ok');
  assert.equal(stop.value.reason, 'first');
});

test('classify: no folder and an empty folder both mean not-started', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  const table = new FakeTable();
  assert.deepEqual(await folder.classify(table), { state: 'not-started' });
  await folder.ensureDir();
  await folder.writeSpec(baseSpec(root, { executionId: 'e1' }));
  assert.deepEqual(await folder.classify(table), { state: 'not-started' });
});

test('classify: an exit file means finished, whatever the process table says', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  await folder.ensureDir();
  await writeFile(folder.markerPath, marker());
  await writeFile(folder.exitPath, exitRecord);
  const table = new FakeTable();
  table.unreadable = true;
  const state = await folder.classify(table);
  assert.equal(state.state, 'finished');
});

test('classify: a valid exit file is decided without asking the process table at all', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  await folder.ensureDir();
  await writeFile(folder.markerPath, marker());
  await writeFile(folder.exitPath, exitRecord);
  let asked = 0;
  const state = await folder.classify({
    creationTime: async () => {
      asked += 1;
      return { kind: 'unreadable', error: 'must not be asked' };
    },
  });
  assert.equal(state.state, 'finished');
  assert.equal(asked, 0);
});

test('classify: the exit file written while the table is read wins over every answer of the table (engineer run C3)', async (t) => {
  for (const answer of ['unreadable', 'alive', 'gone'] as const) {
    const root = await makeRoot(t);
    const folder = new ExecutionFolder(root, 'e1');
    await folder.ensureDir();
    await writeFile(folder.markerPath, marker());
    // The runner writes its end during the read of its own process, which then reads as the table answers.
    const state = await folder.classify({
      creationTime: async () => {
        await writeFile(folder.exitPath, exitRecord);
        return answer === 'unreadable' ? { kind: 'unreadable', error: 'start time of an exiting process' } : answer === 'alive' ? { kind: 'ok', createdAt: 'c1' } : { kind: 'gone' };
      },
    });
    assert.equal(state.state, 'finished', answer);
  }
});

test('classify: no exit file and an unreadable table is unclear; no exit file and a gone process is died', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  await folder.ensureDir();
  await writeFile(folder.markerPath, marker());
  const table = new FakeTable();
  table.unreadable = true;
  table.unreadableError = 'powershell exit 3221225794: the application failed to initialize';
  const unclear = await folder.classify(table);
  assert.equal(unclear.state, 'unclear');
  assert.ok(unclear.state === 'unclear' && unclear.reason.includes('powershell exit 3221225794'), 'the reason keeps the underlying error');
  table.unreadable = false;
  assert.equal((await folder.classify(table)).state, 'died');
});

test('classify: marker and the same pid with the same creation time means running', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  await folder.ensureDir();
  await writeFile(folder.markerPath, marker());
  const table = new FakeTable();
  table.set(100, 'c1');
  assert.equal((await folder.classify(table)).state, 'running');
});

test('classify: marker without exit and the process gone means died, with the unit record when there is one', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  await folder.ensureDir();
  await writeFile(folder.markerPath, marker());
  const table = new FakeTable();
  const bare = await folder.classify(table);
  assert.equal(bare.state, 'died');
  assert.ok(bare.state === 'died' && bare.unit === null);

  await writeFile(
    folder.unitPath,
    JSON.stringify({ executionId: 'e1', kind: 'job', leader: { pid: 200, createdAt: 'a1' }, preparedAt: '2030-01-01T00:00:01.000Z' }),
  );
  const withUnit = await folder.classify(table);
  assert.ok(withUnit.state === 'died' && withUnit.unit?.leader.pid === 200);
  assert.deepEqual(await folder.unitLeader(), { pid: 200, createdAt: 'a1' });
});

test('identity recycle: the runner pid reused by another process reads as died, never as running', async (t) => {
  const root = await makeRoot(t);
  const folder = new ExecutionFolder(root, 'e1');
  await folder.ensureDir();
  await writeFile(folder.markerPath, marker());
  const table = new FakeTable();
  table.set(100, 'c1');
  assert.equal((await folder.classify(table)).state, 'running');
  table.set(100, 'c2'); // the old runner died, an unrelated process got pid 100
  assert.equal((await folder.classify(table)).state, 'died');
});

test('identity recycle: killIdentity touches only the process with the recorded creation time', async () => {
  const killed: number[] = [];
  const control: ProcessControl = {
    killTree: async (pid) => {
      killed.push(pid);
    },
  };
  const table = new FakeTable();
  const id = { pid: 200, createdAt: 'a1' };

  assert.equal(await killIdentity(table, control, id), 'not-running');
  table.set(200, 'other');
  assert.equal(await identityState(table, id), 'recycled');
  assert.equal(await killIdentity(table, control, id), 'recycled');
  assert.deepEqual(killed, []);

  table.unreadable = true;
  assert.equal(await killIdentity(table, control, id), 'unreadable');
  assert.deepEqual(killed, []);

  table.unreadable = false;
  table.set(200, 'a1');
  assert.equal(await killIdentity(table, control, id), 'killed');
  assert.deepEqual(killed, [200]);
});

test('F10: an unreadable folder or file is a defined unclear state, never a throw and never not-started', async (t) => {
  const root = await makeRoot(t);
  const table = new FakeTable();

  const exitIsFolder = new ExecutionFolder(root, 'f1');
  await mkdir(exitIsFolder.exitPath, { recursive: true });
  const a = await exitIsFolder.classify(table);
  assert.equal(a.state, 'unclear');

  const markerIsFolder = new ExecutionFolder(root, 'f2');
  await mkdir(markerIsFolder.markerPath, { recursive: true });
  assert.equal((await markerIsFolder.classify(table)).state, 'unclear');

  const markerCut = new ExecutionFolder(root, 'f3');
  await markerCut.ensureDir();
  await writeFile(markerCut.markerPath, '{"executionId":"f3","pid":');
  assert.equal((await markerCut.classify(table)).state, 'unclear');

  const exitCut = new ExecutionFolder(root, 'f4');
  await exitCut.ensureDir();
  await writeFile(exitCut.markerPath, marker());
  await writeFile(exitCut.exitPath, '{"reason":');
  assert.equal((await exitCut.classify(table)).state, 'unclear');

  const dirIsFile = new ExecutionFolder(root, 'f5');
  await writeFile(dirIsFile.dir, 'not a folder');
  assert.equal((await dirIsFile.classify(table)).state, 'unclear');

  const tableDown = new ExecutionFolder(root, 'f6');
  await tableDown.ensureDir();
  await writeFile(tableDown.markerPath, marker());
  table.unreadable = true;
  assert.equal((await tableDown.classify(table)).state, 'unclear');

  // The reads of an unreadable folder do not throw either.
  assert.equal((await exitIsFolder.readExit()).kind, 'unreadable');
  assert.equal((await dirIsFile.readSpec()).kind === 'ok', false);
  assert.equal(await dirIsFile.unitLeader(), null);
});
