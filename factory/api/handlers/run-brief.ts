import { randomUUID } from 'node:crypto';
import { isContractSupported } from '../../contracts/contract-range.ts';
import { CONTRACT_VERSION } from '../../contracts/contract-version.ts';
import { principalOf } from '../../db/repo/audit.ts';
import { SecretRefusedError } from '../../lib/secret-scan.ts';
import { buildRunBrief } from '../run-brief.ts';
import type { HandlerDeps, HandlerRegistrar } from './shared.ts';
import { response } from './shared.ts';

// `GET /runs/{execution_id}/brief` (api.md, "Worker and artifact endpoints"). Only the machine the workflow gave the execution to
// reads it. No role but `worker` is on the route, so an agent's registry token and the owner's token are refused (403) by the server
// before the handler runs. Among workers the handler answers 403 forbidden for every execution that is not the token's own, an
// execution that does not exist included, and writes a `denied` audit row for it: a worker asking for another machine's run is
// worth the owner's attention. The same refusal is what the artifact routes will give for a run of another worker (api.md).
export function registerRunBriefHandler(api: HandlerRegistrar, { repo, contractVersion = CONTRACT_VERSION }: HandlerDeps): void {
  api.register('GET', '/runs/{execution_id}/brief', async context => {
    const workerId = context.identity?.workerId;
    if (context.identity?.role !== 'worker' || !workerId) return response(403, { code: 'forbidden' });
    const contract = context.request.headers['x-factory-contract'];
    if (!isContractSupported(typeof contract === 'string' ? contract : undefined, contractVersion)) return response(426, { code: 'contract_unsupported' });
    const executionId = context.params.execution_id!;
    const audit = (outcome: string, reason: string) => repo.audit.append({
      id: randomUUID(), actorId: context.identity?.id ?? null, principal: principalOf(context.identity), requestId: context.requestId,
      action: 'run.brief', targetType: 'run', targetId: null, outcome, requestHash: null, details: { route: context.route.path, reason },
    });
    try {
      const outcome = await repo.transaction(tx => buildRunBrief(tx, { executionId, workerId }));
      if (outcome.kind === 'forbidden') { await audit('denied', 'not_assigned'); return response(403, { code: 'forbidden' }); }
      if (outcome.kind === 'incomplete') return response(409, { code: 'brief_incomplete' });
      return response(200, outcome.brief, { 'cache-control': 'no-store' });
    } catch (error) {
      // The refusal is written after the brief's transaction is gone, with the pattern's name and never the text.
      if (error instanceof SecretRefusedError) { await audit('denied', `secret_detected:${error.pattern}`); return response(422, { code: 'secret_detected' }); }
      throw error;
    }
  });
}
