import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRights, checkForSubject } from '../rights/check.ts';
import { TEST_CALL_KEY } from './test-call-key.ts';

const right = { action: 'POST /devices', target: 'file', conditions: { variant: ['one'] } };
const base = () => ({ call: right as unknown, key: TEST_CALL_KEY, suspended: false, guard: false, deny: [], roles: [], records: [], grants: [], consume: async () => true });

test('refusal precedes every source and does not consume', async () => {
  let consumed = false;
  const result = await checkRights({ ...base(), suspended: true, roles: [right], records: [{ id: 'r', number: '1', right, once: true }], consume: async () => { consumed = true; return true; } });
  assert.deepEqual(result, { allowed: false, source: 'refused', reason: 'suspended' });
  assert.equal(consumed, false);
});

test('matches complete structured calls exactly and consumes once only on successful claim', async () => {
  const record = { id: 'r', number: '1', right, once: true };
  assert.deepEqual(await checkRights({ ...base(), records: [record] }), { allowed: true, source: 'record', ref: '1' });
  assert.deepEqual(await checkRights({ ...base(), records: [record], consume: async () => false }), { allowed: false, source: 'none' });
  assert.deepEqual(await checkRights({ ...base(), records: [record], call: { ...right, conditions: { variant: ['two'] } } }), { allowed: false, source: 'none' });
});

test('checks project scope and suspensions before reading any permission', async () => {
  let consumed = 0;
  const record = { id: 'r', number: 2n, right, kind: 'permission', status: 'active', reuse: 'once', consumedAt: null, scopeType: 'project', projectId: 'other', repository: null, machineId: null, action: null, target: null };
  const tx = {
    agents: { lock: async () => {}, get: async () => ({ configuration: {} }) }, policies: { effective: async () => undefined },
    registry: { lock: async () => {}, records: { list: async () => [record], consumePermission: async () => { consumed++; return record; } } },
    rightsSuspensions: { openForAgent: async () => undefined },
    roleAssignments: { listForTask: async () => [] }, roles: { get: async () => undefined },
    rightGrants: { list: async () => [] },
  };
  const subject = { projectId: 'project', taskId: 'task', participant: 'p', agentId: 'agent', sessionRef: null, worktree: null };
  assert.deepEqual(await checkForSubject(tx as never, subject, right, new Date(0), { key: TEST_CALL_KEY }), { allowed: false, source: 'none' });
  assert.equal(consumed, 0);
  tx.rightsSuspensions.openForAgent = async () => ({ id: 's' }) as never;
  assert.deepEqual(await checkForSubject(tx as never, subject, right, new Date(0), { key: TEST_CALL_KEY }), { allowed: false, source: 'refused', reason: 'suspended' });
  assert.equal(consumed, 0);
});

test('denials and role precede records and grants; unreadable and near matches do not pass', async () => {
  const record = { id: 'r', number: '1', right, once: true };
  const grant = { id: 'g', right, callDigest: TEST_CALL_KEY.digest(right) };
  assert.deepEqual(await checkRights({ ...base(), deny: [right], roles: [right], records: [record], grants: [grant] }), { allowed: false, source: 'refused', reason: 'denied' });
  assert.deepEqual(await checkRights({ ...base(), guard: true, roles: [right] }), { allowed: false, source: 'refused', reason: 'denied' });
  assert.deepEqual(await checkRights({ ...base(), roles: [right], records: [record], grants: [grant] }), { allowed: true, source: 'role' });
  assert.deepEqual(await checkRights({ ...base(), grants: [grant] }), { allowed: true, source: 'grant', ref: 'g' });
  for (const call of [null, { action: 'read', target: 'file' }, { ...right, target: 'other' }, { ...right, action: 'write' }]) {
    assert.deepEqual(await checkRights({ ...base(), call, records: [record], grants: [grant] }), { allowed: false, source: 'none' });
  }
});

test('subject check filters record scope, status, kind and reuse before choosing a grant', async () => {
  const template = { id: 'r', number: 4n, right, kind: 'permission', status: 'active', reuse: 'standing', consumedAt: null, scopeType: 'project', projectId: 'project', repository: null, machineId: null, action: null, target: null };
  let rows: Array<Omit<typeof template, 'repository' | 'machineId' | 'action' | 'target' | 'consumedAt'> & { repository: string | null; machineId: string | null; action: string | null; target: string | null; consumedAt: Date | null }> = [template];
  const tx = {
    agents: { lock: async () => {}, get: async () => ({ configuration: {} }) }, policies: { effective: async () => undefined }, rightsSuspensions: { openForAgent: async () => undefined },
    registry: { lock: async () => {}, records: { list: async () => rows, consumePermission: async () => null } },
    roleAssignments: { listForTask: async () => [] }, roles: { get: async () => undefined },
    rightGrants: { list: async () => [{ id: 'g', right, taskId: 'task', participant: 'p', endedAt: null, callDigest: TEST_CALL_KEY.digest(right) }] },
  };
  const subject = { projectId: 'project', taskId: 'task', participant: 'p', agentId: 'agent', sessionRef: null, worktree: null };
  assert.equal((await checkForSubject(tx as never, subject, right, new Date(0), { key: TEST_CALL_KEY })).source, 'record');
  for (const changed of [{ kind: 'decision' }, { status: 'draft' }, { projectId: 'other' }, { repository: 'other' }, { machineId: 'other' }, { action: 'write' }, { target: 'other' }, { reuse: 'once', consumedAt: new Date(0) }]) {
    rows = [{ ...template, ...changed }];
    assert.equal((await checkForSubject(tx as never, subject, right, new Date(0), { key: TEST_CALL_KEY })).source, 'grant');
  }
});

test('a role decision does not consult later sources', async () => {
  const tx = {
    agents: { lock: async () => {}, get: async () => ({ configuration: {} }) }, policies: { effective: async () => undefined }, rightsSuspensions: { openForAgent: async () => undefined },
    registry: { lock: async () => {}, records: { list: async () => { throw new Error('unexpected record lookup'); } } },
    roleAssignments: { listForTask: async () => [{ participant: 'p', roleId: 'role' }] },
    roles: { get: async () => ({ status: 'active', rights: [right], deny: [] }) },
    rightGrants: { list: async () => { throw new Error('unexpected grant lookup'); } },
  };
  assert.equal((await checkForSubject(tx as never, { projectId: 'project', taskId: 'task', participant: 'p', agentId: 'agent', sessionRef: null, worktree: null }, right, new Date(0), { key: TEST_CALL_KEY })).source, 'role');
});

test('server policy and agent configuration refuse a denied tool before a role can allow it', async () => {
  const call = { action: 'tool', target: 'shell', conditions: {} };
  const subject = { projectId: 'project', taskId: 'task', participant: 'p', agentId: 'agent', sessionRef: null, worktree: null };
  const tx = {
    agents: { lock: async () => {}, get: async () => ({ configuration: { denied_tools: ['shell'] } }) },
    policies: { effective: async () => ({ allowedTools: ['shell'] }) },
    rightsSuspensions: { openForAgent: async () => undefined },
    registry: { lock: async () => {} },
    roleAssignments: { listForTask: async () => [{ participant: 'p', roleId: 'role' }] },
    roles: { get: async () => ({ status: 'active', rights: [call], deny: [] as (typeof call)[] }) },
  };
  assert.equal((await checkForSubject(tx as never, subject, call, new Date(0), { key: TEST_CALL_KEY })).source, 'refused');
  tx.agents.get = async () => ({ configuration: { denied_tools: [] } });
  tx.policies.effective = async () => ({ allowedTools: ['other'] });
  assert.equal((await checkForSubject(tx as never, subject, call, new Date(0), { key: TEST_CALL_KEY })).source, 'refused');
  tx.policies.effective = async () => ({ allowedTools: ['shell'] });
  tx.agents.get = async () => ({ configuration: { denied_tools: ['shell'] } });
  assert.equal((await checkForSubject(tx as never, subject, { action: 'inspect', target: 'item', conditions: { tool: 'shell' } }, new Date(0), { key: TEST_CALL_KEY })).source, 'refused');
});

// modules.md "Rights hook": the permission hook's call is {action 'tool', target the tool name, conditions {tool_input}}; governance.md "Rights":
// an exact match, in the order role, record, live grant; a call that cannot be read completely does not match.
const toolCall = (target = 'Bash', toolInput: unknown = { command: 'ls' }) => ({ action: 'tool', target, conditions: { tool_input: toolInput } });
const toolStore = (grants: Array<Record<string, unknown>>, extra: { records?: unknown[]; roleRights?: unknown[]; consumed?: string[] } = {}) => ({
  agents: { lock: async () => {}, get: async () => ({ configuration: {} }) }, policies: { effective: async () => undefined }, rightsSuspensions: { openForAgent: async () => undefined },
  registry: { lock: async () => {}, records: { list: async () => extra.records ?? [], consumePermission: async (id: string) => { extra.consumed?.push(id); return { id }; } } },
  roleAssignments: { listForTask: async () => extra.roleRights ? [{ participant: 'p', roleId: 'role' }] : [] },
  roles: { get: async () => ({ status: 'active', rights: extra.roleRights ?? [], deny: [] }) },
  rightGrants: { list: async () => grants },
});
const taskSubject = { projectId: 'project', taskId: 'task', participant: 'p', agentId: 'agent', sessionRef: null, worktree: null };
// An exact grant row holds the keyed digest of the call it was given for (rights/call-key.ts); the check matches by it.
const liveGrant = (call: unknown, extra: Record<string, unknown> = {}) => ({ id: 'g', right: call, taskId: 'task', participant: 'p', endedAt: null, callDigest: TEST_CALL_KEY.digest(call as never), ...extra });

test('a tool call that a live grant of the participant covers exactly is allowed by the grant', async () => {
  const tx = toolStore([liveGrant(toolCall())]);
  assert.deepEqual(await checkForSubject(tx as never, taskSubject, toolCall(), new Date(0), { key: TEST_CALL_KEY }), { allowed: true, source: 'grant', ref: 'g' });
  // key order inside the call is not a difference
  assert.equal((await checkForSubject(tx as never, taskSubject, { conditions: { tool_input: { command: 'ls' } }, target: 'Bash', action: 'tool' }, new Date(0), { key: TEST_CALL_KEY })).source, 'grant');
});

test('a tool call outside the grant (other input, other tool, other holder, ended grant, unreadable call) is not covered', async () => {
  const grant = liveGrant(toolCall());
  const calls = [toolCall('Bash', { command: 'pwd' }), toolCall('Bash', { command: 'ls', extra: 1 }), toolCall('Write'), toolCall('Bash', {}), { action: 'tool', target: 'Bash', conditions: {} },
    { action: 'tool', target: 'Bash', conditions: { tool_input: { command: 'ls' }, path: '/x' } }, { action: 'tool', target: 'Bash', conditions: { tool_input: 'ls' } }, { action: 'tool', target: '', conditions: { tool_input: {} } }];
  for (const call of calls) assert.deepEqual(await checkForSubject(toolStore([grant]) as never, taskSubject, call, new Date(0), { key: TEST_CALL_KEY }), { allowed: false, source: 'none' }, JSON.stringify(call));
  for (const other of [{ endedAt: new Date(0) }, { participant: 'other' }, { taskId: 'other' }]) {
    assert.deepEqual(await checkForSubject(toolStore([liveGrant(toolCall(), other)]) as never, taskSubject, toolCall(), new Date(0), { key: TEST_CALL_KEY }), { allowed: false, source: 'none' }, JSON.stringify(other));
  }
});

test('a tool call in an ordinary session is covered only by a live grant of that session', async () => {
  const session = { projectId: 'project', taskId: null, participant: null, agentId: null, sessionRef: 'session', worktree: null };
  const own = liveGrant(toolCall(), { taskId: null, participant: null, sessionRef: 'session' });
  assert.equal((await checkForSubject(toolStore([own]) as never, session, toolCall(), new Date(0), { key: TEST_CALL_KEY })).source, 'grant');
  for (const other of [{ sessionRef: 'other' }, { endedAt: new Date(0) }, { taskId: 'task' }]) {
    assert.equal((await checkForSubject(toolStore([{ ...own, ...other }]) as never, session, toolCall(), new Date(0), { key: TEST_CALL_KEY })).source, 'none', JSON.stringify(other));
  }
});

test('a tool call keeps the order: refusal, role, record, grant', async () => {
  const consumed: string[] = [];
  const record = { id: 'rec', number: 3n, right: toolCall(), kind: 'permission', status: 'active', reuse: 'once', consumedAt: null, scopeType: 'global', projectId: null, repository: null, machineId: null, action: null, target: null };
  assert.deepEqual(await checkForSubject(toolStore([liveGrant(toolCall())], { records: [record], consumed }) as never, taskSubject, toolCall(), new Date(0), { key: TEST_CALL_KEY }), { allowed: true, source: 'record', ref: '3' });
  assert.deepEqual(consumed, ['rec']);
  assert.equal((await checkForSubject(toolStore([liveGrant(toolCall())], { roleRights: [toolCall()] }) as never, taskSubject, toolCall(), new Date(0), { key: TEST_CALL_KEY })).source, 'role');
  const refused = toolStore([liveGrant(toolCall())]);
  refused.agents.get = async () => ({ configuration: { denied_tools: ['Bash'] } });
  assert.equal((await checkForSubject(refused as never, taskSubject, toolCall(), new Date(0), { key: TEST_CALL_KEY })).source, 'refused');
  refused.agents.get = async () => ({ configuration: {} });
  refused.rightsSuspensions.openForAgent = async () => ({ id: 's' }) as never;
  assert.equal((await checkForSubject(refused as never, taskSubject, toolCall(), new Date(0), { key: TEST_CALL_KEY })).source, 'refused');
});

test('only a tool call is lifted: another action with a grant still asks before the worker guards exist', async () => {
  const other = { action: 'read', target: 'file', conditions: { tool_input: {} } };
  assert.deepEqual(await checkForSubject(toolStore([liveGrant(other)]) as never, taskSubject, other, new Date(0), { key: TEST_CALL_KEY }), { allowed: false, source: 'none' });
});

test('a worker-guarded call without a server guard result asks before spending a permission', async () => {
  const call = { action: 'tool', target: 'shell', conditions: { path: '/workspace/file' } };
  const subject = { projectId: 'project', taskId: 'task', participant: 'p', agentId: 'agent', sessionRef: null, worktree: null };
  const tx = {
    agents: { lock: async () => {}, get: async () => ({ configuration: {} }) },
    policies: { effective: async () => ({ allowedTools: ['shell'] }) },
    rightsSuspensions: { openForAgent: async () => undefined }, registry: { lock: async () => {} },
    roleAssignments: { listForTask: async () => [{ participant: 'p', roleId: 'role' }] },
    roles: { get: async () => ({ status: 'active', rights: [call], deny: [] as (typeof call)[] }) },
  };
  assert.deepEqual(await checkForSubject(tx as never, subject, call, new Date(0), { key: TEST_CALL_KEY }), { allowed: false, source: 'none' });
  for (const guarded of [
    { action: 'inspect', target: '/workspace/file', conditions: {} },
    { action: 'inspect', target: 'C:relative', conditions: {} },
    { action: 'read', target: 'file', conditions: {} },
    { action: 'inspect', target: 'file', conditions: { tool: null } },
  ]) {
    assert.deepEqual(await checkForSubject(tx as never, subject, guarded, new Date(0), { key: TEST_CALL_KEY }), { allowed: false, source: 'none' });
  }
  tx.roles.get = async () => ({ status: 'active', rights: [call], deny: [call] });
  assert.equal((await checkForSubject(tx as never, subject, call, new Date(0), { key: TEST_CALL_KEY })).source, 'refused');
});


// The width of a grant (governance.md "The width of a grant"): a grant covers by its width, after the refusals, the role and the records, and a
// dangerous call is covered by an exact grant only. The tool calls are the permission hook's; the grant rows are the database's.
const wide = (call: unknown, scope: string, scopeKey: string | null, extra: Record<string, unknown> = {}) => liveGrant(call, { scope, scopeKey, ...extra });
const bashCall = (command: string, extra: Record<string, unknown> = {}) => toolCall('Bash', { command, ...extra });
const answerOf = async (grants: Array<Record<string, unknown>>, call: unknown, extra: Parameters<typeof toolStore>[1] = {}) => checkForSubject(toolStore(grants, extra) as never, taskSubject, call as never, new Date(0), { key: TEST_CALL_KEY });

test('a command-width grant covers the same program and subcommand with other arguments, without a new request', async () => {
  const grant = wide(bashCall('git diff --stat'), 'command', 'git diff');
  assert.deepEqual(await answerOf([grant], bashCall('git diff --stat HEAD~2 -- src/a.ts')), { allowed: true, source: 'grant', ref: 'g' });
  assert.deepEqual(await answerOf([grant], bashCall('git status')), { allowed: false, source: 'none' });
  assert.deepEqual(await answerOf([grant], toolCall('PowerShell', { command: 'git diff' })), { allowed: false, source: 'none' });
});

test('a command-width grant never covers a compound line, a substitution or a redirection, and never a dangerous call', async () => {
  const grant = wide(bashCall('ls docs'), 'command', 'ls');
  for (const line of ['ls; rm -rf x', 'ls && rm x', 'ls | sh', 'ls & x', 'ls $(rm x)', 'ls `rm x`', 'ls > a', 'ls\nrm x']) assert.equal((await answerOf([grant], bashCall(line))).source, 'none', line); // removal-guard: data-only
  const log = wide(bashCall('git log --oneline'), 'command', 'git log');
  assert.equal((await answerOf([log], bashCall('git log --output=x'))).source, 'none');
  assert.equal((await answerOf([log], bashCall('git log -3'))).source, 'grant');
  // A program off the allowlist is never covered wide, even with a grant stored under its key (a row from before the allowlist).
  const commit = wide(bashCall('git commit -m a'), 'command', 'git commit');
  assert.equal((await answerOf([commit], bashCall('git commit -m b'))).source, 'none');
});

test('a tool-width grant covers any input of that tool, for any plain command and any file, and no other tool', async () => {
  const read = wide(toolCall('Read', { file_path: 'a.ts' }), 'tool', 'Read');
  assert.equal((await answerOf([read], toolCall('Read', { file_path: 'docs/b.md', limit: 5 }))).source, 'grant');
  assert.equal((await answerOf([read], toolCall('Grep', { pattern: 'x' }))).source, 'none');
  assert.equal((await answerOf([read], toolCall('Read', { file_path: '.env' }))).source, 'none');
  const shell = wide(bashCall('ls'), 'tool', 'Bash');
  assert.equal((await answerOf([shell], bashCall('git status'))).source, 'grant');
  for (const line of ['rm -rf /', 'git push', 'curl https://example.invalid', 'ls; ls', 'cat .env', 'npm install x', 'npm test', 'cat /etc/passwd']) assert.equal((await answerOf([shell], bashCall(line))).source, 'none', line); // removal-guard: data-only
});

test('an exact grant still covers the dangerous call it was given for, and only that call', async () => {
  const exact = liveGrant(bashCall('git push origin task-branch'));
  assert.equal((await answerOf([exact], bashCall('git push origin task-branch'))).source, 'grant');
  assert.equal((await answerOf([exact], bashCall('git push origin other'))).source, 'none');
  const stored = wide(bashCall('git push origin task-branch'), 'exact', null);
  assert.equal((await answerOf([stored], bashCall('git push origin task-branch'))).source, 'grant');
  assert.equal((await answerOf([stored], bashCall('git push origin other'))).source, 'none');
});

test('a width is judged on the raw call: a secret in a value the allowlist reads as a word changes nothing', async () => {
  const token = `ghp_${'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5'}`;
  const grant = wide(bashCall('git log --author=[redacted] --since=1.week'), 'command', 'git log');
  assert.equal((await answerOf([grant], bashCall(`git log --author=${token} --since=2.weeks`))).source, 'grant');
});

// The path bound: the check passes the worktree of the calling run (RightSubject.worktree) to grantCovers, so an absolute path inside it is covered
// by a tool width and one outside it is not; a subject without a worktree (a session, a run with none yet) keeps every absolute path exact.
test('a tool-width grant covers an absolute path inside the calling run\'s worktree only; without a worktree an absolute path is exact', async () => {
  const worktree = 'C:\\work\\wt-task';
  const read = wide(toolCall('Read', { file_path: 'a.ts' }), 'tool', 'Read');
  const check = (subject: typeof taskSubject | { [key: string]: unknown }, filePath: string) => checkForSubject(toolStore([read]) as never, subject as never, toolCall('Read', { file_path: filePath }) as never, new Date(0), { key: TEST_CALL_KEY });
  const bound = { ...taskSubject, worktree };
  assert.equal((await check(bound, 'C:\\work\\wt-task\\src\\b.ts')).source, 'grant');
  assert.equal((await check(bound, 'C:/work/wt-task/docs/c.md')).source, 'grant');
  for (const outside of ['C:\\work\\other\\b.ts', 'C:\\work\\wt-task-sibling\\b.ts', 'C:\\work\\wt-task\\..\\other\\b.ts', 'C:\\work\\wt-task\\.env', 'D:\\work\\wt-task\\b.ts']) {
    assert.equal((await check(bound, outside)).source, 'none', outside);
  }
  assert.equal((await check(taskSubject, 'C:\\work\\wt-task\\src\\b.ts')).source, 'none', 'a run without a worktree');
  const session = { projectId: 'project', taskId: null, participant: null, agentId: null, sessionRef: 'session', worktree: null };
  const own = wide(toolCall('Read', { file_path: 'a.ts' }), 'tool', 'Read', { taskId: null, participant: null, sessionRef: 'session' });
  assert.equal((await checkForSubject(toolStore([own]) as never, session, toolCall('Read', { file_path: 'C:\\work\\wt-task\\src\\b.ts' }), new Date(0), { key: TEST_CALL_KEY })).source, 'none', 'a session has no worktree');
  assert.equal((await checkForSubject(toolStore([own]) as never, session, toolCall('Read', { file_path: 'src/b.ts' }), new Date(0), { key: TEST_CALL_KEY })).source, 'grant');
});

test('a refusal, a role and a record come before a wide grant, and a suspended agent gets nothing from it', async () => {
  const grant = wide(bashCall('ls'), 'tool', 'Bash');
  const refused = toolStore([grant]);
  refused.agents.get = async () => ({ configuration: { denied_tools: ['Bash'] } });
  assert.equal((await checkForSubject(refused as never, taskSubject, bashCall('pwd') as never, new Date(0), { key: TEST_CALL_KEY })).source, 'refused');
  const suspended = toolStore([grant]);
  suspended.rightsSuspensions.openForAgent = async () => ({ id: 's' }) as never;
  assert.equal((await checkForSubject(suspended as never, taskSubject, bashCall('pwd') as never, new Date(0), { key: TEST_CALL_KEY })).source, 'refused');
  assert.equal((await answerOf([grant], bashCall('pwd'), { roleRights: [bashCall('pwd')] })).source, 'role');
  const record = { id: 'rec', number: 7n, right: bashCall('pwd'), kind: 'permission', status: 'active', reuse: 'standing', consumedAt: null, scopeType: 'global', projectId: null, repository: null, machineId: null, action: null, target: null };
  assert.deepEqual(await answerOf([grant], bashCall('pwd'), { records: [record] }), { allowed: true, source: 'record', ref: '7' });
});

test('an ended, foreign or unknown-width grant covers nothing; a wide grant of another participant or task is not used', async () => {
  const call = bashCall('pwd');
  for (const grant of [wide(bashCall('ls'), 'tool', 'Bash', { endedAt: new Date(0) }), wide(bashCall('ls'), 'tool', 'Bash', { participant: 'other' }), wide(bashCall('ls'), 'tool', 'Bash', { taskId: 'other' }),
    wide(bashCall('ls'), 'planet', 'Bash'), wide(bashCall('ls'), 'tool', null), wide(bashCall('ls'), 'tool', 'Write'), wide(bashCall('ls'), 'command', null)]) {
    assert.equal((await answerOf([grant], call)).source, 'none', JSON.stringify(grant));
  }
});

test('a grant row with no width columns (a row read before the migration) is exact', async () => {
  const old = liveGrant(bashCall('ls'));
  assert.equal((await answerOf([old], bashCall('ls'))).source, 'grant');
  assert.equal((await answerOf([old], bashCall('pwd'))).source, 'none');
});