import { createHash, randomUUID } from 'node:crypto';
import { principalOf } from '../db/repo/audit.ts';
import type { Repo } from '../db/repo/index.ts';
import type { DenialSink } from './server.ts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// api.md "Audit": every denied request writes one `audit_log` row. The server calls this for every 401 and 403, whichever check made it
// (credential, role, worker scope, scope grant, or a handler's own refusal), so a route cannot refuse without the row. A handler that
// already wrote its own `denied` row for the request (run.brief, artifact.*, device.enroll, worker.join) is not written twice.
// The row names the principal (token or device session id; none for an unknown credential), the route, the target when the path or the
// body names one, the status, the code, the reason and the kind of credential presented. No token text, no body: only a hash of the request.
export function denialAuditSink(repo: Pick<Repo, 'audit'>): DenialSink {
  return async ({ context, status, code, reason, credential, startedAt }) => {
    if (await repo.audit.deniedSince(context.requestId, new Date(startedAt - 2000))) return;
    const route = context.route;
    const body = context.body && typeof context.body === 'object' ? context.body as Record<string, unknown> : {};
    const target = [...Object.values(context.params), body.run_id].find((value): value is string => typeof value === 'string' && uuid.test(value));
    await repo.audit.append({
      id: randomUUID(), actorId: context.identity?.ownerId ?? null, principal: principalOf(context.identity), requestId: context.requestId,
      action: `${route.method} ${route.path}`, targetType: route.path.split('/')[1] ?? null, targetId: target?.toLowerCase() ?? null, outcome: 'denied',
      requestHash: createHash('sha256').update(JSON.stringify([route.method, context.request.url, context.body ?? null])).digest('hex'),
      details: { route: route.path, status, code, reason, credential },
    });
  };
}
