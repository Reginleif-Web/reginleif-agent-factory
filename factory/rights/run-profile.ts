import { canonicalJson } from '../api/second-press.ts';
import type { Repo } from '../db/repo/index.ts';
import { maskSecretsIn } from '../lib/secret-scan.ts';
import { roleForParticipant, profileRights } from './roles.ts';
import type { Right } from './check.ts';

// The rights a run starts with (agent-adapters.md "Rights at start", governance.md "Rights" and the snapshot rule): the server
// computes them from the participant's role, the active permission records that reach the run and the live grants, and the
// adapter only turns them into what its provider can enforce. Nothing here reads a right from a prompt or from the agent.
//
// What leaves the profile, for every provider:
//  - a suspended agent holds none (agent-adapters.md: "a suspended agent with none");
//  - a single-use right (a `once` record, or a right whose conditions say `once`) never enters a profile: a profile is a standing
//    allowance, and a `once` right is checked and consumed at the moment of the call (governance.md, the snapshot rule);
//  - a right the role's `deny` list names (the role's refusal stands above every record and grant, rights/check.ts);
//  - a right that is not `{action, target, conditions}` with `conditions` an object or absent: no adapter can express it, and the
//    wire shape of the brief carries no other form.
// A record reaches a run by its scope as `POST /rights/check` reads it (rights/check.ts): global, or of the run's project, with
// the repository and the machine it names equal to the run's.

type Store = Pick<Repo, 'registry' | 'roles' | 'roleAssignments' | 'rightGrants' | 'rightsSuspensions'>;

export type RunRightsSubject = {
  agentId: string | null; taskId: string; participant: string | null; projectId: string | null;
  /** The repository address of the run's project, the one a record's `repository` is compared with. */
  repository: string | null;
  /** The `machine_id` text of the machine that runs it, the one a record's `machine_id` is compared with. */
  machineId: string | null;
};

export type BriefRight = { action: string; target: string; conditions: Record<string, unknown> | null };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function briefRight(value: unknown): BriefRight | undefined {
  if (!isObject(value) || typeof value.action !== 'string' || value.action === '' || typeof value.target !== 'string' || value.target === '') return undefined;
  if (!Object.hasOwn(value, 'conditions')) return undefined;
  const conditions = value.conditions;
  if (conditions !== null && !isObject(conditions)) return undefined;
  return { action: value.action, target: value.target, conditions };
}

const asRight = (right: BriefRight): Right => ({ action: right.action, target: right.target, conditions: right.conditions });

// A grant enters a profile as its stored right, the request's own call (`{ tool_input }`), whatever its width (governance.md "The width of a
// grant"; one decision point, "Rights"). No width is a tool rule: a tool width of a file tool covers a path only inside the run's worktree and
// never a secret or a dangerous path (rights/grant-scope.ts), which is narrower than the tool inside the run's directories. So every grant is
// dropped by an adapter that cannot express its call (adapters/claude/profile.ts), and the server's check, which applies the width and the path
// bound, covers its calls one by one through the run's permission hook.

/** A right of a run's profile with where it came from: `role`, or the id of the permission record or the grant (database.md, `task_runs.profile_rights`). */
export type ProfileRight = BriefRight & { source: string };

/** The right as the brief and the adapters carry it: the source is the server's own bookkeeping and never leaves it. */
export const withoutSource = ({ action, target, conditions }: ProfileRight): BriefRight => ({ action, target, conditions });

/** The run's profile as `task_runs.profile_rights` stores it: what the profile is, and the one place each right comes from (the first that gives it). */
export async function runProfile(tx: Store, subject: RunRightsSubject): Promise<ProfileRight[]> {
  if (subject.agentId && await tx.rightsSuspensions.openForAgent(subject.agentId)) return [];
  const role = subject.participant ? await roleForParticipant(tx, subject.taskId, subject.participant) : undefined;
  const deny = (Array.isArray(role?.deny) ? role.deny : []).map(canonicalJson);
  const roleRights = (Array.isArray(role?.rights) ? role.rights : []).flatMap(item => { const right = briefRight(item); return right ? [asRight(right)] : []; });

  const records = await tx.registry.records.list({ kind: 'permission', status: 'active' });
  const recordRights = records.filter(row => row.kind === 'permission' && row.status === 'active' &&
    (row.scopeType === 'global' || (row.scopeType === 'project' && subject.projectId !== null && row.projectId === subject.projectId)) &&
    (row.repository === null || row.repository === subject.repository) && (row.machineId === null || row.machineId === subject.machineId) &&
    row.reuse === 'standing')
    .flatMap(row => { const right = briefRight(row.right); return right ? [{ id: row.id, right: asRight(right) }] : []; });

  const grantRows = subject.participant ? await tx.rightGrants.list({ taskId: subject.taskId, participant: subject.participant, state: 'live' }) : [];
  const grants = grantRows.filter(row => row.endedAt === null && row.taskId === subject.taskId && row.participant === subject.participant)
    // A grant is stored redacted; one an earlier version stored with a secret in it is masked before it reaches `task_runs.profile_rights` and the profile file.
    .flatMap(row => { const right = briefRight(maskSecretsIn(row.right)); return right ? [{ id: row.id, right: asRight(right) }] : []; });

  // `profileRights` is the one rule that drops a single-use right of a role or a grant; the adapter judges what its sandbox can
  // express, so every right is expressible here.
  const profile = profileRights(roleRights, [...recordRights, ...grants], () => true);
  const seen = new Set<string>();
  const out: ProfileRight[] = [];
  for (const right of profile) {
    const shaped = briefRight({ action: right.action, target: right.target, conditions: right.conditions });
    if (!shaped) continue;
    const key = canonicalJson(shaped);
    if (deny.includes(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...shaped, source: right.source });
  }
  return out;
}

export async function runRights(tx: Store, subject: RunRightsSubject): Promise<BriefRight[]> {
  return (await runProfile(tx, subject)).map(withoutSource);
}

/**
 * The rights a run's brief hands to the machine: the profile stored on the run when it was assigned (what `task_runs.profile_rights`
 * holds is exactly what the agent gets, so a right that ends is found in the profile the run really holds), minus every right once the
 * agent is suspended. A run recorded without a profile (a row older than the profile) gets the rights as they are now.
 */
export async function briefRights(tx: Store, stored: unknown, subject: RunRightsSubject): Promise<BriefRight[]> {
  if (!Array.isArray(stored)) return runRights(tx, subject);
  if (subject.agentId && await tx.rightsSuspensions.openForAgent(subject.agentId)) return [];
  return stored.flatMap(item => { const right = briefRight(item); return right ? [right] : []; });
}
