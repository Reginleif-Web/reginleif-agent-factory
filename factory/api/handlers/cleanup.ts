import { createHash, randomUUID } from 'node:crypto';
import type { HandlerDeps, HandlerRegistrar } from './shared.ts';
import { query, response } from './shared.ts';
import { principalOf } from '../../db/repo/audit.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function registerCleanupHandlers(api: HandlerRegistrar, { repo }: HandlerDeps): void {
  api.register('POST', '/tasks/{id}/cleanup', async context => {
    const params = query(context);
    const dryRun = params.get('dry_run') !== 'false';
    // A worktree with unpublished changes is never removed (owner decision, 1 Dec): there is no force, so the word is refused, not ignored.
    if (params.has('force')) return response(422, { code: 'validation_failed' });
    const task = await repo.tasks.get(context.params.id);
    if (!task || task.originType === 'standing') return response(404, { code: 'not_found' });
    const final = ['ACCEPTED', 'REJECTED', 'CANCELLED', 'FAILED'].includes(task.status ?? '');
    if (!final) return response(409, { code: 'task_active' });
    const items = await repo.tasks.cleanupItems(task.id);
    if (dryRun) return response(200, { dry_run: true, items, total_size: items.reduce((sum, item) => sum + (item.size ?? 0), 0) });

    const target = `POST /tasks/${task.id}/cleanup?dry_run=false`;
    const requestHash = hash(target);
    const keyHeader = context.request.headers['idempotency-key'];
    const key = typeof keyHeader === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(keyHeader) ? keyHeader : undefined;
    const actorId = context.identity?.ownerId ?? context.identity?.id;
    if (!key) return response(422, { code: 'validation_failed' });
    if (!actorId) return response(403, { code: 'forbidden' });
    const outboxId = randomUUID();
    const result = await repo.transaction(async tx => {
      const claim = await tx.idempotencyKeys.claim({ actorId, key, requestHash, state: 'in_progress' });
      if (claim.replayed) {
        if (claim.row.requestHash !== requestHash) return { error: 'idempotency_conflict' as const };
        if (claim.row.state !== 'done') return { error: 'idempotency_in_progress' as const };
        return { replay: claim.row.responseBody as { id: string; delivery_state: string } };
      }
      await tx.taskEvents.persist({ id: randomUUID(), taskId: task.id, runId: null, eventType: 'cleanup_requested', actorType: 'owner', actorId: context.identity?.ownerId ?? null, payload: {}, correlationId: context.requestId, dedupeKey: context.requestId });
      await tx.outbox.create({ id: outboxId, kind: 'cleanup', taskId: task.id, decisionId: null, payload: { task_id: task.id }, state: 'pending', attempts: 0 });
      await tx.audit.append({ id: randomUUID(), actorId: context.identity?.ownerId ?? null, principal: principalOf(context.identity), requestId: context.requestId, action: 'task.cleanup', targetType: 'task', targetId: task.id, outcome: 'ok', requestHash, details: { route: '/tasks/{id}/cleanup' } });
      const body = { id: outboxId, delivery_state: 'recorded' };
      await tx.idempotencyKeys.complete(actorId, key, 202, body);
      return { body };
    });
    if ('error' in result) return response(409, { code: result.error });
    const body = 'replay' in result ? result.replay : result.body;
    return response(202, body, { location: `/tasks/${task.id}/cleanup`, ...('replay' in result ? { 'Idempotent-Replay': 'true' } : {}) });
  });
}
