// The artifact routes (api.md "Worker and artifact endpoints"): the machine of a run creates the pending row and sends the bytes, the server
// checks size and checksum and confirms, the owner and the machine read them back. Real PostgreSQL as the API's own database role (a missing
// grant fails here), the real server over HTTP, files in a scratch directory removed through deploy/owned.ts. The worker's UploadResults runs
// end to end over the real client against this server; the machine is a fake world (fake Git, no runner started).
//
// Numbers below are test values: `artifacts.maxBytes` is 100 here because the route has no default of its own (the owner sets it).
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { registerArtifactHandlers } from '../api/handlers/artifacts.ts';
import { createApiServer } from '../api/server.ts';
import { CONTRACT_VERSION } from '../contracts/contract-version.ts';
import { routes } from '../contracts/routes.ts';
import { createMachineActivities } from '../worker/activities/index.ts';
import { planRetention, runRetention } from '../control/retention.ts';
import { migrate } from '../db/migrate.ts';
import { createRepo, type Repo } from '../db/repo/index.ts';
import type { OwnedDir } from '../deploy/owned.ts';
import { createWorkerApi } from '../worker/client.ts';
import { stableId } from '../workflows/stable-id.ts';
import { connectBench, databaseBench, jsonb } from './database-bench.ts';
import { disposeScratch, makeScratch } from './scratch.ts';
import { makeWorld } from './worker-helpers.ts';

const bench = databaseBench(import.meta.url);
let sql: ReturnType<typeof connectBench>, apiSql: ReturnType<typeof connectBench>, repo: Repo, api: ReturnType<typeof createApiServer>, base: string;
let scratch: OwnedDir, artifactsRoot: string;
const MAX_BYTES = 100;
const DAY = 86_400;
const ids = { owner: randomUUID(), machineA: randomUUID(), machineB: randomUUID(), project: randomUUID(), agent: randomUUID(), task: randomUUID(), run: randomUUID(), execution: randomUUID() };
const secrets = new Map<string, string>();
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
// A GitHub token shape the shared scan knows (lib/secret-scan.ts github_token); built here so no real credential is in the source.
const FAKE_GITHUB_TOKEN = `ghp_${'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5'}`;
const exists = (path: string) => access(path).then(() => true, () => false);

async function token(name: string, role: string, extra: { worker?: string; session?: string; owner?: string } = {}) {
  const prefix = `art-${name}`, secret = randomUUID();
  await sql`INSERT INTO api_tokens (id, role, owner_id, worker_id, session_ref, prefix, token_hash) VALUES (${randomUUID()}, ${role}, ${extra.owner ?? null}, ${extra.worker ?? null}, ${extra.session ?? null}, ${prefix}, ${sha(secret)})`;
  secrets.set(name, `afk_${prefix}_${secret}`);
}

async function setting(key: string, value: unknown) {
  await sql`INSERT INTO settings(key,value) VALUES (${key}, ${jsonb(value)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
}

// A task with one run held by `machine`, as the workflow leaves it (RecordRun's row and the assignment event).
async function scenario({ taskStatus = 'ASSIGNED', runStatus = 'starting', machine = ids.machineA } = {}) {
  const task = randomUUID(), run = randomUUID(), execution = randomUUID();
  await sql`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id,title,current_revision) VALUES (${task},${ids.project},${taskStatus},'owner',0,${'task-' + task},'Artifacts task',1)`;
  await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status,attempt_number) VALUES (${run},${task},'implementer',${ids.agent},${machine},${execution},${runStatus},1)`;
  await sql`INSERT INTO task_events(id,task_id,event_type,actor_type,payload,dedupe_key) VALUES (${randomUUID()},${task},'lifecycle_agent_assigned','workflow',${jsonb({ executionId: execution, agentId: ids.agent, machineId: machine })}::text::jsonb,${`key-${execution}`})`;
  return { task, run, execution };
}

interface Answer { status: number; text: string; headers: Headers; json: Record<string, any> }
const call = async (who: string | null, method: string, path: string, { body, headers = {}, contract = String(CONTRACT_VERSION) }: { body?: string | Buffer; headers?: Record<string, string>; contract?: string | null } = {}): Promise<Answer> => {
  const all: Record<string, string> = { ...headers };
  if (who !== null) all.authorization = `Bearer ${secrets.get(who)}`;
  if (contract !== null) all['x-factory-contract'] = contract;
  const response = await fetch(`${base}${path}`, { method, headers: all, body });
  const text = method === 'HEAD' ? '' : await response.text();
  let json: Record<string, any> = {};
  try { json = JSON.parse(text) as Record<string, any>; } catch { /* a binary body */ }
  return { status: response.status, text, headers: response.headers, json };
};
const create = (who: string | null, run: string, over: Record<string, unknown> = {}, contract: string | null = String(CONTRACT_VERSION)) => call(who, 'POST', `/runs/${run}/artifacts`, {
  body: JSON.stringify({ artifact_type: 'log', size: 15, checksum: `sha256-${sha('hello artifact\n')}`, client_upload_id: randomUUID(), metadata: { name: 'stdout.log' }, ...over }),
  headers: { 'content-type': 'application/json' }, contract,
});
const put = (who: string | null, id: string, bytes: string | Buffer, headers: Record<string, string> = {}) => call(who, 'PUT', `/artifacts/${id}/content`, { body: Buffer.from(bytes), headers: { 'content-type': 'application/octet-stream', ...headers } });
const rowOf = async (id: string) => (await sql`SELECT * FROM task_artifacts WHERE id = ${id}`)[0]!;
const auditCount = async (reason: string) => Number((await sql`SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'artifact.%' AND outcome = 'denied' AND details->>'reason' LIKE ${reason + '%'}`)[0]!.n);

before(async () => {
  const db = await bench;
  await migrate({ url: db.migratorUrl });
  sql = connectBench(db.migratorUrl);
  apiSql = connectBench(db.apiUrl);
  repo = createRepo(drizzle(apiSql));
  scratch = await makeScratch('af-test-artifacts-');
  artifactsRoot = join(scratch.path, 'artifacts');
  await sql`INSERT INTO owners (id, name) VALUES (${ids.owner}, 'Owner')`;
  await sql`INSERT INTO workers (id, machine_id) VALUES (${ids.machineA}, 'machine-a'), (${ids.machineB}, 'machine-b')`;
  await sql`INSERT INTO projects(id,name) VALUES (${ids.project},'artifact project')`;
  await sql`INSERT INTO agents (id, name, provider, configuration) VALUES (${ids.agent}, 'artifact agent', 'claude', ${jsonb({ model: 'm' })}::text::jsonb)`;
  await setting('artifacts.root', artifactsRoot);
  await setting('artifacts.maxBytes', MAX_BYTES);
  await token('machineA', 'worker', { worker: ids.machineA });
  await token('machineB', 'worker', { worker: ids.machineB });
  await token('agent', 'registry', { session: 'artifact-session' });
  await token('owner', 'owner', { owner: ids.owner });
  api = createApiServer({ tokens: repo.tokens });
  registerArtifactHandlers(api, { repo });
  base = `http://127.0.0.1:${(await api.listen(0)).port}`;
});

after(async () => {
  await api?.close();
  await Promise.all([sql?.end(), apiSql?.end()]);
  await disposeScratch(scratch);
});

test('upload, confirm, read by the owner and by the machine of the run', async () => {
  const { run, task } = await scenario();
  const bytes = 'hello artifact\n';
  const created = await create('machineA', run);
  assert.equal(created.status, 201, created.text);
  const id = created.json.id as string;
  assert.deepEqual([created.json.upload_state, created.json.run_id, created.json.task_id, created.json.size, created.json.checksum, created.json.confirmed_at], ['pending', run, task, 15, sha(bytes), null]);
  assert.equal(created.json.upload_url, `/artifacts/${id}/content`);
  // The key is the server's own, below artifacts.root, whatever the client sent.
  assert.equal(created.json.storage_key, id);
  assert.equal(created.json.storage_backend, 'fs');
  assert.equal((await call('machineA', 'HEAD', `/artifacts/${id}/content`)).headers.get('content-length'), '0', 'nothing received before the bytes');
  assert.equal((await call('owner', 'GET', `/artifacts/${id}/content`)).status, 404, 'a pending artifact has no content');

  const stored = await put('machineA', id, bytes);
  assert.equal(stored.status, 200, stored.text);
  assert.deepEqual(stored.json, { id, upload_state: 'confirmed', size: 15 });
  assert.equal(await readFile(join(artifactsRoot, id), 'utf8'), bytes);
  const row = await rowOf(id);
  assert.equal(row.upload_state, 'confirmed');
  assert.ok(row.confirmed_at instanceof Date);
  const head = await call('machineA', 'HEAD', `/artifacts/${id}/content`);
  assert.deepEqual([head.status, head.headers.get('content-length'), head.headers.get('etag')], [200, '15', `"${sha(bytes)}"`]);

  for (const who of ['owner', 'machineA']) {
    const read = await call(who, 'GET', `/artifacts/${id}/content`);
    assert.equal(read.status, 200, who);
    assert.equal(read.text, bytes);
    assert.equal(read.headers.get('etag'), `"${sha(bytes)}"`);
  }
  assert.equal((await call('machineB', 'GET', `/artifacts/${id}/content`)).status, 403);
  assert.equal((await call('agent', 'GET', `/artifacts/${id}/content`)).status, 403);
  assert.equal((await call('owner', 'GET', `/artifacts/${randomUUID()}/content`)).status, 404);
  const route = routes.find(entry => entry.method === 'POST' && entry.path === '/runs/{run_id}/artifacts')!;
  const schema = route.responses[201];
  assert.ok(schema && typeof schema !== 'string');
  schema.parse(created.json);
});

test('another machine, an agent token, the owner and no token are refused, and nothing is stored', async () => {
  const { run } = await scenario();
  const created = await create('machineA', run);
  const id = created.json.id as string;
  const before = await auditCount('not_assigned');
  const refused = [
    await create('machineB', run), await create('agent', run), await create('owner', run),
    await put('machineB', id, 'hello artifact\n'), await put('agent', id, 'hello artifact\n'), await put('owner', id, 'hello artifact\n'),
    await call('machineB', 'HEAD', `/artifacts/${id}/content`),
  ];
  assert.deepEqual(refused.map(answer => answer.status), [403, 403, 403, 403, 403, 403, 403]);
  assert.equal(await exists(join(artifactsRoot, id)), false, 'no file from a refused machine');
  assert.equal((await rowOf(id)).upload_state, 'pending');
  assert.equal((await sql`SELECT count(*)::int AS n FROM task_artifacts WHERE run_id = ${run}`)[0]!.n, 1, 'a refused machine made no row');
  assert.ok(await auditCount('not_assigned') >= before + 3, 'a worker reaching for another machine\'s run is audited');
  // An unknown run, a malformed id and a missing artifact are the same answer as one that is not yours.
  assert.equal((await create('machineA', randomUUID())).status, 403);
  assert.equal((await create('machineA', 'not-a-uuid')).status, 403);
  assert.equal((await put('machineA', randomUUID(), 'x')).status, 403);
  assert.equal((await create(null, run)).status, 401);
  assert.equal((await create('machineA', run, {}, null)).status, 426);
  assert.equal((await create('machineA', run, {}, '99')).status, 426);
  assert.equal((await call('machineA', 'PUT', `/artifacts/${id}/content`, { body: Buffer.from('hello artifact\n'), contract: null })).status, 426);
  assert.equal((await put('machineA', id, 'hello artifact\n', {})).status, 200, 'the assigned machine still can');
  // A run the machine does not hold by the workflow's own record is nobody's: the row says machine B, the event says machine A.
  const split = await scenario();
  await sql`UPDATE task_runs SET worker_id = ${ids.machineB} WHERE id = ${split.run}`;
  assert.deepEqual([(await create('machineA', split.run)).status, (await create('machineB', split.run)).status], [403, 403]);
});

test('a wrong checksum is refused and nothing is stored; the right bytes are accepted afterwards', async () => {
  const { run } = await scenario();
  const id = (await create('machineA', run)).json.id as string;
  const wrong = await put('machineA', id, 'HELLO artifact\n');
  assert.equal(wrong.status, 422);
  assert.equal(wrong.json.code, 'checksum_mismatch');
  assert.equal(await exists(join(artifactsRoot, id)), false, 'the wrong bytes were dropped');
  assert.equal((await rowOf(id)).upload_state, 'pending');
  assert.equal((await put('machineA', id, 'hello artifact\n')).status, 200);
  // A checksum that is not a sha-256 is a malformed request.
  assert.equal((await create('machineA', run, { checksum: 'md5-abc' })).status, 422);
  assert.equal((await create('machineA', run, { artifact_type: 'novel' })).status, 422);
});

test('the size is the declared one and within artifacts.maxBytes; unset, nothing is stored', async () => {
  const { run } = await scenario();
  const big = 'x'.repeat(MAX_BYTES + 1);
  const over = await create('machineA', run, { size: big.length, checksum: sha(big) });
  assert.deepEqual([over.status, over.json.code], [413, 'payload_too_large']);
  assert.equal((await sql`SELECT count(*)::int AS n FROM task_artifacts WHERE run_id = ${run}`)[0]!.n, 0, 'an oversize declaration makes no row');
  // The limit may fall after the row was made: the bytes are refused all the same.
  await setting('artifacts.maxBytes', 1000);
  const id = (await create('machineA', run, { size: big.length, checksum: sha(big) })).json.id as string;
  await setting('artifacts.maxBytes', MAX_BYTES);
  const refused = await put('machineA', id, big);
  assert.deepEqual([refused.status, refused.json.code], [413, 'payload_too_large']);
  assert.equal(await exists(join(artifactsRoot, id)), false);
  // The bytes are as many as the row says, whatever else the sender claims.
  const small = (await create('machineA', run, { size: 5, checksum: sha('hello') })).json.id as string;
  assert.equal((await put('machineA', small, 'hello!')).status, 422);
  assert.equal((await put('machineA', small, 'hello', { 'content-range': 'bytes 2-4/5' })).status, 422, 'a part of a file is not offered');
  assert.equal((await put('machineA', small, 'hello', { 'content-range': 'bytes 0-4/5' })).status, 200);
  // No limit set: no invented one.
  await setting('artifacts.maxBytes', null);
  assert.equal((await create('machineA', run, { size: 1 })).status, 503);
  const unsent = (await rowOf(id)).id as string;
  assert.equal((await put('machineA', unsent, big)).status, 503);
  await setting('artifacts.maxBytes', MAX_BYTES);
  // The root unset is the same.
  await setting('artifacts.root', null);
  assert.equal((await create('machineA', run)).status, 503);
  await setting('artifacts.root', artifactsRoot);
});

const maskedCount = async (pattern: string) => Number((await sql`SELECT count(*)::int AS n FROM audit_log WHERE action = 'artifact.content' AND outcome = 'ok' AND details->>'reason' =${'secret_masked:' + pattern}`)[0]!.n);

test('a pattern match in a text artifact is masked and audited by the pattern; the artifact is kept and the checksum is that of the stored bytes (T12)', async () => {
  const { run } = await scenario();
  const leaking = `log line\ntoken ${FAKE_GITHUB_TOKEN}\n`;
  const masked = 'log line\ntoken [redacted]\n';
  const id = (await create('machineA', run, { size: leaking.length, checksum: sha(leaking) })).json.id as string;
  const before = await maskedCount('github_token');
  const stored = await put('machineA', id, leaking);
  assert.deepEqual([stored.status, stored.json.upload_state, stored.json.size], [200, 'confirmed', masked.length]);
  assert.ok(!stored.text.includes('ghp_'));
  assert.equal(await readFile(join(artifactsRoot, id), 'utf8'), masked, 'the masked text is stored, the secret is not');
  const row = await rowOf(id);
  assert.deepEqual([row.upload_state, row.checksum, Number(row.size)], ['confirmed', sha(masked), masked.length], 'the row describes the stored bytes');
  assert.equal(await maskedCount('github_token'), before + 1, 'audited with the pattern, never the text');
  assert.ok(!JSON.stringify(await sql`SELECT details FROM audit_log WHERE action = 'artifact.content' AND outcome = 'ok'`).includes('ghp_'));
  const read = await call('owner', 'GET', `/artifacts/${id}/content`);
  assert.deepEqual([read.text, read.headers.get('etag')], [masked, `"${sha(masked)}"`]);
  // The agreement: the retry of the same declared upload is the same row and the same bytes are accepted again, not a mismatch; other bytes are not.
  assert.equal((await put('machineA', id, leaking)).status, 200, 'the retry after a lost answer');
  assert.equal((await put('machineA', id, masked)).status, 422, 'the stored bytes are not the declared ones');
  const again = await create('machineA', run, { client_upload_id: row.client_upload_id, size: leaking.length, checksum: sha(leaking) });
  assert.deepEqual([again.status, again.json.id], [200, id], 'the repeat of the create call names the same row');
  assert.equal((await create('machineA', run, { client_upload_id: row.client_upload_id, size: masked.length, checksum: sha(masked) })).status, 409);
  assert.equal(await readFile(join(artifactsRoot, id), 'utf8'), masked);
  // Masking is one pass: bytes the worker already masked pass through unchanged, and the stored bytes of a second pass are the same.
  const clean = await create('machineA', run, { size: masked.length, checksum: sha(masked) });
  assert.equal((await put('machineA', clean.json.id, masked)).status, 200);
  assert.equal((await rowOf(clean.json.id)).checksum, sha(masked));
  // A known secret value held by the API is masked too, with no pattern to name it.
  const known = 'handshake-value-for-the-test';
  const known2 = await create('machineA', run, { size: known.length + 4, checksum: sha(`See ${known}`) });
  const maskingApi = createApiServer({ tokens: repo.tokens });
  registerArtifactHandlers(maskingApi, { repo, knownSecrets: () => [known] });
  const maskingBase = `http://127.0.0.1:${(await maskingApi.listen(0)).port}`;
  try {
    const res = await fetch(`${maskingBase}/artifacts/${known2.json.id}/content`, { method: 'PUT', headers: { authorization: `Bearer ${secrets.get('machineA')}`, 'x-factory-contract': String(CONTRACT_VERSION), 'content-type': 'application/octet-stream' }, body: Buffer.from(`See ${known}`) });
    assert.equal(res.status, 200, await res.text());
  } finally { await maskingApi.close(); }
  assert.equal(await readFile(join(artifactsRoot, known2.json.id), 'utf8'), 'See [redacted]');
  // The same text in a type that is not text (a free file) is stored as it is: only text artifacts are masked.
  const binary = (await create('machineA', run, { artifact_type: 'file', size: leaking.length, checksum: sha(leaking) })).json.id as string;
  assert.equal((await put('machineA', binary, leaking)).status, 200);
  // A secret in the metadata refuses the row.
  const named = await create('machineA', run, { metadata: { name: FAKE_GITHUB_TOKEN } });
  assert.deepEqual([named.status, named.json.code], [422, 'secret_detected']);
});

test('secret-canary over the artifact sinks: a secret in every text type and in a pattern shape is in no file, row, audit entry or answer, and the run is not blocked', async t => {
  const { run } = await scenario();
  const canaries = [FAKE_GITHUB_TOKEN, `sk-${'Qw3rTy7uIo9pAs1dFg5h'}`, `sk-proj-${'Ab3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5kL7mN9pQ'}`, `sk-${'Ab3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5kL7mN9pQrStU'}`, `password = ${'Zq9xZq9xZq9x'}`];
  const answers: string[] = [];
  const ids: string[] = [];
  await setting('artifacts.maxBytes', 1000); // these texts are above the 100 bytes of the other tests
  t.after(() => setting('artifacts.maxBytes', MAX_BYTES));
  for (const type of ['log', 'result', 'report', 'check_log']) {
    const text = `${type} output\n${canaries.join('\n')}\nend\n`;
    const created = await create('machineA', run, { artifact_type: type, size: text.length, checksum: sha(text) });
    ids.push(created.json.id);
    const stored = await put('machineA', created.json.id, text);
    assert.equal(stored.status, 200, `${type}: ${stored.text}`);
    answers.push(created.text, stored.text);
  }
  const files = (await Promise.all(ids.map(id => readFile(join(artifactsRoot, id), 'utf8')))).join('\n');
  const rows = JSON.stringify(await sql`SELECT * FROM task_artifacts WHERE run_id = ${run}`);
  const audit = JSON.stringify(await sql`SELECT details FROM audit_log WHERE action = 'artifact.content'`);
  const sinks = [files, rows, audit, answers.join('\n')].join('\n');
  for (const canary of canaries) assert.ok(!sinks.includes(canary), `${canary.slice(0, 6)}... is in a sink`);
  assert.ok(files.includes('[redacted]'), 'masked, not dropped');
  assert.ok(files.startsWith('log output\n'), 'the rest of the text is kept');
});

test('a retry is idempotent: the same upload is the same row, the same bytes are accepted again, a confirmed file never changes', async () => {
  const { run } = await scenario();
  const clientUploadId = randomUUID();
  const first = await create('machineA', run, { client_upload_id: clientUploadId });
  const again = await create('machineA', run, { client_upload_id: clientUploadId });
  assert.deepEqual([first.status, again.status, again.json.id], [201, 200, first.json.id]);
  const id = first.json.id as string;
  assert.equal((await sql`SELECT count(*)::int AS n FROM task_artifacts WHERE run_id = ${run}`)[0]!.n, 1);
  // The same id of the same run naming other bytes is not the same upload.
  const other = await create('machineA', run, { client_upload_id: clientUploadId, size: 3, checksum: sha('abc') });
  assert.deepEqual([other.status, other.json.code], [409, 'idempotency_conflict']);
  assert.equal((await create('machineA', run, { client_upload_id: clientUploadId, artifact_type: 'result' })).status, 409);

  assert.equal((await put('machineA', id, 'hello artifact\n')).status, 200);
  const confirmedAt = (await rowOf(id)).confirmed_at as Date;
  const names = await readdir(artifactsRoot);
  assert.equal((await put('machineA', id, 'hello artifact\n')).status, 200, 'the retry after a lost answer');
  const afterRetry = await call('machineA', 'POST', `/runs/${run}/artifacts`, { body: JSON.stringify({ artifact_type: 'log', size: 15, checksum: sha('hello artifact\n'), client_upload_id: clientUploadId, metadata: { name: 'stdout.log' } }), headers: { 'content-type': 'application/json' } });
  assert.deepEqual([afterRetry.status, afterRetry.json.upload_state], [200, 'confirmed'], 'a repeat after the upload names the confirmed row');
  assert.equal((await rowOf(id)).confirmed_at.getTime(), confirmedAt.getTime(), 'the confirmation did not move');
  assert.deepEqual(await readdir(artifactsRoot), names, 'no second file, no leftover temp file');
  // Other bytes for a confirmed artifact are refused and the file stays.
  assert.equal((await put('machineA', id, 'HELLO artifact\n')).status, 422);
  assert.equal(await readFile(join(artifactsRoot, id), 'utf8'), 'hello artifact\n');
  // Two copies of the same upload in flight leave one file and one confirmed row.
  const racing = (await create('machineA', run)).json.id as string;
  assert.deepEqual((await Promise.all([put('machineA', racing, 'hello artifact\n'), put('machineA', racing, 'hello artifact\n')])).map(answer => answer.status), [200, 200]);
  assert.equal((await rowOf(racing)).upload_state, 'confirmed');
});

test('the keys are the ones the retention sweep reads: it plans exactly the file the upload wrote, removes it, and a late retry meets a removed row', async () => {
  const { run } = await scenario({ taskStatus: 'ACCEPTED', runStatus: 'finished' });
  const log = (await create('machineA', run)).json.id as string;
  await put('machineA', log, 'hello artifact\n');
  const result = 'retained result';
  const kept = (await create('machineA', run, { artifact_type: 'result', size: result.length, checksum: sha(result) })).json.id as string;
  await put('machineA', kept, result);
  await setting('retention.logSeconds', DAY);
  await setting('retention.artifactSeconds', 7 * DAY);
  const soon = () => new Date(Date.now() + 2 * DAY * 1000);
  const plan = await planRetention({ repo, now: soon });
  const mine = plan.items.filter(item => item.kind !== 'execution_folder' && [log, kept].includes(item.ref));
  assert.deepEqual(mine.map(item => `${item.kind}:${item.ref}`), [`log:${log}`], 'the log is due, the result is inside its period');
  assert.deepEqual(plan.refused, [], 'no key of the upload route leads outside artifacts.root');
  assert.equal((mine[0] as { path: string }).path, join(artifactsRoot, log));
  const swept = await runRetention({ repo, now: soon }, { dryRun: false });
  assert.deepEqual(swept.problems, []);
  assert.equal(await exists(join(artifactsRoot, log)), false, 'the sweep removed the file the upload wrote');
  assert.equal(await exists(join(artifactsRoot, kept)), true);
  const row = await rowOf(log);
  assert.deepEqual([row.upload_state, row.storage_key, row.checksum], ['removed', log, sha('hello artifact\n')], 'the row stays with its key and checksum');
  assert.equal((await put('machineA', log, 'hello artifact\n')).json.upload_state, 'removed', 'a late retry does not bring the file back');
  assert.equal(await exists(join(artifactsRoot, log)), false);
  assert.equal((await call('owner', 'GET', `/artifacts/${log}/content`)).status, 404);
});

test('the worker\'s UploadResults sends the standard set to the routes; a repeat is idempotent', { timeout: 120_000 }, async t => {
  const world = await makeWorld(t);
  const { run, execution } = await scenario({ runStatus: 'finished' });
  const workerApi = createWorkerApi({ baseUrl: base, token: async () => secrets.get('machineA')! });
  const machine = world.machine({ api: workerApi });
  const folder = machine.deps.open(execution).folder;
  await folder.ensureDir();
  const files = { stdout: 'agent said hello\n', stderr: '', result: JSON.stringify({ ok: true }) };
  await writeFile(folder.outputPath('stdout'), files.stdout);
  await writeFile(folder.outputPath('stderr'), files.stderr);
  await writeFile(folder.resultPath, files.result);
  await machine.deps.ledger.register({
    executionId: execution, worktreePath: join(world.worktrees, execution), branch: `task/${execution}`, repoUrl: 'https://example.invalid/owner/repo.git',
    provider: 'claude', role: 'implement', runId: run, taskId: randomUUID(), baseline: { head: 'base-1', branch: null, porcelain: [], untracked: [] }, registeredAt: new Date().toISOString(),
  });
  const acts = createMachineActivities(machine.deps);
  const uploaded = await acts.UploadResults({ contractVersion: CONTRACT_VERSION, executionId: execution, fileHash: execution });
  assert.deepEqual(uploaded, { uploadedHash: execution });
  const rows = await sql`SELECT id, artifact_type, size::int AS size, checksum, upload_state, metadata->>'name' AS name FROM task_artifacts WHERE run_id = ${run} ORDER BY name`;
  assert.deepEqual(rows.map(row => [row.name, row.artifact_type, row.size, row.upload_state]), [['result.json', 'result', files.result.length, 'confirmed'], ['stderr.log', 'log', 0, 'confirmed'], ['stdout.log', 'log', files.stdout.length, 'confirmed']]);
  for (const row of rows) assert.equal(row.checksum, sha(row.name === 'stdout.log' ? files.stdout : row.name === 'stderr.log' ? files.stderr : files.result));
  assert.equal(await readFile(join(artifactsRoot, rows.find(row => row.name === 'stdout.log')!.id), 'utf8'), files.stdout, 'the bytes arrived as they were');
  // A retry of the same upload (the answer was lost): the same row comes back, no second row, no second file.
  const stdoutRow = rows.find(row => row.name === 'stdout.log')!;
  const again = await workerApi.uploadArtifact(run, {
    artifactType: 'log', bytes: Buffer.from(files.stdout), checksum: `sha256-${sha(files.stdout)}`, metadata: { name: 'stdout.log' },
    clientUploadId: stableId('upload', execution, 'stdout.log', `sha256-${sha(files.stdout)}`),
  });
  assert.equal(again, stdoutRow.id);
  assert.equal((await sql`SELECT count(*)::int AS n FROM task_artifacts WHERE run_id = ${run}`)[0]!.n, 3);
  // A restarted worker asks again: the stored answer comes back and the server is not asked.
  const restarted = createMachineActivities(world.machine({ api: workerApi }).deps);
  assert.deepEqual(await restarted.UploadResults({ contractVersion: CONTRACT_VERSION, executionId: execution, fileHash: execution }), uploaded);
  // One file by its hash: only that one is sent. A log with a token-shaped string is no longer refused: it is stored masked and the run goes on.
  const leak = `leak ${FAKE_GITHUB_TOKEN}\n`;
  await writeFile(folder.outputPath('stdout'), leak);
  const leaked = await acts.UploadResults({ contractVersion: CONTRACT_VERSION, executionId: execution, fileHash: sha(leak) }) as { uploadedHash: string };
  assert.equal(leaked.uploadedHash, `sha256-${sha(leak)}`);
  const leakRow = (await sql`SELECT id, checksum FROM task_artifacts WHERE run_id = ${run} AND upload_state = 'confirmed' AND checksum <> ${sha(files.stdout)} AND metadata->>'name' = 'stdout.log'`)[0]!;
  assert.equal(await readFile(join(artifactsRoot, leakRow.id), 'utf8'), 'leak [redacted]\n');
  assert.equal(leakRow.checksum, sha('leak [redacted]\n'));
  assert.equal((await sql`SELECT count(*)::int AS n FROM task_artifacts WHERE run_id = ${run} AND upload_state = 'confirmed'`)[0]!.n, 4);
  // A token the worker itself holds is cut out on the worker, before upload: the bytes the server receives already carry the mask.
  const held = 'plain-words-only-credential';
  await world.credentials.write('git:example.invalid', JSON.stringify({ username: 'u', secret: held }));
  const own = `agent printed ${held}\n`;
  await writeFile(folder.outputPath('stdout'), own);
  const printed = await acts.UploadResults({ contractVersion: CONTRACT_VERSION, executionId: execution, fileHash: sha(own) }) as { uploadedHash: string };
  assert.equal(printed.uploadedHash, `sha256-${sha('agent printed [redacted]\n')}`, 'the worker sent the masked bytes, so their checksum is the declared one');
  const ownRow = (await sql`SELECT id, metadata FROM task_artifacts WHERE run_id = ${run} AND checksum = ${sha('agent printed [redacted]\n')}`)[0]!;
  assert.equal(await readFile(join(artifactsRoot, ownRow.id), 'utf8'), 'agent printed [redacted]\n');
  assert.equal(ownRow.metadata.upload_declared, undefined, 'the API had nothing more to mask: the declared checksum is the stored one');
});
