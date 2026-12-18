import type { Repo } from '../db/repo/index.ts';
import { randomUUID } from 'node:crypto';
import { canonicalJson, requestHash } from '../api/second-press.ts';
import { standingTaskFor } from './standing-task.ts';
import { findSecret } from '../lib/secret-scan.ts';
import { checkForSubject, type CheckAnswer, type Right, type RightSubject } from './check.ts';
import type { GrantScope } from '../contracts/grant-scopes.ts';
import { checkGrantAnswer, loadGrantCheckInput } from './chief-engineer.ts';
import { onOwnerList, readCall } from './call-reading.ts';
import type { CallKey } from './call-key.ts';
import type { GitRunner } from './git-reads.ts';
import { redactRight, redactText } from './redact.ts';

type Answer = { answer: string | null; reason?: string | null };
export function answerState(answers: readonly Answer[]): 'open' | 'call_owner' | 'granted' | 'refused' {
  const last = answers.at(-1)?.answer;
  return last === 'call_owner' ? 'call_owner' : last === 'grant' ? 'granted' : last === 'refuse' ? 'refused' : 'open';
}

// A refusal repeats only when it is a judgement of the call itself: the chief engineer's or the owner's step. A `code` refusal is the state of the moment
// (the requester suspended, the task ended, a guard of the database refused the write, the regulation was empty) or the code's check of an engineer's
// answer; it says nothing about the call and must not be copied once the moment has passed (a suspension lifted). `step_kind` already tells the two apart.
const judgesTheCall = new Set(['chief_engineer', 'owner']);

export async function repeatRefusal(tx: Pick<Repo, 'rightRequests' | 'rightAnswers'>, taskId: string | null, requestHash: string): Promise<string | null | undefined> {
  if (!taskId) return undefined;
  for (const request of await tx.rightRequests.list({ taskId, requestHash })) {
    const answers = await tx.rightAnswers.listForRequest(request.id);
    const last = answers.at(-1);
    if (last?.answer === 'refuse' && judgesTheCall.has(last.stepKind ?? '')) return last.reason;
  }
  return undefined;
}

type RequestStore = Pick<Repo, 'tasks' | 'rightRequests' | 'rightAnswers' | 'agents' | 'policies' | 'registry' | 'rightsSuspensions' | 'roleAssignments' | 'roles' | 'rightGrants'>;
export async function createRightRequest(tx: RequestStore, given: { subject: RightSubject; runId: string | null; right: Right; reason: string; tried: string; now?: Date; key: CallKey; git?: GitRunner }, check?: () => Promise<CheckAnswer>) {
  // `given.right` is the raw call, as the agent will run it, held in memory only (governance.md "A secret in a call", security.md T12). Every
  // decision reads it: the check below, the keyed digest an exact grant is matched by, and the reading of the owner's list and of the widths
  // that the later answer uses. What is stored, hashed and shown is the masked call and the masked free text, so the row, the grant copied
  // from it, the audit rows the database writes for both and the engineer's prompt are free of what the agent typed.
  const raw = given.right;
  const callDigest = given.key.digest(raw);
  const callReading = await readCall(raw, { worktree: given.subject.worktree, ...(given.git ? { git: given.git } : {}) });
  const right = redactRight(raw);
  const reason = redactText(given.reason), tried = redactText(given.tried);
  const result = await (check ?? (() => checkForSubject(tx, given.subject, raw, given.now ?? new Date(), { key: given.key, ...(given.git ? { git: given.git } : {}) })))();
  if (result.allowed || result.source === 'refused') return { status: 200 as const, body: result };
  // The hash names the call that will run (by its digest), so a refusal is repeated for that call and an owner's confirmation is bound to it;
  // the same masked text with another secret is another call.
  const hash = requestHash(canonicalJson({ ...right, answer: 'grant', call_digest: callDigest }));
  const handlingTaskId = given.subject.taskId ?? await standingTaskFor(tx.tasks, given.subject.projectId);
  const row = await tx.rightRequests.create({ id: randomUUID(), taskId: given.subject.taskId, sessionRef: given.subject.taskId ? null : given.subject.sessionRef, runId: given.runId, participant: given.subject.participant, action: right.action, target: right.target, conditions: right.conditions, reason, tried, requestHash: hash, handlingTaskId, callDigest, callReading });
  // The request path writes no answer. It runs as af_api, and the database lets af_api write the owner's step only (database.md "Rights tables",
  // the trigger of right_answers, migration 0007): the `code` step, which closes a repeat of a refusal and hands the owner's list to the owner, is
  // af_control's, written by the Control Worker's rights request loop (control/activities/chief-engineer.ts, before any model call).
  return { status: 202 as const, body: { id: row.id, state: 'open' as const } };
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
  if (onOwnerList(request)) return code('call_owner', 'owner list');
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
