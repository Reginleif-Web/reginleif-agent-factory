import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runProfile, withoutSource } from '../rights/run-profile.ts';
import { buildProfile } from '../adapters/claude/profile.ts';
import { buildCodexProfile } from '../adapters/codex/profile.ts';
import type { Right } from '../rights/check.ts';

// A grant is never expressed wider than its stored width (governance.md "The width of a grant"). The grant row holds the request's own call and
// the width the code confirmed; the run's profile holds what the grant covers, and each adapter writes only rules no wider than that. The
// review found an exact Bash grant written as a rule for the whole Bash tool in every later run's profile.
const call = (tool: string, input: Record<string, unknown>): Right => ({ action: 'tool', target: tool, conditions: { tool_input: input } });
type Grant = { id: string; right: Right; scope: string | null; scopeKey: string | null };
const store = (grants: Grant[]) => ({
  rightsSuspensions: { openForAgent: async () => undefined },
  registry: { lock: async () => {}, regulations: { active: async () => undefined }, records: { list: async () => [] } },
  roleAssignments: { listForTask: async () => [] }, roles: { get: async () => undefined },
  rightGrants: { list: async () => grants.map(grant => ({ ...grant, taskId: 'task', participant: 'p', endedAt: null })) },
});
const subject = { agentId: 'agent', taskId: 'task', participant: 'p', projectId: 'project', repository: null, machineId: null };
const profileOf = async (grants: Grant[]) => (await runProfile(store(grants) as never, subject)).map(withoutSource);
const claudeRules = (rights: readonly Right[]) => buildProfile({ role: 'implement', rights, worktreePath: 'C:\\work\\wt', taskDir: 'C:\\work\\task', protectedText: [] }).profile.allowedTools;

const GRANTS: Grant[] = [
  { id: 'exact-bash', right: call('Bash', { command: 'git status' }), scope: 'exact', scopeKey: null },
  { id: 'old-row', right: call('Bash', { command: 'npm test' }), scope: null, scopeKey: null },
  { id: 'command', right: call('Bash', { command: 'git diff --stat' }), scope: 'command', scopeKey: 'git diff' },
  { id: 'shell-tool', right: call('Bash', { command: 'ls src' }), scope: 'tool', scopeKey: 'Bash' },
  { id: 'exact-edit', right: call('Edit', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }), scope: 'exact', scopeKey: null },
  { id: 'exact-web', right: call('WebFetch', { url: 'https://github.com/org/repo' }), scope: 'exact', scopeKey: null },
];

test('an exact, command or shell-tool grant stays the call in the profile, and no adapter writes a rule for it', async () => {
  const rights = await profileOf(GRANTS);
  assert.deepEqual(rights, GRANTS.map(grant => grant.right), 'the profile holds each grant as its own call');
  assert.deepEqual([...claudeRules(rights)], ['Read', 'Glob', 'Grep'], 'Claude: no Bash, Edit or WebFetch rule');
  const codex = buildCodexProfile({ role: 'implement', rights });
  assert.equal(codex.profile.sandbox, 'read-only', 'Codex: no grant of a call widens the sandbox');
  assert.deepEqual(codex.profile.rights, []);
});

// The tool width of a file tool covers a path only inside the run's worktree and never a secret or dangerous path (rights/grant-scope.ts): a
// bare `Edit` rule would let the run write `.env` inside its worktree. It stays the call, so the run's hook asks the server's check, which applies
// the bound (one decision point, governance.md "Rights").
test('a tool width of a file tool stays the call in the profile: no adapter writes the bare tool for it', async () => {
  const edit = { id: 'tool-edit', right: call('Edit', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }), scope: 'tool', scopeKey: 'Edit' };
  const write = { id: 'tool-write', right: call('Write', { file_path: 'src/b.ts', content: 'x' }), scope: 'tool', scopeKey: 'Write' };
  const forged = { id: 'tool-forged', right: call('Read', { file_path: 'src/a.ts' }), scope: 'tool', scopeKey: 'Write' };
  const rights = await profileOf([edit, write, forged]);
  assert.deepEqual(rights, [edit.right, write.right, forged.right]);
  assert.deepEqual([...claudeRules(rights)], ['Read', 'Glob', 'Grep'], 'Claude: no Edit or Write rule');
});

test('Codex: a call-shaped right, even for the sandbox action, is dropped; only a plain sandbox right selects a mode', () => {
  const calls: Right[] = [call('Bash', { command: 'git status' }), { action: 'sandbox', target: 'workspace-write', conditions: { tool_input: {} } }];
  const built = buildCodexProfile({ role: 'implement', rights: [...calls, { action: 'sandbox', target: 'workspace-write', conditions: null }] });
  assert.equal(built.profile.sandbox, 'workspace-write');
  assert.deepEqual(built.dropped.map(entry => entry.right), calls);
});
