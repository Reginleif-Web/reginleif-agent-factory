import { randomUUID } from 'node:crypto';
import { isContractSupported } from '../../contracts/contract-range.ts';
import { CONTRACT_VERSION } from '../../contracts/contract-version.ts';
import { principalOf } from '../../db/repo/audit.ts';
import { SecretRefusedError } from '../../lib/secret-scan.ts';
import { RUN_HOOK_TIMEOUT_SECONDS } from '../../contracts/run-hook.ts';
import { buildRunBrief, runOfMachine, runTimeLimitSeconds } from '../run-brief.ts';
import type { HandlerDeps, HandlerRegistrar } from './shared.ts';
import { response, secretToken } from './shared.ts';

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

// `POST /runs/{execution_id}/registry-token` (api.md, "Worker and artifact endpoints"): the registry token of one run, the one API
// token an agent's side holds (security.md T5). The worker asks for it right before it starts a Claude run and hands it only to the run's
// permission hook (never to the agent's environment); the hook asks `/rights/check` and `/rights/requests` with it, and those routes
// accept a registry token only for the `run_id` it is bound to. Only the machine the workflow gave the execution to may ask, by the same
// check as the brief (`runOfMachine`); any other caller is 403 with a `denied` audit row.
//
// A run has at most one live token: the same transaction revokes every live registry token of the run before it creates the new one, so
// a repeated start of the run (a retried activity) invalidates the earlier token. The token closes also when the run reaches a final status (a
// trigger on task_runs, migration 0021, so every path that ends a run revokes it; the rights routes refuse a registry token of an ended run all the
// same, api/handlers/rights.ts), by its expiry and by the critical reaction's revocation of the run's tokens (db/repo/tokens.ts revokeForStop).
//
// `expires_at` = now + the run's own time limit (`max_run_seconds` of the project's effective policy, as the brief reads it) + the hook's
// own wait limit (contracts/run-hook.ts): a backstop for a run whose end was never recorded; a run that ended closes its token at once. No policy limit
// is the same 409 `brief_incomplete` as the brief gives. The secret is in the answer only; the audit row names the run and the tokens.
export function registerRunRegistryTokenHandler(api: HandlerRegistrar, { repo, now = () => new Date(), contractVersion = CONTRACT_VERSION }: HandlerDeps): void {
  api.register('POST', '/runs/{execution_id}/registry-token', async context => {
    const workerId = context.identity?.workerId;
    if (context.identity?.role !== 'worker' || !workerId) return response(403, { code: 'forbidden' });
    const contract = context.request.headers['x-factory-contract'];
    if (!isContractSupported(typeof contract === 'string' ? contract : undefined, contractVersion)) return response(426, { code: 'contract_unsupported' });
    const executionId = context.params.execution_id!;
    const audit = (tx: Pick<typeof repo, 'audit'>, action: string, targetType: string, targetId: string | null, outcome: string, details: Record<string, unknown>) => tx.audit.append({
      id: randomUUID(), actorId: context.identity?.id ?? null, principal: principalOf(context.identity), requestId: context.requestId,
      action, targetType, targetId, outcome, requestHash: null, details: { route: context.route.path, ...details },
    });
    const outcome = await repo.transaction(async tx => {
      const owned = await runOfMachine(tx, executionId, workerId);
      if (!owned) return { kind: 'forbidden' as const };
      const { run } = owned;
      const task = await tx.tasks.get(run.taskId);
      const maxSeconds = task ? await runTimeLimitSeconds(tx, task.projectId) : null;
      if (maxSeconds === null) return { kind: 'incomplete' as const };
      const secret = secretToken();
      const expiresAt = new Date(now().getTime() + (maxSeconds + RUN_HOOK_TIMEOUT_SECONDS) * 1000);
      const revoked = await tx.tokens.revokeRegistryForRun(run.id);
      const created = await tx.tokens.create({
        id: randomUUID(), name: `run ${run.id}`, role: 'registry', ownerId: null, workerId: null, sessionRef: null, runId: run.id,
        prefix: secret.prefix, tokenHash: secret.tokenHash, createdBy: context.identity?.id ?? null, expiresAt,
      });
      await audit(tx, 'token.create', 'token', created.id, 'ok', { role: 'registry', run_id: run.id, revoked_token_ids: revoked });
      return { kind: 'ok' as const, created, run, secret };
    });
    if (outcome.kind === 'forbidden') { await audit(repo, 'run.registry_token', 'run', null, 'denied', { reason: 'not_assigned' }); return response(403, { code: 'forbidden' }); }
    if (outcome.kind === 'incomplete') return response(409, { code: 'brief_incomplete' });
    const { created, run, secret } = outcome;
    return response(201, { token_id: created.id, run_id: run.id, secret: `afk_${secret.prefix}_${secret.secret}`, expires_at: created.expiresAt!.toISOString() }, { 'cache-control': 'no-store' });
  });
}
