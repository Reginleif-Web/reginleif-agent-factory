import { createHash } from 'node:crypto';
import { principalOf } from '../../db/repo/audit.ts';
import type { ChronicleEntryRow, HistoryEventRow } from '../../db/repo/history.ts';
import type { Repo } from '../../db/repo/index.ts';
import { HistoryRefusal, recordEntry, recordEvent } from '../../history/service.ts';
import { parseListedErasures } from '../../history/erase-list.ts';
import { recordErasures } from '../../history/erasure-file.ts';
import { INITIATOR_KINDS } from '../../history/kinds.ts';
import { readStreamPage, type StreamRow } from '../cursor.ts';
import { canonicalJson, requestHash, secondPress } from '../second-press.ts';
import type { HandlerContext } from '../server.ts';
import type { HandlerDeps, HandlerRegistrar } from './shared.ts';
import { apiRow, id, positiveInt, query, response, writeAudit } from './shared.ts';
import { pageLimits } from './settings.ts';

// history.md: the separate read route (rule (a)), the writes that pass the secret scan and the size cap (rules (b) and (c)), and
// the owner's emergency erasure behind the second press (D23). Nothing here is read by the question gate or put into an agent's
// session start: the registry search never sees these tables, and no other handler imports this one.
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const invalid = () => response(422, { code: 'validation_failed' });
const key = (context: HandlerContext) => {
  const value = context.request.headers['idempotency-key'];
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value) ? value : undefined;
};
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// The initiator is the authenticated principal, never a field of the body: an agent cannot write as the owner or as the system.
const initiatorOf = (context: HandlerContext) => {
  const identity = context.identity;
  if (identity?.role === 'owner') return { kind: 'human' as const, id: identity.ownerId ?? identity.id };
  // The registry token is bound to one run or session (api.md Registry); the run, else the token, is the stable id of the writer.
  if (identity?.role === 'registry') return { kind: 'agent' as const, id: identity.runId ?? identity.id };
  return undefined;
};

const eventBody = (row: HistoryEventRow) => apiRow(row);
const entryBody = (row: ChronicleEntryRow) => ({ ...apiRow(row), marking: 'opinion' });

class ErasureFileFailure extends Error {}

export function registerHistoryHandlers(api: HandlerRegistrar, { repo, now = () => new Date(), erasureFile }: HandlerDeps): void {
  const filters = (params: URLSearchParams, names: Record<string, 'uuid' | 'kind' | 'text'>) => {
    const values: Record<string, string | undefined> = {};
    for (const [name, type] of Object.entries(names)) {
      const value = params.get(name) ?? undefined;
      if (value !== undefined && ((type === 'uuid' && !uuid.test(value)) || (type === 'kind' && !(INITIATOR_KINDS as readonly string[]).includes(value)))) return undefined;
      values[name] = value;
    }
    return values;
  };
  const page = async <T extends StreamRow & { id: string }>(stream: 'history_events' | 'chronicle_entries', params: URLSearchParams, list: (bounds: { below: string; after?: { commitXid: string; seq: bigint }; limit: number }) => Promise<T[]>) => {
    const limits = await pageLimits(repo);
    return readStreamPage(stream, { snapshotXmin: () => repo.history.snapshotXmin(), list }, { cursor: params.get('cursor') ?? undefined, limit: positiveInt(params.get('limit'), limits.defaultLimit, limits.maxLimit) });
  };

  api.register('GET', '/history/events', async context => {
    const params = query(context);
    const f = filters(params, { kind: 'text', initiator_kind: 'kind', initiator_id: 'text', related_to: 'uuid' });
    if (!f) return invalid();
    const result = await page('history_events', params, bounds => repo.history.listEvents({ ...bounds, kind: f.kind, initiatorKind: f.initiator_kind, initiatorId: f.initiator_id, relatedTo: f.related_to }));
    return response(200, { items: result.items.map(eventBody), next_cursor: result.next_cursor });
  });
  api.register('GET', '/history/chronicle', async context => {
    const params = query(context);
    const f = filters(params, { author_kind: 'kind', author_id: 'text', linked_to: 'uuid' });
    if (!f) return invalid();
    const result = await page('chronicle_entries', params, bounds => repo.history.listEntries({ ...bounds, authorKind: f.author_kind, authorId: f.author_id, linkedTo: f.linked_to }));
    return response(200, { items: result.items.map(entryBody), next_cursor: result.next_cursor });
  });

  // A write is claimed by its Idempotency-Key in the same transaction as the row, so a retry returns the first answer. A refusal
  // (secret, size, shape) throws inside the transaction: the claim rolls back with it, and the refusal leaves one audit row.
  const write = (path: '/history/events' | '/history/chronicle') => async (context: HandlerContext) => {
    const initiator = initiatorOf(context), idempotencyKey = key(context);
    if (!initiator) return response(403, { code: 'forbidden' });
    if (!idempotencyKey) return invalid();
    const input = context.body as { kind?: string; rationale?: string; text?: string; related_event_ids?: string[]; linked_event_ids?: string[] };
    // The selection rule of H5 is the owner's text: an agent does not change what is recorded about itself.
    if (path === '/history/events' && input.kind === 'selection_rule' && context.identity?.role !== 'owner') return response(403, { code: 'forbidden' });
    const actorId = context.identity?.ownerId ?? context.identity?.id;
    if (!actorId) return response(403, { code: 'forbidden' });
    const hash = sha([context.request.method, path, input]);
    try {
      const result = await repo.transaction(async tx => {
        const claim = await tx.idempotencyKeys.claim({ actorId, key: idempotencyKey, requestHash: hash, state: 'in_progress' });
        if (claim.replayed) {
          if (claim.row.requestHash !== hash) return { error: 'idempotency_conflict' as const };
          if (claim.row.state !== 'done') return { error: 'idempotency_in_progress' as const };
          return { replay: claim.row.responseBody };
        }
        const body = path === '/history/events'
          ? eventBody(await recordEvent(tx, { initiatorKind: initiator.kind, initiatorId: initiator.id, kind: input.kind!, rationale: input.rationale!, relatedEventIds: input.related_event_ids }))
          : entryBody(await recordEntry(tx, { authorKind: initiator.kind, authorId: initiator.id, text: input.text!, linkedEventIds: input.linked_event_ids }));
        await tx.idempotencyKeys.complete(actorId, idempotencyKey, 201, body);
        return { body };
      });
      if ('error' in result) return response(409, { code: result.error });
      if ('replay' in result) return response(201, result.replay, { 'Idempotent-Replay': 'true' });
      return response(201, result.body, { location: `${path}?related_to=${(result.body as { id: string }).id}` });
    } catch (error) {
      if (!(error instanceof HistoryRefusal)) throw error;
      // The refusal row names the code and the pattern, never the text (database.md: audit details hold no body and no secret).
      await repo.audit.append({ id: id(), actorId: context.identity?.ownerId ?? null, principal: principalOf(context.identity), requestId: context.requestId, action: path === '/history/events' ? 'history.write' : 'chronicle.write', targetType: null, targetId: null, outcome: 'denied', requestHash: hash, details: { route: path, reason: error.code, ...(error.pattern ? { pattern: error.pattern } : {}) } });
      return response(422, { code: error.code, detail: error.message });
    }
  };
  api.register('POST', '/history/events', write('/history/events'));
  api.register('POST', '/history/chronicle', write('/history/chronicle'));

  // history.md "Emergency erase": owner only (the route lists no other role, and af_history_erase is granted to af_api alone), two
  // presses, one of the two reasons. Only the text goes; the row, its links and the tombstone stay, and the erasure is a history event.
  api.register('POST', '/history/erase', async context => {
    const input = context.body as { table: 'history_events' | 'chronicle_entries'; id: string; reason: 'secret' | 'personal_data' };
    const actorId = context.identity?.ownerId ?? context.identity?.id;
    if (context.identity?.role !== 'owner' || !actorId) return response(403, { code: 'forbidden' });
    const target = input.table === 'history_events' ? await repo.history.getEvent(input.id) : await repo.history.getEntry(input.id);
    if (!target) return response(404, { code: 'not_found' });
    // A source reference holds no text (H2); there is nothing to blank and no press is spent on it.
    if (!target.erasedAt && ('rationale' in target ? target.rationale : target.text) === null) return invalid();
    // An erasure must be durable outside the database before it is reported done (history.md "Emergency erase"): without a place
    // for the erasure file the route erases nothing, and no press is spent.
    if (!erasureFile) return response(503, { code: 'unavailable', detail: 'no erasure file is configured (AF_BACKUPS_DIR); nothing was erased' });
    // The erased id, reason and erasing person go to the erasure file in the backups directory as the last step before the commit
    // (history/erasure-file.ts). A write that fails throws, the transaction rolls back (the text stays, the press stays), and the
    // owner is told. An already erased row is written too (the file only adds what it lacks), so a row erased before the file existed
    // is repaired by pressing again.
    const recorded = async (tx: Pick<Repo, 'history'>) => {
      const entries = parseListedErasures([await tx.history.eraseListEntry(input.table, input.id)]);
      try { await recordErasures(erasureFile, entries); }
      catch (error) { throw new ErasureFileFailure(error instanceof Error ? error.message : String(error)); }
    };
    try {
      return await repo.transaction(async tx => {
        const hash = requestHash(canonicalJson({ method: 'POST', path: '/history/erase', body: input }));
        const press = await secondPress(tx, context, { actorId, operation: 'history.erase', targetType: input.table, targetId: input.id, requestHash: hash, now: now() });
        if (press) return press;
        // A row that is already erased answers with its tombstone and writes nothing more to the database (af_history_erase is idempotent).
        if (target.erasedAt) {
          await recorded(tx);
          return response(200, { table: input.table, id: input.id, reason: target.eraseReason, erased_by: target.erasedBy, erased_at: target.erasedAt.toISOString() });
        }
        await tx.history.erase(input.table, input.id, input.reason, actorId);
        const erased = input.table === 'history_events' ? await tx.history.getEvent(input.id) : await tx.history.getEntry(input.id);
        // The audit row holds ids and the reason, never the erased text.
        await writeAudit(tx, context, 'history.erase', input.table, input.id, 'ok', { table: input.table, id: input.id, reason: input.reason });
        await recorded(tx);
        return response(200, { table: input.table, id: input.id, reason: input.reason, erased_by: actorId, erased_at: erased!.erasedAt!.toISOString() });
      });
    } catch (error) {
      if (!(error instanceof ErasureFileFailure)) throw error;
      return response(503, { code: 'unavailable', detail: `the erasure file could not be written, so nothing was erased: ${error.message}` });
    }
  });
}
