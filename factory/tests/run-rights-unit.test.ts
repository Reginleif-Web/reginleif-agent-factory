import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRights } from '../rights/run-profile.ts';

// What a run starts with (rights/run-profile.ts), over stub records: the role, the standing records that reach the run, the live
// grants; a single-use right, a right the role denies, a right of another scope and a malformed right never enter.
const bash = { action: 'tool', target: 'Bash', conditions: { commands: ['git status'] } };
const write = { action: 'tool', target: 'Write', conditions: {} };
const fetch = { action: 'tool', target: 'WebFetch', conditions: {} };
const onceFetch = { action: 'tool', target: 'WebFetch', conditions: { once: true } };
const regulation = 'regulation-1';

function store(over: { suspended?: boolean; role?: unknown; records?: unknown[]; grants?: unknown[] } = {}) {
  const role = over.role === undefined ? { id: 'r1', status: 'active', regulationVersionId: regulation, rights: [bash, onceFetch, { action: 'tool' }], deny: [] } : over.role;
  return {
    registry: { lock: async () => undefined, regulations: { active: async () => ({ id: regulation }) }, records: { list: async () => over.records ?? [] } },
    roles: { get: async () => role },
    roleAssignments: { listForTask: async () => [{ participant: 'builder', roleId: 'r1' }] },
    rightGrants: { list: async () => over.grants ?? [] },
    rightsSuspensions: { openForAgent: async () => (over.suspended ? { id: 's' } : undefined) },
  } as never;
}
const subject = { agentId: 'a1', taskId: 't1', participant: 'builder', projectId: 'p1', repository: 'https://example.invalid/r.git', machineId: 'machine-a' };
const record = (right: unknown, over: Record<string, unknown> = {}) => ({ kind: 'permission', status: 'active', scopeType: 'global', projectId: null, repository: null, machineId: null, reuse: 'standing', id: 'rec', right, ...over });
const grant = (right: unknown, over: Record<string, unknown> = {}) => ({ id: 'g1', taskId: 't1', participant: 'builder', endedAt: null, right, ...over });

test('role rights, standing records and live grants make the profile; single-use and malformed rights are left out', async () => {
  const rights = await runRights(store({ records: [record(write), record(onceFetch, { id: 'rec2' }), record({ action: 'tool' }, { id: 'rec3' })], grants: [grant(fetch)] }), subject);
  assert.deepEqual(rights.map(right => right.target).sort(), ['Bash', 'WebFetch', 'Write']);
  assert.ok(rights.every(right => right.conditions === null || typeof right.conditions === 'object'));
});

test('a single-use record is left out even when its right does not say so', async () => {
  assert.deepEqual(await runRights(store({ role: null, records: [record(write, { reuse: 'once' })] }), subject), []);
});

test('records reach a run by scope, repository and machine', async () => {
  const records = [
    record(write, { id: 'a', scopeType: 'project', projectId: 'p1' }),
    record({ ...write, target: 'Edit' }, { id: 'b', scopeType: 'project', projectId: 'p2' }),
    record({ ...write, target: 'Glob' }, { id: 'c', repository: 'https://example.invalid/other.git' }),
    record({ ...write, target: 'Grep' }, { id: 'd', machineId: 'machine-b' }),
    record({ ...write, target: 'Read' }, { id: 'e', repository: subject.repository, machineId: 'machine-a' }),
    record({ ...write, target: 'NotebookEdit' }, { id: 'f', status: 'draft' }),
  ];
  assert.deepEqual((await runRights(store({ role: null, records }), subject)).map(right => right.target).sort(), ['Read', 'Write']);
  assert.deepEqual((await runRights(store({ role: null, records }), { ...subject, projectId: null })).map(right => right.target).sort(), ['Read']);
});

test('the role denies a right whatever a record or a grant says, and the same right is listed once', async () => {
  const role = { id: 'r1', status: 'active', regulationVersionId: regulation, rights: [bash], deny: [write] };
  const rights = await runRights(store({ role, records: [record(write), record(bash)], grants: [grant(write), grant(bash)] }), subject);
  assert.deepEqual(rights, [{ action: 'tool', target: 'Bash', conditions: { commands: ['git status'] } }]);
});

test('a run with no participant has no role and no grant, only the records', async () => {
  const rights = await runRights(store({ records: [record(write)], grants: [grant(fetch)] }), { ...subject, participant: null });
  assert.deepEqual(rights.map(right => right.target), ['Write']);
});

test('a role of a regulation that is no longer active gives nothing; a suspended agent holds none at all', async () => {
  const stale = { id: 'r1', status: 'active', regulationVersionId: 'older', rights: [bash], deny: [] };
  assert.deepEqual(await runRights(store({ role: stale }), subject), []);
  assert.deepEqual(await runRights(store({ suspended: true, records: [record(write)], grants: [grant(fetch)] }), subject), []);
});
