import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from '../db/migrate.ts';
import { createRepo, type Repo } from '../db/repo/index.ts';
import { createApiServer } from '../api/server.ts';
import { registerAdminHandlers } from '../api/handlers/index.ts';
import { CONTRACT_VERSION } from '../contracts/contract-version.ts';
import { connectBench, databaseBench } from './database-bench.ts';

// T26 / D28: the one-machine rule holds in the write itself, so concurrent registrations of two tokens cannot bind two machines.
const benchPromise = databaseBench(import.meta.url);
let client: ReturnType<typeof connectBench>;
let repo: Repo;
let base: string;
let stop: () => Promise<void>;

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const workerToken = async (workerId: string) => {
  const prefix = randomBytes(6).toString('hex');
  const secret = randomBytes(24).toString('base64url');
  await repo.tokens.create({ id: randomUUID(), name: 'worker', role: 'worker', prefix, tokenHash: sha(secret), workerId });
  return `Bearer afk_${prefix}_${secret}`;
};
const register = async (authorization: string, machine: string) => {
  const result = await fetch(base + '/workers/register', {
    method: 'POST', headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ machine_id: machine, name: machine, platform: 'linux', capabilities: {}, version: '1.0.0', contract_version: CONTRACT_VERSION }),
  });
  return { status: result.status, json: await result.json() as Record<string, any> };
};

before(async () => {
  const bench = await benchPromise;
  await migrate({ url: bench.migratorUrl });
  client = connectBench(bench.migratorUrl);
  repo = createRepo(drizzle(client));
  const api = createApiServer({ tokens: repo.tokens });
  registerAdminHandlers(api, { repo, queueGatewayEnabled: false });
  base = `http://127.0.0.1:${(await api.listen(0)).port}`;
  stop = () => api.close();
});

after(async () => {
  await stop?.();
  await client?.end();
});

test('concurrent registrations of different tokens bind exactly one machine', async () => {
  for (let round = 0; round < 5; round++) {
    // Earlier rounds' rows stay (the database is disposable); only their machine binding is cleared.
    await client`UPDATE workers SET machine_id = NULL`;
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of ids) await client`INSERT INTO workers (id, name, platform, status, concurrency_limit) VALUES (${id}, ${'w-' + id}, 'linux', 'online', 1)`;
    const tokens = await Promise.all(ids.map(workerToken));
    const results = await Promise.all(tokens.map((token, index) => register(token, `machine-${round}-${index}`)));
    assert.equal(results.filter(r => r.status === 200).length, 1, JSON.stringify(results));
    assert.deepEqual(results.filter(r => r.status !== 200).map(r => [r.status, r.json.code]), [[409, 'queue_isolation_required'], [409, 'queue_isolation_required']]);
    assert.equal((await client`SELECT count(*)::int AS n FROM workers WHERE machine_id IS NOT NULL AND id = ANY(${ids})`)[0]!.n, 1);
  }
});

test('the register answer carries the server contract range, and an outdated worker is told so', async () => {
  await client`UPDATE workers SET machine_id = NULL`;
  const id = randomUUID();
  await client`INSERT INTO workers (id, name, platform, status, concurrency_limit) VALUES (${id}, 'range', 'linux', 'online', 1)`;
  const token = await workerToken(id);
  const answer = await register(token, 'machine-range');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json.contract_range, { min: String(Math.max(1, CONTRACT_VERSION - 1)), max: String(CONTRACT_VERSION) });
  assert.equal(answer.json.status, 'online');
  const old = await fetch(base + '/workers/register', {
    method: 'POST', headers: { authorization: token, 'content-type': 'application/json' },
    body: JSON.stringify({ machine_id: 'machine-range', name: 'range', platform: 'linux', capabilities: {}, version: '1.0.0', contract_version: CONTRACT_VERSION + 5 }),
  });
  assert.equal(old.status, 200);
  const body = await old.json() as Record<string, any>;
  assert.equal(body.status, 'outdated');
  assert.deepEqual(body.contract_range, answer.json.contract_range);
});
