import { canonicalJson } from '../api/second-press.ts';
import { routes } from '../contracts/routes.ts';
import type { Repo } from '../db/repo/index.ts';
import { grantCovers, toolCallOf } from './grant-scope.ts';
import { redactRight } from './redact.ts';

export type Right = { action: string; target: string; conditions: unknown };
type RecordRight = { id: string; number: string; right: unknown; once: boolean };
type GrantRight = { id: string; right: unknown; scope?: string | null; scopeKey?: string | null };
export type CheckInput = {
  call: unknown; suspended: boolean; guard: boolean; deny: readonly unknown[]; roles: readonly unknown[];
  records: readonly RecordRight[]; grants: readonly GrantRight[]; consume: (id: string) => Promise<boolean>;
};
export type CheckAnswer = { allowed: boolean; source: 'role' | 'record' | 'grant' | 'refused' | 'none'; ref?: string; reason?: string };

function readable(value: unknown): value is Right {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    typeof Reflect.get(value, 'action') === 'string' && typeof Reflect.get(value, 'target') === 'string' &&
    Object.hasOwn(value, 'conditions');
}
// Both sides are compared in the redacted form (rights/redact.ts, security.md T12): a call with a secret in it is the stored call with the
// secret masked, and a right an earlier version stored with the secret still matches without the check ever returning it.
function matches(value: unknown, redactedCall: unknown): boolean {
  return readable(value) && readable(redactedCall) && canonicalJson(redactRight(value)) === canonicalJson(redactedCall);
}
// modules.md, the permission hook: `action` `tool`, `target` the tool name, `conditions` exactly `{ tool_input }`, the tool's whole input.
export function isToolCall(call: Right): boolean {
  return toolCallOf(call) !== undefined;
}
// A grant covers a call by its width (rights/grant-scope.ts): `exact` is the whole-structure match of every other source; `command` and `tool`
// are decided by the grant's key, the tool, and the danger rule applied to the call itself, so a dangerous call needs an exact grant.
function grantMatches(grant: GrantRight, redactedCall: unknown): boolean {
  if (!grant.scope || grant.scope === 'exact') return matches(grant.right, redactedCall);
  return readable(grant.right) && readable(redactedCall) && grantCovers({ right: redactRight(grant.right), scope: grant.scope, scopeKey: grant.scopeKey }, redactedCall);
}
export async function checkRights(input: CheckInput): Promise<CheckAnswer> {
  if (input.suspended) return { allowed: false, source: 'refused', reason: 'suspended' };
  const call = redactRight(input.call as Right);
  if (input.guard || input.deny.some(right => matches(right, call))) return { allowed: false, source: 'refused', reason: 'denied' };
  if (input.roles.some(right => matches(right, call))) return { allowed: true, source: 'role' };
  for (const record of input.records) {
    if (matches(record.right, call) && (!record.once || await input.consume(record.id))) return { allowed: true, source: 'record', ref: record.number };
  }
  const grant = input.grants.find(item => grantMatches(item, call));
  return grant ? { allowed: true, source: 'grant', ref: grant.id } : { allowed: false, source: 'none' };
}

type Store = Pick<Repo, 'agents' | 'policies' | 'registry' | 'rightsSuspensions' | 'roleAssignments' | 'roles' | 'rightGrants'>;
export type RightSubject = { projectId: string | null; taskId: string | null; participant: string | null; agentId: string | null; sessionRef: string | null };

// The caller supplies the subject from trusted run/session state, never from the requested right.
export async function checkForSubject(tx: Store, subject: RightSubject, rawCall: Right | undefined, now: Date, guard = false): Promise<CheckAnswer> {
  // The call is redacted once, before anything reads it: the record filters below read its conditions too.
  const call = rawCall ? redactRight(rawCall) : undefined;
  let configuration: unknown;
  if (subject.agentId) {
    await tx.agents.lock(subject.agentId);
    if (await tx.rightsSuspensions.openForAgent(subject.agentId)) return { allowed: false, source: 'refused', reason: 'suspended' };
    configuration = (await tx.agents.get(subject.agentId))?.configuration;
  }
  if (guard) return { allowed: false, source: 'refused', reason: 'denied' };
  if (!call) return { allowed: false, source: 'none' };
  const policy = await tx.policies.effective(subject.projectId);
  const profile = configuration && typeof configuration === 'object' && !Array.isArray(configuration) ? configuration as Record<string, unknown> : {};
  const fields = call.conditions && typeof call.conditions === 'object' && !Array.isArray(call.conditions) ? call.conditions as Record<string, unknown> : {};
  const tool = typeof fields.tool === 'string' ? fields.tool : call.action === 'tool' ? call.target : /^(?:bash|shell|exec|powershell)$/i.test(call.action) ? call.action : undefined;
  const tools = profile.tools && typeof profile.tools === 'object' && !Array.isArray(profile.tools) ? profile.tools as Record<string, unknown> : {};
  const deniedTools = profile.denied_tools ?? tools.denied;
  const allowedTools = profile.allowed_tools ?? tools.allowed ?? (Array.isArray(profile.tools) ? profile.tools : undefined);
  if (tool && ((policy?.allowedTools && !policy.allowedTools.includes(tool)) ||
    (Array.isArray(deniedTools) && deniedTools.includes(tool)) || (Array.isArray(allowedTools) && !allowedTools.includes(tool)))) {
    return { allowed: false, source: 'refused', reason: 'denied' };
  }
  await tx.registry.lock('read');
  const assignments = subject.taskId && subject.participant ? await tx.roleAssignments.listForTask(subject.taskId) : [];
  const assignment = assignments.find(row => row.participant === subject.participant);
  const role = assignment?.roleId ? await tx.roles.get(assignment.roleId) : undefined;
  const usableRole = role?.status === 'active' ? role : undefined;
  const deny = Array.isArray(usableRole?.deny) ? usableRole.deny : [];
  const roles = Array.isArray(usableRole?.rights) ? usableRole.rights : [];
  const roleAnswer = await checkRights({ call, suspended: false, guard: false, deny, roles: [], records: [], grants: [], consume: async () => false });
  if (roleAnswer.source !== 'none') return roleAnswer;
  // security.md:53,62 and modules.md:167-176: repository, directory and Git guards run on the phase 4 worker.
  // Until a trusted worker result exists, calls needing those guards cannot be allowed here.
  // A tool call of an agent's permission hook is the one call that is complete without a worker guard result: governance.md "Rights"
  // compares the actual call exactly, and the call is the tool name and its whole input (modules.md, the permission hook). A call that
  // does not have that shape cannot be read completely and does not match.
  const serverOperation = routes.some(route => route.secondPress && `${route.method} ${route.path}` === call.action);
  const guarded = !serverOperation || tool || /[/\\]/u.test(call.target) || /^[a-z]:/i.test(call.target) || ['tool', 'path', 'real_path', 'repository', 'program', 'arguments', 'args', 'command'].some(key => Object.hasOwn(fields, key));
  if (call.action === 'tool' ? !isToolCall(call) : guarded) return { allowed: false, source: 'none' };
  if (roles.some(right => matches(right, call))) return { allowed: true, source: 'role' };
  const rows = await tx.registry.records.list({ kind: 'permission', status: 'active' });
  const conditions = call.conditions && typeof call.conditions === 'object' && !Array.isArray(call.conditions) ? call.conditions as Record<string, unknown> : {};
  const records = rows.filter(row => row.kind === 'permission' && row.status === 'active' &&
    (row.scopeType === 'global' || (row.scopeType === 'project' && row.projectId === subject.projectId && subject.projectId !== null)) &&
    (row.repository === null || row.repository === conditions.repository) && (row.machineId === null || row.machineId === conditions.machine_id) &&
    (row.action === null || row.action === call.action) && (row.target === null || row.target === call.target) &&
    (row.reuse === 'standing' || (row.reuse === 'once' && row.consumedAt === null)))
    .map(row => ({ id: row.id, number: String(row.number), right: row.right, once: row.reuse === 'once' }));
  const recordAnswer = await checkRights({ call, suspended: false, guard: false, deny: [], roles: [], records, grants: [], consume: async id => Boolean(await tx.registry.records.consumePermission(id, now)) });
  if (recordAnswer.source !== 'none') return recordAnswer;
  const grantRows = subject.taskId && subject.participant ? await tx.rightGrants.list({ taskId: subject.taskId, participant: subject.participant, state: 'live' }) :
    subject.sessionRef ? await tx.rightGrants.list({ sessionRef: subject.sessionRef, state: 'live' }) : [];
  const grants = grantRows.filter(row => row.endedAt === null && (subject.taskId ? row.taskId === subject.taskId && row.participant === subject.participant : row.taskId === null && row.sessionRef === subject.sessionRef)).map(row => ({ id: row.id, right: row.right, scope: row.scope, scopeKey: row.scopeKey }));
  return checkRights({ call, suspended: false, guard: false, deny: [], roles: [], records: [], grants, consume: async () => false });
}
