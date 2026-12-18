import { canonicalJson } from '../api/second-press.ts';
import { routes } from '../contracts/routes.ts';
import type { Repo } from '../db/repo/index.ts';
import type { CallKey } from './call-key.ts';
import type { GitRunner } from './git-reads.ts';
import { grantCovers, toolCallOf, type PathBound } from './grant-scope.ts';

export type Right = { action: string; target: string; conditions: unknown };
type RecordRight = { id: string; number: string; right: unknown; once: boolean };
type GrantRight = { id: string; right: unknown; scope?: string | null; scopeKey?: string | null; callDigest?: string | null };
export type CheckInput = {
  // The raw call, as it will run (governance.md "A secret in a call"): every rule below reads it, never its masked form.
  call: unknown;
  // The key of the digest an exact grant is matched by (rights/call-key.ts); the digest is made here, of this call, so it can never be the
  // digest of another call. Without the key no exact grant matches.
  key?: CallKey;
  // The worktree of the run that calls (rights/grant-scope.ts PathBound): a wide grant covers a path only inside it. `{}` when none is known.
  bound?: PathBound;
  suspended: boolean; guard: boolean; deny: readonly unknown[]; roles: readonly unknown[];
  records: readonly RecordRight[]; grants: readonly GrantRight[]; consume: (id: string) => Promise<boolean>;
};
export type CheckAnswer = { allowed: boolean; source: 'role' | 'record' | 'grant' | 'refused' | 'none'; ref?: string; reason?: string };

function readable(value: unknown): value is Right {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    typeof Reflect.get(value, 'action') === 'string' && typeof Reflect.get(value, 'target') === 'string' &&
    Object.hasOwn(value, 'conditions');
}
// A refusal, a role right and a record are stored as written, never masked, and are compared with the raw call: the whole structure, exactly.
function matches(value: unknown, call: unknown): boolean {
  return readable(value) && readable(call) && canonicalJson(value) === canonicalJson(call);
}
// modules.md, the permission hook: `action` `tool`, `target` the tool name, `conditions` exactly `{ tool_input }`, the tool's whole input.
export function isToolCall(call: Right): boolean {
  return toolCallOf(call) !== undefined;
}
// A grant covers a call by its width (rights/grant-scope.ts). `exact` is the call it was given for: the grant holds only the masked form of that
// call, so it is matched by the keyed digest of the raw call that the request carried and the grant copied, never by the masked text (two
// calls that mask alike are not one call). A grant without a digest, stored before the digest existed, matches nothing: the call asks again.
// `command` and `tool` are decided by the grant's key, the tool, and the allowlist applied to the raw call itself with the calling run's
// worktree as the path bound, so a call that is not known safe, or a path outside that worktree, needs an exact grant.
async function grantMatches(grant: GrantRight, call: unknown, digest: string | null | undefined, bound: PathBound): Promise<boolean> {
  if (!grant.scope || grant.scope === 'exact') return typeof grant.callDigest === 'string' && grant.callDigest !== '' && grant.callDigest === digest;
  return readable(grant.right) && readable(call) && await grantCovers({ right: grant.right, scope: grant.scope, scopeKey: grant.scopeKey }, call, bound);
}
export async function checkRights(input: CheckInput): Promise<CheckAnswer> {
  if (input.suspended) return { allowed: false, source: 'refused', reason: 'suspended' };
  const call = input.call;
  if (input.guard || input.deny.some(right => matches(right, call))) return { allowed: false, source: 'refused', reason: 'denied' };
  if (input.roles.some(right => matches(right, call))) return { allowed: true, source: 'role' };
  for (const record of input.records) {
    if (matches(record.right, call) && (!record.once || await input.consume(record.id))) return { allowed: true, source: 'record', ref: record.number };
  }
  const digest = input.key && readable(call) ? input.key.digest(call) : null;
  // One grant after the other, in the order given: the first that covers decides, as before; a call judged for one grant is not judged again for the next.
  for (const grant of input.grants) {
    if (await grantMatches(grant, call, digest, input.bound ?? {})) return { allowed: true, source: 'grant', ref: grant.id };
  }
  return { allowed: false, source: 'none' };
}

type Store = Pick<Repo, 'agents' | 'policies' | 'registry' | 'rightsSuspensions' | 'roleAssignments' | 'roles' | 'rightGrants'>;
// `worktree` is the worktree of the calling run (`task_runs.workspace_id` -> `workspaces.worktree_path`), null for a session or a run that has
// none yet: it is the path bound of a wide grant (rights/grant-scope.ts), at the check and in the reading of a request.
export type RightSubject = { projectId: string | null; taskId: string | null; participant: string | null; agentId: string | null; sessionRef: string | null; worktree: string | null };
// `key` makes the digest of the call for the exact grants; the API always passes it (api/handlers/rights.ts). Without it no exact grant matches.
// `git` is how git is asked for a wide grant's call (rights/git-reads.ts); the API passes none, tests pass a fake.
export type CheckOptions = { key?: CallKey; guard?: boolean; git?: GitRunner };

// The caller supplies the subject from trusted run/session state, never from the requested right. `call` is the raw call as received: every
// rule here reads it (the tool lists, the record filters, the guards, the matches, the width and danger rule); it is never stored.
export async function checkForSubject(tx: Store, subject: RightSubject, call: Right | undefined, now: Date, options: CheckOptions = {}): Promise<CheckAnswer> {
  const guard = options.guard ?? false;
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
  const grants = grantRows.filter(row => row.endedAt === null && (subject.taskId ? row.taskId === subject.taskId && row.participant === subject.participant : row.taskId === null && row.sessionRef === subject.sessionRef)).map(row => ({ id: row.id, right: row.right, scope: row.scope, scopeKey: row.scopeKey, callDigest: row.callDigest }));
  return checkRights({ call, ...(options.key ? { key: options.key } : {}), bound: { worktree: subject.worktree, ...(options.git ? { git: options.git } : {}) }, suspended: false, guard: false, deny: [], roles: [], records: [], grants, consume: async () => false });
}
