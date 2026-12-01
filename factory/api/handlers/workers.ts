import type { HandlerDeps, HandlerRegistrar } from './shared.ts';
import { apiRow, apiRows, id, query, response, writeAudit } from './shared.ts';
import { MachineRegistrationRefused } from '../../db/repo/workers.ts';
import { principalOf } from '../../db/repo/audit.ts';
import { contractRange, isContractSupported } from '../../contracts/contract-range.ts';
import { CONTRACT_VERSION } from '../../contracts/contract-version.ts';
import { joinMachine } from '../provisioning.ts';

export function registerWorkerHandlers(api: HandlerRegistrar, { repo, now = () => new Date(), queueGatewayEnabled = false, contractVersion = CONTRACT_VERSION }: HandlerDeps): void {
  api.register('GET', '/workers', async context => {
    const params = query(context);
    const rows = await repo.workers.list({ status: params.get('status') ?? undefined, platform: params.get('platform') ?? undefined });
    return response(200, { items: apiRows(rows), next_cursor: null });
  });
  api.register('GET', '/workers/{id}', async ({ params }) => {
    const row = await repo.workers.get(params.id);
    return row ? response(200, apiRow(row)) : response(404, { code: 'not_found' });
  });
  api.register('PATCH', '/workers/{id}', async context => {
    const { params, body } = context;
    const current = await repo.workers.get(params.id);
    if (!current) return response(404, { code: 'not_found' });
    const input = body as { status?: 'disabled' | 'online'; concurrency_limit?: number };
    const updated = await repo.transaction(async tx => {
      const row = await tx.workers.update(params.id, current.rowVersion, {
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.concurrency_limit === undefined ? {} : { concurrencyLimit: input.concurrency_limit }),
      });
      if (row) await writeAudit(tx, context, 'worker.update', 'worker', row.id, 'ok', input);
      return row;
    });
    return updated ? response(200, apiRow(updated)) : response(404, { code: 'not_found' });
  });
  api.register('POST', '/workers/register', async context => {
    const input = context.body as { machine_id: string; name: string; platform: string; capabilities: unknown; version: string; contract_version: number };
    const ownId = context.identity?.workerId;
    if (!ownId) return response(403, { code: 'forbidden' });
    // Registration updates the worker the token was issued for (never inserts), so one machine cannot get two rows.
    // api.md (T26): one machine only; a second one is refused with 409 queue_isolation_required until the deployment declares the
    // queue gateway (D28). The checks and the bind are one write under a lock in the repo (db/repo/workers.ts), never a read here.
    const status = isContractSupported(input.contract_version, contractVersion) ? 'online' : 'outdated';
    let worker;
    try {
      worker = await repo.transaction(async tx => {
        const registered = await tx.workers.register({
          id: ownId, machineId: input.machine_id,
          name: input.name, platform: input.platform, capabilities: input.capabilities, version: input.version,
          contractVersion: input.contract_version, status,
        }, { allowSecondMachine: queueGatewayEnabled });
        if (!registered) return null;
        await writeAudit(tx, context, 'worker.register', 'worker', registered.id, 'ok', { machine_id: input.machine_id });
        return registered;
      });
    } catch (error) {
      if (error instanceof MachineRegistrationRefused) return response(409, { code: error.code });
      throw error;
    }
    if (!worker) return response(404, { code: 'not_found' });
    // The server's supported range (current and the one before it), and the status it judged: an outdated worker must upgrade.
    const range = contractRange(contractVersion);
    return response(200, { worker_id: worker.id, status, contract_range: { min: String(range.min), max: String(range.max) } });
  });
  // The join of a new machine (owner's decision of 1 Dec, api.md "Joining a machine"): the one-time code of `raf factory machine add` is the
  // credential, so the route has no token. A wrong, used or expired code is one 401 whatever the reason, as for a device's enrolment; the
  // registration refusals are the same 409 codes as `POST /workers/register`, and a refused join leaves the code usable. The worker token is
  // in this answer once.
  api.register('POST', '/workers/join', async context => {
    const input = context.body as { code: string; machine_id: string; name: string; platform: string; capabilities: unknown; version: string; contract_version: number; certificate_id?: string };
    const outcome = await joinMachine(repo, {
      code: input.code, machineId: input.machine_id, name: input.name, platform: input.platform, capabilities: input.capabilities, version: input.version,
      contractVersion: input.contract_version, certificateId: input.certificate_id,
    }, { now: now(), queueGatewayEnabled, contractVersion });
    if (outcome.kind === 'code_refused') return response(401, { code: 'unauthenticated' });
    if (outcome.kind === 'machine_refused') return response(409, { code: outcome.code });
    return response(201, {
      worker_id: outcome.workerId, status: outcome.status, contract_range: outcome.range, token_id: outcome.token.id, secret: outcome.token.secret,
    }, { 'cache-control': 'no-store' });
  });
  api.register('POST', '/workers/{id}/heartbeat', async context => {
    const { params, body, identity } = context;
    // api.md:150: a worker reports only for its own id.
    if (!identity || identity.workerId !== params.id) return response(403, { code: 'forbidden' });
    const input = body as { capabilities?: unknown; run_ids: string[]; stop_results?: { order_id: string; confirmed: boolean }[] };
    const worker = await repo.transaction(async tx => {
      const updated = await tx.workers.heartbeat(params.id, input.capabilities, now());
      if (!updated) return updated;
      await writeAudit(tx, context, 'worker.heartbeat', 'worker', updated.id, 'ok', { run_ids: input.run_ids });
      // The results of stop orders (database.md, Where a right can live): a confirmed end is one audit row of the order, and that row
      // is what closes the order (the control component's relay reads it). Only an order for a run of this worker counts; a repeat adds nothing.
      for (const result of input.stop_results ?? []) {
        if (!result.confirmed) continue;
        const order = await tx.workers.stopOrder(params.id, result.order_id);
        if (!order) continue;
        // The other way an order is confirmed is the StopExecution activity of the relay; both write through this one step.
        await tx.workers.confirmStop(order, { path: 'heartbeat', workerId: params.id, actor: { id: id(), actorId: identity.ownerId ?? identity.id, principal: principalOf(identity), requestId: context.requestId } });
      }
      return updated;
    });
    if (!worker) return response(404, { code: 'not_found' });
    const stopOrders = await repo.workers.stopOrders(params.id);
    return response(200, {
      server_time: now().toISOString(), token_expires_at: identity.expiresAt?.toISOString() ?? null,
      stop_orders: stopOrders.map(order => ({ order_id: order.orderId, run_id: order.runId, execution_id: order.executionId })),
    });
  });
}
