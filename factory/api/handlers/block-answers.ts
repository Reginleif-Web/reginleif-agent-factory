import { createHash, randomUUID } from 'node:crypto';
import { joinTransaction } from '../../db/repo/index.ts';
import { principalOf } from '../../db/repo/audit.ts';
import { overrideBlockAnswer } from '../../rights/block-answers.ts';
import type { HandlerContext } from '../server.ts';
import type { HandlerDeps, HandlerRegistrar, Row } from './shared.ts';
import { apiRow, response } from './shared.ts';

const failure = (status: 403 | 404) => response(status, { code: status === 403 ? 'forbidden' : 'not_found' });

// The contract reads answered_by as one uuid; the column keeps {type, id?}. A code answer has no actor, so it reads null.
function wire(row: Row, all: readonly Row[]) {
  const by = row.answeredBy as { id?: string } | null | undefined;
  return { ...apiRow(row), answered_by: by?.id ?? null, superseded_by_id: all.find(other => other.supersedesId === row.id)?.id ?? null };
}

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * The ledger of the answers to blocks and agent questions (database.md "Block answers"): the chief engineer's decisions, which the
 * owner sees, and the owner's overrides, which supersede them (governance.md "Blocks and questions"). Reading is open to the
 * readers; an override is the owner's alone.
 */
export function registerBlockAnswerHandlers(api: HandlerRegistrar, { repo, now = () => new Date() }: HandlerDeps): void {
  api.register('GET', '/tasks/{id}/block-answers', async (context: HandlerContext) => {
    if (!await repo.tasks.get(context.params.id)) return failure(404);
    const rows = await repo.blockAnswers.listForTask(context.params.id);
    return response(200, { items: rows.map(row => wire(row, rows)), next_cursor: null });
  });

  api.register('POST', '/tasks/{id}/block-answers/{answer_id}/override', async (context: HandlerContext) => {
    const ownerId = context.identity?.ownerId;
    if (!ownerId) return failure(403);
    const input = context.body as { choice?: string; answer?: string; reason: string };
    return repo.transaction(async tx => {
      const result = await overrideBlockAnswer(joinTransaction(tx), {
        taskId: context.params.id, answerId: context.params.answer_id!, ownerId, reason: input.reason,
        ...(input.choice === undefined ? {} : { choice: input.choice }), ...(input.answer === undefined ? {} : { answer: input.answer }),
      }, now());
      if (!result.ok) {
        if (result.error === 'not_found') return failure(404);
        return response(result.error === 'invalid_override' ? 422 : 409, { code: result.error });
      }
      if (!result.replayed) {
        await tx.audit.append({ id: randomUUID(), actorId: ownerId, principal: principalOf(context.identity), requestId: context.requestId, action: 'block_answer.override', targetType: 'block_answer', targetId: context.params.answer_id!, outcome: 'ok', requestHash: sha([context.request.method, context.request.url, input]) });
      }
      const rows = await tx.blockAnswers.listForTask(context.params.id);
      return response(201, wire(result.answer, rows), result.replayed ? { 'Idempotent-Replay': 'true' } : undefined);
    });
  });
}
