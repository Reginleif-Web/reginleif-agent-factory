import { z } from 'zod';
import { planBranch, taskBranch } from '../contracts/branches.ts';
import { briefCheckSchema, runBriefSchema, type RunBrief } from '../contracts/schemas/run-brief.ts';
import type { Repo } from '../db/repo/index.ts';
import { refuseSecrets } from '../lib/secret-scan.ts';
import { runRights } from '../rights/run-profile.ts';

// The brief of one execution (api.md, `GET /runs/{execution_id}/brief`): everything the machine needs to carry a run out, taken
// from the server's records and nothing from the worker. The worker decides none of it (worker/client.ts RunBriefSchema).
//
//   run, agent, machine         task_runs row: `worker_id` is the machine the workflow gave the run to (RecordRun writes it where the run
//                               is assigned); the brief is the one machine's, no other worker reads it
//   role                        the row's role (implementer, planner); a `reviewer` row is a review run or a settling run, which only
//                               the workflow's event of that run tells apart (`side_run_started`, db/repo/task-reads.ts assignmentOf).
//                               The same event is the consistency check of the row: it must name the same machine and a role the
//                               row can have, or the brief is refused
//   prompt                      the task's title, description and the requirements, acceptance criteria and constraints of its current revision
//   provider, model             `agents.provider`, and `model` of `agents.configuration` (a name, never a credential; an agent
//                               with none has no model to run on, so the brief is incomplete: no default model is invented)
//   rights, extraNetworkHosts   rights/run-profile.ts: role, active permission records, live grants (permission-by-record)
//   maxSeconds                  `max_run_seconds` of the project's effective execution policy (none set: incomplete)
//   checks                      `settings.checks` of the project (the owner's own record of the commands to run)
//   branch                      contracts/branches.ts
// A secret in any free text of the brief refuses the whole brief (lib/secret-scan.ts, history.md rule (b)); nothing is cut or masked.

type Store = Pick<Repo, 'taskReads' | 'tasks' | 'projects' | 'agents' | 'workers' | 'policies' | 'registry' | 'roles' | 'roleAssignments' | 'rightGrants' | 'rightsSuspensions'>;
type Run = NonNullable<Awaited<ReturnType<Repo['taskReads']['runByExecution']>>>;
type MachineRole = NonNullable<Awaited<ReturnType<Repo['taskReads']['assignmentOf']>>>['role'];

const uuid = z.uuid();

// The machine roles a row's own role can have: a `reviewer` row is either of the two review roles.
const ROLES_OF_ROW: Readonly<Record<string, readonly MachineRole[]>> = { implementer: ['implement'], planner: ['plan'], reviewer: ['review', 'settle'] };

/**
 * The run of an execution id and its role when the execution is held by `workerId`, else undefined. The holder is the run row's
 * `worker_id`. An unknown execution, an execution of another machine and an execution no machine was ever given are the same
 * answer: not yours. The workflow's event of the run, when there is one, must agree with the row (the machine and a role the row
 * can have); a `reviewer` row has no role of its own for review or settling, so it needs the event.
 */
export async function runOfMachine(tx: Pick<Repo, 'taskReads'>, executionId: string, workerId: string): Promise<{ run: Run; role: MachineRole } | undefined> {
  if (!uuid.safeParse(executionId).success) return undefined;
  const run = await tx.taskReads.runByExecution(executionId);
  if (!run || run.workerId === null || run.workerId !== workerId) return undefined;
  const allowed = ROLES_OF_ROW[run.role ?? ''];
  if (!allowed) return undefined;
  const assignment = await tx.taskReads.assignmentOf(run.taskId, executionId);
  if (assignment && (assignment.machineId !== workerId || !allowed.includes(assignment.role))) return undefined;
  const role = assignment?.role ?? (allowed.length === 1 ? allowed[0] : undefined);
  return role ? { run, role } : undefined;
}

export type BriefOutcome = { kind: 'ok'; brief: RunBrief } | { kind: 'forbidden' } | { kind: 'incomplete'; reason: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const present = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** The task text, as data for the agent: the fixed order of the task's own fields, each under its heading, empty ones left out. */
export function taskPrompt(task: { title: string | null; description: string | null }, revision: { requirements: string | null; acceptanceCriteria: unknown; constraints: unknown }): string {
  const lines: string[] = [];
  if (present(task.title)) lines.push(`Task: ${task.title.trim()}`);
  if (present(task.description)) lines.push(task.description.trim());
  if (present(revision.requirements)) lines.push(`Requirements:\n${revision.requirements.trim()}`);
  if (Array.isArray(revision.acceptanceCriteria) && revision.acceptanceCriteria.length > 0) {
    lines.push(`Acceptance criteria:\n${revision.acceptanceCriteria.map(item => `- ${typeof item === 'string' ? item : JSON.stringify(item)}`).join('\n')}`);
  }
  if (isObject(revision.constraints) ? Object.keys(revision.constraints).length > 0 : revision.constraints !== null && revision.constraints !== undefined) {
    lines.push(`Constraints:\n${JSON.stringify(revision.constraints, null, 2)}`);
  }
  return lines.join('\n\n');
}

// `settings.checks` of a project is the owner's own record and keeps its camelCase keys; the brief carries them as snake_case.
const settingsCheckSchema = z.strictObject({
  checkId: briefCheckSchema.shape.check_id, command: z.string().min(1), args: z.array(z.string()).default([]), timeoutSeconds: z.number().positive().optional(),
});

const checksOf = (settings: unknown): z.output<typeof briefCheckSchema>[] | { error: string } => {
  const raw = isObject(settings) ? settings.checks : undefined;
  if (raw === undefined || raw === null) return [];
  const parsed = z.array(settingsCheckSchema).safeParse(raw);
  if (!parsed.success) return { error: 'the checks of the project settings are not a list of {checkId, command, args, timeoutSeconds}' };
  return parsed.data.map(({ checkId, command, args, timeoutSeconds }) => ({ check_id: checkId, command, args, ...(timeoutSeconds === undefined ? {} : { timeout_seconds: timeoutSeconds }) }));
};

export async function buildRunBrief(tx: Store, input: { executionId: string; workerId: string }): Promise<BriefOutcome> {
  const owned = await runOfMachine(tx, input.executionId, input.workerId);
  if (!owned) return { kind: 'forbidden' };
  const { run, role } = owned;
  const incomplete = (reason: string): BriefOutcome => ({ kind: 'incomplete', reason });

  const task = await tx.tasks.get(run.taskId);
  if (!task || task.currentRevision === null) return incomplete('the task of the run has no current revision');
  const revision = await tx.tasks.getRevision(task.id, task.currentRevision);
  if (!revision) return incomplete('the current revision of the task is missing');
  const agent = run.agentId ? await tx.agents.get(run.agentId) : undefined;
  if (!agent) return incomplete('the run has no agent');
  if (agent.provider !== 'claude' && agent.provider !== 'codex') return incomplete('the agent is not a Claude or Codex agent');
  const configuration = isObject(agent.configuration) ? agent.configuration : {};
  const model = typeof configuration.model === 'string' ? configuration.model.trim() : '';
  if (model === '') return incomplete('the agent has no model in its configuration');
  const project = task.projectId === null ? undefined : await tx.projects.get(task.projectId);
  const policy = await tx.policies.effective(task.projectId);
  const maxSeconds = policy?.maxRunSeconds ?? null;
  if (maxSeconds === null || maxSeconds <= 0) return incomplete('the execution policy sets no run time limit');
  const checks = checksOf(project?.settings);
  if ('error' in checks) return incomplete(checks.error);
  const prompt = taskPrompt(task, revision);
  if (prompt === '') return incomplete('the task has no text');

  const machine = await tx.workers.get(input.workerId);
  const rights = await runRights(tx, {
    agentId: run.agentId, taskId: task.id, participant: run.participant, projectId: task.projectId,
    repository: project?.repositoryUrl ?? null, machineId: machine?.machineId ?? null,
  });
  const extraNetworkHosts = [...new Set(rights.filter(right => right.action.toLowerCase() === 'network').map(right => right.target.trim().toLowerCase()))];

  const candidate = {
    run_id: run.id, task_id: task.id, role, agent_id: agent.id, provider: agent.provider,
    branch: role === 'plan' ? planBranch(task.id) : taskBranch(task.id),
    prompt, model, rights, max_seconds: maxSeconds, extra_network_hosts: extraNetworkHosts, checks,
  };
  // The one scan of the factory over every free text the brief carries; a hit refuses the whole brief and names no text.
  refuseSecrets(candidate, ['prompt', 'model', 'rights', 'extra_network_hosts', 'checks']);
  const parsed = runBriefSchema.safeParse(candidate);
  if (!parsed.success) return incomplete(`the records do not make a valid brief: ${parsed.error.issues.slice(0, 3).map(issue => issue.path.join('.')).join(', ')}`);
  return { kind: 'ok', brief: parsed.data };
}
