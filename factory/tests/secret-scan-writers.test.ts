import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { createApiServer } from '../api/server.ts';
import { registerAllHandlers } from '../api/handlers/register-all.ts';
import { migrate } from '../db/migrate.ts';
import { createRepo, type Repo } from '../db/repo/index.ts';
import { SecretRefusedError } from '../lib/secret-scan.ts';
import { connectBench, databaseBench } from './database-bench.ts';
import { TEST_CALL_KEY } from './test-call-key.ts';

// history.md rule (b): "The same scan and the same list of patterns serve the registry and the audit." The scan is at the write
// layer of those two (db/repo/registry.ts, db/repo/audit.ts), so no handler can skip it, and the API answers 422 secret_detected.
const benchPromise = databaseBench(import.meta.url);
const owner = randomUUID();
let sql: ReturnType<typeof connectBench>, repo: Repo, api: ReturnType<typeof createApiServer>, base: string, ownerToken = '';

// Invented samples: a GitHub-shaped token and a credential assignment, built so that no real secret is in the source.
const SECRET = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
const ASSIGNMENT = `password = ${'Zq9x'.repeat(4)}`;

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	sql = connectBench(bench.migratorUrl);
	repo = createRepo(drizzle(sql));
	await sql`INSERT INTO owners (id, name, telegram_user_id) VALUES (${owner}, 'Bench owner', 43)`;
	const prefix = 'owner' + randomUUID().slice(0, 6), secret = randomUUID();
	await repo.tokens.create({ id: randomUUID(), role: 'owner', prefix, tokenHash: createHash('sha256').update(secret).digest('hex'), ownerId: owner } as never);
	ownerToken = `Bearer afk_${prefix}_${secret}`;
	await repo.settings.set('registry.enabled', true, owner);
	api = createApiServer({ tokens: repo.tokens, clock: () => new Date() });
	registerAllHandlers(api, repo, { callKey: TEST_CALL_KEY, now: () => new Date() });
	base = `http://127.0.0.1:${(await api.listen(0)).port}`;
});
after(async () => { await api?.close(); await sql?.end(); });

const count = async (table: string): Promise<number> => Number((await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n);
const record = (extra: Record<string, unknown> = {}) => ({
	id: randomUUID(), kind: 'decision', authority: 'owner', status: 'draft', scopeType: 'global', category: 'general', problem: 'Where the harbor lamps are kept',
	decision: 'Keep the lamps in the blue shed', reuse: 'standing', source: 'import', createdBy: {}, ...extra,
}) as never;

test('the audit refuses a secret in its details, whole, and names no text; ordinary details are written', async () => {
	const before = await count('audit_log');
	await assert.rejects(repo.audit.append({ id: randomUUID(), action: 'probe.write', outcome: 'ok', details: { note: 'ok', nested: [{ text: `token ${SECRET}` }] } }), (error: unknown) => {
		assert.ok(error instanceof SecretRefusedError);
		assert.equal((error as SecretRefusedError).pattern, 'github_token');
		assert.ok(!(error as Error).message.includes(SECRET), 'the refusal never repeats the text');
		return true;
	});
	await assert.rejects(repo.audit.append({ id: randomUUID(), action: 'probe.write', outcome: 'ok', details: { [ASSIGNMENT]: 1 } }), SecretRefusedError, 'a key is free text too');
	assert.equal(await count('audit_log'), before, 'nothing was written');
	await repo.audit.append({ id: randomUUID(), action: 'probe.write', outcome: 'ok', details: { reason: 'secret_detected', pattern: 'github_token' } });
	assert.equal(await count('audit_log'), before + 1);
});

test('every registry writer refuses a secret in its free text and writes nothing', async () => {
	const counts = async () => ({ records: await count('registry_records'), regulations: await count('regulation_versions'), inquiries: await count('registry_inquiries') });
	const start = await counts();
	await assert.rejects(repo.registry.records.create(record({ decision: `use ${SECRET}` })), SecretRefusedError);
	await assert.rejects(repo.registry.records.create(record({ evidence: { quote: ASSIGNMENT } })), SecretRefusedError, 'json columns are scanned');
	await assert.rejects(repo.registry.records.create(record({ tags: ['fine', ASSIGNMENT] })), SecretRefusedError, 'array columns are scanned');
	await assert.rejects(repo.registry.records.createImportedIfAbsent(record({ grounds: SECRET })), SecretRefusedError);
	await assert.rejects(repo.registry.regulations.create({ id: randomUUID(), status: 'draft', clauses: [{ text: SECRET }], clausesBytes: 10, proposedBy: { type: 'test' } } as never), SecretRefusedError);
	await assert.rejects(repo.registry.inquiries.create({ id: randomUUID(), problem: ASSIGNMENT, category: 'general', reuseIntent: 'once' } as never), SecretRefusedError);
	assert.deepEqual(await counts(), start);

	const kept = await repo.registry.records.create(record());
	await assert.rejects(repo.registry.records.updateContent(kept.id, { decision: SECRET }), SecretRefusedError, 'an update is a write too');
	assert.equal((await repo.registry.records.get(kept.id))?.decision, 'Keep the lamps in the blue shed');
	const inquiry = await repo.registry.inquiries.create({ id: randomUUID(), problem: 'ordinary', category: 'general', reuseIntent: 'once' } as never);
	await assert.rejects(repo.registry.inquiries.registerPoll(inquiry.id, { pollQuestion: 'Which one?', pollOptions: [SECRET], pollRegisteredAt: new Date() } as never), SecretRefusedError);
	assert.equal((await repo.registry.inquiries.get(inquiry.id))?.pollRegisteredAt, null);
});

test('the API answers a secret in a registry write with 422 secret_detected and leaves no row', async () => {
	const before = await count('registry_records');
	const res = await fetch(`${base}/registry/records`, {
		method: 'POST',
		headers: { authorization: ownerToken, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
		body: JSON.stringify({ kind: 'decision', scope_type: 'global', category: 'general', problem: 'Where the keys are kept', decision: `the key is ${SECRET}`, reuse: 'standing' }),
	});
	const text = await res.text();
	assert.equal(res.status, 422, text);
	assert.equal(JSON.parse(text).code, 'secret_detected');
	assert.ok(!text.includes(SECRET), 'the answer names no text');
	assert.equal(await count('registry_records'), before);
});
