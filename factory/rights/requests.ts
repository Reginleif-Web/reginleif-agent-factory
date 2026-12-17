import type { Repo } from '../db/repo/index.ts';
import { randomUUID } from 'node:crypto';
import { canonicalJson, requestHash } from '../api/second-press.ts';
import { standingTaskFor } from './standing-task.ts';
import { findSecret } from '../lib/secret-scan.ts';
import { checkForSubject, type CheckAnswer, type Right, type RightSubject } from './check.ts';
import type { GrantScope } from '../contracts/grant-scopes.ts';
import { checkGrantAnswer, isDangerousOperation, loadGrantCheckInput } from './chief-engineer.ts';
import { redactRight, redactText } from './redact.ts';

// The owner's list: the dangerous operations of security.md and the owner's part of publications and deletions (G15), one list in
// rights/chief-engineer.ts that the request path, the engineer activity and the answer writer all read.
export function isOwnerOnly(right: Right): boolean {
  return isDangerousOperation(right);
}

type Answer = { answer: string | null; reason?: string | null };
export function answerState(answers: readonly Answer[]): 'open' | 'call_owner' | 'granted' | 'refused' {
  const last = answers.at(-1)?.answer;
  return last === 'call_owner' ? 'call_owner' : last === 'grant' ? 'granted' : last === 'refuse' ? 'refused' : 'open';
}

export async function repeatRefusal(tx: Pick<Repo, 'rightRequests' | 'rightAnswers'>, taskId: string | null, requestHash: string): Promise<string | null | undefined> {
  if (!taskId) return undefined;
  for (const request of await tx.rightRequests.list({ taskId, requestHash })) {
    const answers = await tx.rightAnswers.listForRequest(request.id);
    const last = answers.at(-1);
    if (last?.answer === 'refuse') return last.reason;
  }
  return undefined;
}

type RequestStore = Pick<Repo, 'tasks' | 'rightRequests' | 'rightAnswers' | 'agents' | 'policies' | 'registry' | 'rightsSuspensions' | 'roleAssignments' | 'roles' | 'rightGrants'>;
export async function createRightRequest(tx: RequestStore, given: { subject: RightSubject; runId: string | null; right: Right; reason: string; tried: string; now?: Date }, check?: () => Promise<CheckAnswer>) {
  // The call and the free text are redacted before anything is stored, hashed or checked (rights/redact.ts, security.md T12): the row, the
  // grant copied from it, the audit rows the database writes for both and the engineer's prompt are then free of what the agent typed.
  const input = { ...given, right: redactRight(given.right), reason: redactText(given.reason), tried: redactText(given.tried) };
  const result = await (check ?? (() => checkForSubject(tx, input.subject, input.right, input.now ?? new Date())))();
  if (result.allowed || result.source === 'refused') return { status: 200 as const, body: result };
  const hash = requestHash(canonicalJson({ ...input.right, answer: 'grant' }));
  const refusal = await repeatRefusal(tx, input.subject.taskId, hash);
  const handlingTaskId = input.subject.taskId ?? await standingTaskFor(tx.tasks, input.subject.projectId);
  const row = await tx.rightRequests.create({ id: randomUUID(), taskId: input.subject.taskId, sessionRef: input.subject.taskId ? null : input.subject.sessionRef, runId: input.runId, participant: input.subject.participant, action: input.right.action, target: input.right.target, conditions: input.right.conditions, reason: input.reason, tried: input.tried, requestHash: hash, handlingTaskId });
  let state: 'open' | 'call_owner' | 'refused' = 'open';
  if (isOwnerOnly(input.right) || refusal !== undefined) {
    state = isOwnerOnly(input.right) ? 'call_owner' : 'refused';
    await tx.rightAnswers.create({ id: randomUUID(), requestId: row.id, step: 1, stepKind: 'code', answer: state === 'refused' ? 'refuse' : 'call_owner', reason: state === 'refused' ? refusal : 'owner list', answeredBy: { type: 'code' } });
  }
  return { status: 202 as const, body: { id: row.id, state } };
}

export async function answerOwnerRequest(tx: Pick<Repo, 'rightRequests' | 'rightAnswers' | 'confirmations' | 'rightGrants'>, input: { requestId: string; ownerId: string; answer: 'refuse'; reason?: string } | { requestId: string; ownerId: string; answer: 'grant'; ownerActRef: string; channel: string; deviceSessionId: string | null; now: Date; reason?: string }) {
  const request = await tx.rightRequests.get(input.requestId);
  if (!request) return { error: 'not_found' as const };
  const answers = await tx.rightAnswers.listForRequest(request.id);
  const state = answerState(answers);
  if (state === 'granted' || state === 'refused') return { error: 'request_closed' as const };
  if (state !== 'call_owner') return { error: 'request_not_owner' as const };
  if (input.answer === 'grant') {
    const act = await tx.confirmations.get(input.ownerActRef);
    if (!act || act.actorId !== input.ownerId || act.channel !== input.channel || act.deviceSessionId !== input.deviceSessionId || act.targetType !== 'right_request' || act.targetId !== request.id || act.requestHash !== request.requestHash || act.operation !== 'right_request' || act.usedAt || !act.expiresAt || act.expiresAt <= input.now) return { error: 'confirmation_invalid' as const };
  }
  const answer = await tx.rightAnswers.create({ id: randomUUID(), requestId: request.id, step: answers.length + 1, stepKind: 'owner', answer: input.answer, ownerActRef: input.answer === 'grant' ? input.ownerActRef : null, reason: input.reason ?? null, answeredBy: { type: 'owner', id: input.ownerId } });
  if (input.answer === 'grant') {
    const grant = (await tx.rightGrants.list({ ...(request.taskId ? { taskId: request.taskId } : { sessionRef: request.sessionRef! }) })).find(row => row.answerId === answer.id);
    if (!grant) throw new Error('grant was not created');
    return { answer, grant };
  }
  return { answer };
}

// The one writer of an answer of the chief engineer (security.md T31, T33: "a grant is written only by the code that checked an
// answer of the chief engineer"). Whatever the engineer said, the code decides what is written:
//  - a dangerous operation (the owner's list) is a `code` `call_owner`, also when the engineer said refuse or grant;
//  - a grant that fails the code check is a `code` `refuse` (or `call_owner` for the owner's list), never a grant;
//  - the engineer's free text is scanned for secrets and withheld when it holds one.
const withheld = 'reason withheld: a secret was detected';
const cleanReason = (text: string): string => findSecret(text) === null ? text : withheld;
type EngineerStore = Pick<Repo, 'rightRequests' | 'rightAnswers' | 'taskReads' | 'agents' | 'rightsSuspensions' | 'registry' | 'tasks'>;
export async function recordEngineerAnswer(tx: EngineerStore, input: { requestId: string; engineerRunId: string; answer: 'refuse' | 'call_owner' | 'grant'; reason: string; clauseId?: string; right?: Right; scope?: GrantScope }) {
  const request = await tx.rightRequests.get(input.requestId);
  const run = await tx.taskReads.getRun(input.engineerRunId);
  if (!request || !run || run.id === request.runId || run.role !== 'chief_engineer' || run.taskId !== request.handlingTaskId || !run.agentId) throw new Error('invalid chief engineer');
  await tx.agents.lock(run.agentId);
  if (await tx.rightsSuspensions.openForAgent(run.agentId)) throw new Error('invalid chief engineer');
  if ((await tx.rightAnswers.listForRequest(request.id)).length) throw new Error('request already answered');
  const code = (answer: 'refuse' | 'call_owner', reason: string) => tx.rightAnswers.create({ id: randomUUID(), requestId: request.id, step: 1, stepKind: 'code', answer, reason, answeredBy: { type: 'code' } });
  if (isDangerousOperation({ action: request.action ?? '', target: request.target ?? '' })) return code('call_owner', 'owner list');
  const reason = cleanReason(input.reason);
  if (input.answer === 'grant') {
    if (!input.clauseId) return code('refuse', 'grant check failed: no active clause');
    const check = checkGrantAnswer(await loadGrantCheckInput(tx, request, { answer: 'grant', clauseId: input.clauseId.trim().toLowerCase(), reason, ...(input.right ? { right: input.right } : {}), ...(input.scope ? { scope: input.scope } : {}) }, run.id));
    if (!check.ok) return code(check.outcome, check.reason);
    // The width the code confirmed, not the one the model said: the database copies it to the grant (migration 0019). When the engineer asked for
    // more than the call allows, the reason the owner reads says so.
    const stored = input.scope && input.scope !== check.scope && check.narrowedBecause ? `${reason} [width ${input.scope} stored as exact: ${check.narrowedBecause}]` : reason;
    return tx.rightAnswers.create({ id: randomUUID(), requestId: request.id, step: 1, stepKind: 'chief_engineer', answer: 'grant', clauseId: input.clauseId.trim().toLowerCase(), reason: stored, scope: check.scope, scopeKey: check.scopeKey, answeredBy: { type: 'run', id: run.id }, answerRunId: run.id });
  }
  return tx.rightAnswers.create({ id: randomUUID(), requestId: request.id, step: 1, stepKind: 'chief_engineer', answer: input.answer, reason, answeredBy: { type: 'run', id: run.id }, answerRunId: run.id });
}
