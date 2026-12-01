import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { z } from 'zod';
import { isContractSupported } from '../../contracts/contract-range.ts';
import { CONTRACT_VERSION } from '../../contracts/contract-version.ts';
import { artifactUploadRequestSchema } from '../../contracts/schemas/index.ts';
import { principalOf } from '../../db/repo/audit.ts';
import type { ArtifactRow } from '../../db/repo/artifacts.ts';
import type { Repo } from '../../db/repo/index.ts';
import { writeFileAtomic } from '../../deploy/owned-write.ts';
import { ARTIFACTS_MAX_BYTES_KEY, ARTIFACTS_ROOT_KEY, artifactKeyOf, below, maxBytesOf, rootOf } from '../../lib/artifact-storage.ts';
import { findSecretIn, maskKnownValues, maskSecrets, secretValuesOfEnv } from '../../lib/secret-scan.ts';
import { runOfMachine } from '../run-brief.ts';
import type { createApiServer, HandlerContext } from '../server.ts';
import { response } from './shared.ts';

// The artifact routes (api.md "Worker and artifact endpoints"; database.md `task_artifacts`; security.md T12).
//
//   POST /runs/{run_id}/artifacts     the pending row. The machine the run was given to, by the same check as the brief
//                                     (api/run-brief.ts runOfMachine); another machine, an unknown run and a run of the chief engineer
//                                     are the same 403. The same `client_upload_id` of the run is the same row (200); a repeat that
//                                     names another type, size or checksum is `409 idempotency_conflict`.
//   PUT  /artifacts/{id}/content      the bytes. The size is the declared one and within `artifacts.maxBytes` (a setting with no
//                                     default: unset, nothing is stored and the answer is 503), the checksum is computed over the
//                                     received bytes and must equal the declared one (`422 checksum_mismatch`, nothing is stored). A text
//                                     artifact (log, result, report, check_log) is masked (security.md T12): the known secret values
//                                     and the matches of the shared scan become `[redacted]`, the audit names the pattern only, and the masked
//                                     bytes are stored; the row's checksum and size are then those of the stored bytes and the declared ones
//                                     stay in `metadata.upload_declared`, against which a repeat of the same upload is checked (so the worker's
//                                     retry of its own bytes is 200, never a mismatch; one masking pass, idempotent, no loop). The
//                                     metadata of the create call keeps its refusal. The file is written atomically under `artifacts.root` at the key the server derived (the row id,
//                                     lib/artifact-storage.ts, which the retention sweep reads too), then the row is confirmed. A
//                                     confirmed artifact never changes: the same bytes again are 200, other bytes are checksum_mismatch.
//   HEAD /artifacts/{id}/content      the size received so far: the whole size once confirmed, 0 before (a file appears whole or not at
//                                     all; resuming a part of a file is not offered, so a Content-Range other than the whole body is refused).
//   GET  /artifacts/{id}/content      the bytes of a confirmed artifact, `ETag` the checksum: the owner and the readers, and the machine of
//                                     the run.
// Checksums are stored as lower-case hex (database.md); the worker sends `sha256-<hex>`, plain hex is accepted too.

type Api = Pick<ReturnType<typeof createApiServer>, 'register'>;
// `knownSecrets`: the secret values the API itself holds (default: the secret-named variables of its environment, read per call).
type Deps = { repo: Repo; contractVersion?: number; now?: () => Date; knownSecrets?: () => readonly string[] };
type Result = Awaited<ReturnType<Parameters<Api['register']>[2]>>;

const uuid = z.uuid();
const CHECKSUM = /^(?:sha256-)?([0-9a-fA-F]{64})$/;
// The artifact types whose bytes are text: scanned for secrets. A screenshot and a free `file` are bytes the scan cannot read.
const TEXT_TYPES: ReadonlySet<string> = new Set(['log', 'result', 'report', 'check_log']);
// A masked artifact keeps what the worker declared here, since the row's own checksum and size describe the stored (masked) bytes.
const DECLARED_KEY = 'upload_declared';
const declaredOf = (row: ArtifactRow): { checksum: string; size: number } => {
  const meta = row.metadata as Record<string, unknown> | null;
  const kept = meta?.[DECLARED_KEY] as { checksum?: unknown; size?: unknown } | undefined;
  return typeof kept?.checksum === 'string' && typeof kept.size === 'number' ? { checksum: kept.checksum, size: kept.size } : { checksum: row.checksum ?? '', size: Number(row.size ?? 0) };
};
const forbidden = () => response(403, { code: 'forbidden' });
const own = (context: HandlerContext) => context.identity?.role === 'worker';
const ownRunsOnly = async ({ scope }: { scope: string }) => scope === 'own_runs'; // the handler checks the run itself

const wire = (row: ArtifactRow, extra: Record<string, unknown> = {}) => ({
  id: row.id, task_id: row.taskId, run_id: row.runId, artifact_type: row.artifactType, storage_backend: row.storageBackend, storage_key: row.storageKey,
  checksum: row.checksum, size: row.size === null ? 0 : Number(row.size), metadata: row.metadata, upload_state: row.uploadState,
  client_upload_id: row.clientUploadId, created_at: row.createdAt.toISOString(), confirmed_at: row.confirmedAt?.toISOString() ?? null,
  removed_at: row.removedAt?.toISOString() ?? null, removed_by: row.removedBy, ...extra,
});

export function registerArtifactHandlers(api: Api, { repo, contractVersion = CONTRACT_VERSION, now = () => new Date(), knownSecrets = () => secretValuesOfEnv(process.env) }: Deps): void {
  const audit = (context: HandlerContext, action: string, targetId: string | null, outcome: string, reason: string) => repo.audit.append({
    id: randomUUID(), actorId: context.identity?.id ?? null, principal: principalOf(context.identity), requestId: context.requestId,
    action, targetType: 'artifact', targetId, requestHash: null, outcome, details: { route: context.route.path, reason },
  });
  const contractRefused = (context: HandlerContext): boolean => {
    const header = context.request.headers['x-factory-contract'];
    return !isContractSupported(typeof header === 'string' ? header : undefined, contractVersion);
  };
  // The run of this machine, else undefined: the machine the run was given to, as the brief decides it.
  const runOfThisMachine = async (context: HandlerContext, runId: string | null) => {
    const workerId = context.identity?.workerId;
    if (!own(context) || !workerId || runId === null || !uuid.safeParse(runId).success) return undefined;
    const run = await repo.taskReads.getRun(runId);
    if (!run?.executionId) return undefined;
    return (await runOfMachine(repo, run.executionId, workerId))?.run;
  };
  // The settings an upload needs; each unset or invalid one is named in the log line of the refusal, never invented.
  const storage = async (): Promise<{ root: string; maxBytes: number } | { missing: string[] }> => {
    const snapshot = await repo.settings.snapshot([ARTIFACTS_ROOT_KEY, ARTIFACTS_MAX_BYTES_KEY]);
    const root = rootOf(snapshot[ARTIFACTS_ROOT_KEY]);
    const maxBytes = maxBytesOf(snapshot[ARTIFACTS_MAX_BYTES_KEY]);
    const missing = [...(root === null ? [ARTIFACTS_ROOT_KEY] : []), ...(maxBytes === null ? [ARTIFACTS_MAX_BYTES_KEY] : [])];
    return root !== null && maxBytes !== null ? { root, maxBytes } : { missing };
  };
  const unavailable = (context: HandlerContext, missing: string[]): Result => {
    context.logger.info(`artifact storage is not set up: ${missing.join(', ')}`);
    return response(503, { code: 'unavailable' });
  };
  // The artifact of the path and the run it belongs to, for a worker: only the machine of the run reaches it.
  const machineArtifact = async (context: HandlerContext): Promise<{ artifact: ArtifactRow } | Result> => {
    const artifactId = context.params.id;
    const artifact = uuid.safeParse(artifactId).success ? await repo.artifacts.get(artifactId.toLowerCase()) : undefined;
    const run = artifact === undefined ? undefined : await runOfThisMachine(context, artifact.runId);
    if (artifact === undefined || run === undefined) {
      await audit(context, 'artifact.content', null, 'denied', 'not_assigned');
      return forbidden();
    }
    return { artifact };
  };

  api.register('POST', '/runs/{run_id}/artifacts', async context => {
    if (!own(context)) return forbidden();
    if (contractRefused(context)) return response(426, { code: 'contract_unsupported' });
    const run = await runOfThisMachine(context, context.params.run_id ?? null);
    if (run === undefined) { await audit(context, 'artifact.create', null, 'denied', 'not_assigned'); return forbidden(); }
    const request = artifactUploadRequestSchema.parse(context.body);
    const checksum = CHECKSUM.exec(request.checksum)?.[1]?.toLowerCase();
    if (checksum === undefined) return response(422, { code: 'validation_failed' });
    const settings = await storage();
    if ('missing' in settings) return unavailable(context, settings.missing);
    if (request.size > settings.maxBytes) return response(413, { code: 'payload_too_large' });
    const leaked = findSecretIn(request.metadata);
    if (leaked !== null) { await audit(context, 'artifact.create', null, 'denied', `secret_detected:${leaked}`); return response(422, { code: 'secret_detected' }); }
    const id = randomUUID();
    const { row, created } = await repo.artifacts.createPending({
      id, taskId: run.taskId, runId: run.id, artifactType: request.artifact_type, storageKey: artifactKeyOf(id), checksum, size: request.size,
      metadata: request.metadata, clientUploadId: request.client_upload_id.toLowerCase(),
    });
    const earlier = declaredOf(row);
    if (!created && (row.artifactType !== request.artifact_type || earlier.checksum !== checksum || earlier.size !== request.size)) {
      return response(409, { code: 'idempotency_conflict' });
    }
    const body = wire(row, { upload_url: `/artifacts/${row.id}/content` });
    return created ? response(201, body, { Location: `/artifacts/${row.id}/content` }) : response(200, body);
  }, { authorizeScope: ownRunsOnly });

  api.register('PUT', '/artifacts/{id}/content', async context => {
    if (!own(context)) return forbidden();
    if (contractRefused(context)) return response(426, { code: 'contract_unsupported' });
    const found = await machineArtifact(context);
    if (!('artifact' in found)) return found;
    const { artifact } = found;
    // The declared size and checksum: those of the create call, which a masked artifact keeps in its metadata.
    const declared = declaredOf(artifact);
    const size = declared.size;
    const answer = (state: string) => response(200, { id: artifact.id, upload_state: state, size: Number(artifact.size ?? 0) });
    // A removed artifact was confirmed once and its file left by retention: there is nothing to upload again.
    if (artifact.uploadState === 'removed') return answer('removed');
    const settings = await storage();
    if ('missing' in settings) return unavailable(context, settings.missing);
    if (size > settings.maxBytes) return response(413, { code: 'payload_too_large' });
    const length = context.request.headers['content-length'];
    if (typeof length !== 'string' || !/^\d+$/.test(length) || Number(length) !== size) return response(422, { code: 'validation_failed' });
    // A resume of a part is not offered: a range, when given, covers the whole body.
    const range = context.request.headers['content-range'];
    if (range !== undefined && range !== `bytes 0-${size - 1}/${size}`) return response(422, { code: 'validation_failed' });
    const chunks: Buffer[] = [];
    for await (const chunk of context.request) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== size) return response(422, { code: 'validation_failed' });
    if (createHash('sha256').update(bytes).digest('hex') !== declared.checksum) return response(422, { code: 'checksum_mismatch' });
    if (artifact.uploadState === 'confirmed') return answer('confirmed');
    // security.md T12: a text artifact is kept and masked, never refused. The known secret values and the scan patterns are cut out; what
    // is stored is the masked text, and the row's checksum and size become those of the stored bytes (the declared ones stay in the metadata).
    let stored = bytes;
    let storedRow: { checksum: string; size: number; metadata: unknown } | undefined;
    if (TEXT_TYPES.has(artifact.artifactType ?? '')) {
      const text = new TextDecoder().decode(bytes);
      const known = maskKnownValues(text, knownSecrets());
      const masked = maskSecrets(known);
      const patterns = [...(known !== text ? ['known_value'] : []), ...masked.patterns];
      if (patterns.length > 0) {
        stored = Buffer.from(masked.text);
        storedRow = {
          checksum: createHash('sha256').update(stored).digest('hex'), size: stored.length,
          metadata: { ...(artifact.metadata as Record<string, unknown> | null), [DECLARED_KEY]: { checksum: declared.checksum, size: declared.size, masked: patterns } },
        };
        // The audit row names the patterns, never the text.
        for (const pattern of patterns) await audit(context, 'artifact.content', artifact.id, 'ok', `secret_masked:${pattern}`);
      }
    }
    if (stored.length > settings.maxBytes) return response(413, { code: 'payload_too_large' });
    const path = below(settings.root, artifact.storageKey ?? '');
    if (path === undefined) return unavailable(context, [`${ARTIFACTS_ROOT_KEY}: the key of artifact ${artifact.id} leads outside it`]);
    await mkdir(settings.root, { recursive: true });
    await writeFileAtomic(path, stored);
    const confirmed = await repo.artifacts.confirm(artifact.id, now(), storedRow);
    const final = confirmed ?? await repo.artifacts.get(artifact.id);
    return response(200, { id: artifact.id, upload_state: final?.uploadState ?? 'confirmed', size: Number(final?.size ?? stored.length) });
  }, { authorizeScope: ownRunsOnly });

  api.register('HEAD', '/artifacts/{id}/content', async context => {
    if (!own(context)) return forbidden();
    if (contractRefused(context)) return response(426, { code: 'contract_unsupported' });
    const found = await machineArtifact(context);
    if (!('artifact' in found)) return found;
    const { artifact } = found;
    const confirmed = artifact.uploadState === 'confirmed';
    return response(200, undefined, { 'content-length': String(confirmed ? Number(artifact.size ?? 0) : 0), ...(confirmed ? { etag: `"${artifact.checksum}"` } : {}) });
  }, { authorizeScope: ownRunsOnly });

  api.register('GET', '/artifacts/{id}/content', async context => {
    const worker = own(context);
    if (worker && contractRefused(context)) return response(426, { code: 'contract_unsupported' });
    let artifact: ArtifactRow | undefined;
    if (worker) {
      const found = await machineArtifact(context);
      if (!('artifact' in found)) return found;
      artifact = found.artifact;
    } else artifact = uuid.safeParse(context.params.id).success ? await repo.artifacts.get(context.params.id.toLowerCase()) : undefined;
    if (artifact === undefined || artifact.uploadState !== 'confirmed') return response(404, { code: 'not_found' });
    const settings = await storage();
    if ('missing' in settings) return unavailable(context, settings.missing);
    const path = below(settings.root, artifact.storageKey ?? '');
    const info = path === undefined ? null : await lstat(path).catch(() => null);
    if (path === undefined || info === null || !info.isFile() || info.size !== Number(artifact.size ?? 0)) return response(404, { code: 'not_found' });
    return {
      status: 200, headers: { 'content-type': 'application/octet-stream', 'content-length': String(info.size), etag: `"${artifact.checksum}"` },
      stream: async function* (signal: AbortSignal) {
        const file = createReadStream(path);
        signal.addEventListener('abort', () => file.destroy(), { once: true });
        for await (const chunk of file) yield chunk as Buffer;
      },
    };
  }, { authorizeScope: ownRunsOnly });
}
