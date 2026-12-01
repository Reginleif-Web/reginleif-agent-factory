// `raf factory owner token` (security.md "Secrets and rotation", recovery.md "The owner token was not seen"): the owner who lost the one-time
// token gets a new one from the server's own command. Proved on a disposable database with the real API and the command's own code
// (`provision.ts owner-token`): the old tokens are refused, the new one works, the audit row and the owner's notice are written once per
// reissue, and the secret is only in the command's one output line.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { registerAdminHandlers } from '../api/handlers/index.ts';
import { createApiServer } from '../api/server.ts';
import { readNotifyOrder } from '../control/notify-effect.ts';
import { CONTRACT_VERSION } from '../contracts/contract-version.ts';
import { migrate } from '../db/migrate.ts';
import { createRepo, type Repo } from '../db/repo/index.ts';
import { runProvision, type ProvisionDeps } from '../deploy/provision.ts';
import { createLogger } from '../lib/log.ts';
import { memoryCredentials } from '../worker/credentials.ts';
import { connectBench, databaseBench } from './database-bench.ts';

type Json = Record<string, any>;
const benchPromise = databaseBench(import.meta.url);

let admin: ReturnType<typeof connectBench>;
let apiClient: ReturnType<typeof postgres>;
let repo: Repo;
let server: { base: string; close: () => Promise<void> };
const logLines: string[] = [];
const files = new Map<string, string>();
const output = { out: [] as string[], err: [] as string[] };
const everyError: string[] = [];

const deps = (): ProvisionDeps => ({
	env: {}, openRepo: async () => ({ repo, close: async () => undefined }), credentials: () => memoryCredentials(),
	readText: async (path) => files.get(path.replaceAll('\\', '/')) ?? null, writeText: async (path, text) => { files.set(path.replaceAll('\\', '/'), text); },
	platform: 'win32', now: () => new Date('2031-05-06T07:08:09.000Z'),
	out: (line) => output.out.push(line), err: (text) => { output.err.push(text); everyError.push(text); },
});
const provision = async (args: string[]): Promise<{ code: number; value: Json }> => {
	output.out.length = 0; output.err.length = 0;
	const code = await runProvision(args, deps());
	return { code, value: output.out[0] === undefined ? {} : JSON.parse(output.out[0]) as Json };
};
const status = async (token: string): Promise<number> => (await fetch(`${server.base}/tokens`, { headers: { authorization: `Bearer ${token}`, 'X-Factory-Contract': String(CONTRACT_VERSION) } })).status;
const count = async (query: Promise<{ n: number }[]>) => (await query)[0]!.n;

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	admin = connectBench(bench.migratorUrl);
	// The API's own account (`af_api`): the rights it has are all the command needs, and a missing grant fails here.
	apiClient = postgres(bench.apiUrl, { max: 4 });
	repo = createRepo(drizzle(apiClient));
	const api = createApiServer({ tokens: repo.tokens, logger: createLogger({ sink: (line) => logLines.push(line) }) });
	registerAdminHandlers(api, { repo, queueGatewayEnabled: false, now: () => new Date() });
	server = { base: `http://127.0.0.1:${(await api.listen(0)).port}`, close: () => api.close() };
});
after(async () => { await server?.close(); await apiClient?.end(); await admin?.end(); });

describe('owner token reissue', () => {
	let installToken: string;
	let secondToken: string;
	let reissued: string;

	it('without an owner it is refused (no_owner) and writes nothing', async () => {
		const result = await provision(['owner-token', '--confirm-owner-name', 'Ada']);
		assert.equal(result.code, 4);
		assert.match(output.err.join(''), /no_owner/u);
		assert.equal(await count(admin`SELECT count(*)::int AS n FROM api_tokens`), 0);
		assert.equal(await count(admin`SELECT count(*)::int AS n FROM outbox_events`), 0);
	});

	it('revokes the owner tokens (the install one and a later one) and issues a new one that works', async () => {
		files.set('/owner-token/server/worker.json', JSON.stringify({ name: 'srv', platform: 'windows', credentials: { prefix: 'AF' } }));
		const first = await provision(['server', '--factory-root', '/owner-token/server', '--owner-name', 'Ada']);
		assert.equal(first.code, 0, output.err.join(''));
		installToken = first.value.owner.token;
		const made = await fetch(`${server.base}/tokens`, { method: 'POST', headers: { authorization: `Bearer ${installToken}`, 'content-type': 'application/json', 'X-Factory-Contract': String(CONTRACT_VERSION), 'idempotency-key': 'second-owner-token' }, body: JSON.stringify({ name: 'second', role: 'owner' }) });
		assert.equal(made.status, 201);
		secondToken = ((await made.json()) as Json).secret;
		assert.equal(await status(installToken), 200);
		assert.equal(await status(secondToken), 200);
		const workerTokens = await count(admin`SELECT count(*)::int AS n FROM api_tokens WHERE role = 'worker' AND revoked_at IS NULL`);

		const result = await provision(['owner-token', '--confirm-owner-name', 'Ada']);
		assert.equal(result.code, 0, output.err.join(''));
		reissued = result.value.token;
		assert.match(reissued, /^afk_[0-9a-f]{12}_/u);
		assert.equal(result.value.revoked, 2);
		assert.equal(await status(installToken), 401, 'the install token is refused');
		assert.equal(await status(secondToken), 401, 'the later owner token is refused');
		assert.equal(await status(reissued), 200, 'the new token works as the owner');
		assert.equal(await count(admin`SELECT count(*)::int AS n FROM api_tokens WHERE role = 'owner' AND revoked_at IS NULL`), 1, 'one live owner token');
		assert.equal(await count(admin`SELECT count(*)::int AS n FROM api_tokens WHERE role = 'worker' AND revoked_at IS NULL`), workerTokens, 'worker tokens are untouched');
	});

	it('the preview lists the live owner tokens (count and creation times) and changes nothing', async () => {
		const auditsBefore = await count(admin`SELECT count(*)::int AS n FROM audit_log`);
		const preview = await provision(['owner-token-preview']);
		assert.equal(preview.code, 0, output.err.join(''));
		assert.equal(preview.value.owner.name, 'Ada');
		assert.equal(preview.value.count, 1);
		assert.equal(preview.value.created.length, 1);
		assert.ok(!Number.isNaN(Date.parse(preview.value.created[0])));
		assert.ok(!output.out.join('').includes(reissued), 'no secret in the preview');
		assert.equal(await status(reissued), 200);
		assert.equal(await count(admin`SELECT count(*)::int AS n FROM audit_log`), auditsBefore);
	});

	it('a missing or wrong owner name is refused and no token is revoked, issued, audited or announced', async () => {
		const tokens = await count(admin`SELECT count(*)::int AS n FROM api_tokens`);
		const audits = await count(admin`SELECT count(*)::int AS n FROM audit_log`);
		const orders = await count(admin`SELECT count(*)::int AS n FROM outbox_events`);
		const missing = await provision(['owner-token']);
		assert.equal(missing.code, 2);
		assert.equal((await provision(['owner-token', '--confirm-owner-name', ''])).code, 2, 'an empty name is not a value');
		for (const typed of ['Bob', 'ada', 'Ada ', ' Ada', 'Ada Ada']) {
			const wrong = await provision(['owner-token', '--confirm-owner-name', typed]);
			assert.equal(wrong.code, 4, `"${typed}" must be refused`);
			assert.match(output.err.join(''), /confirmation_mismatch/u);
		}
		assert.equal(await status(reissued), 200, 'the live token still works');
		assert.equal(await count(admin`SELECT count(*)::int AS n FROM api_tokens`), tokens);
		assert.equal(await count(admin`SELECT count(*)::int AS n FROM audit_log`), audits);
		assert.equal(await count(admin`SELECT count(*)::int AS n FROM outbox_events`), orders);
	});

	it('writes one audit row and one owner notice order per reissue, none of them holding a secret', async () => {
		const audits = await admin<{ id: string; actor_id: string; details: Json }[]>`SELECT id::text, actor_id::text, details FROM audit_log WHERE action = 'owner.token_reissue'`;
		assert.equal(audits.length, 1);
		const outbox = await admin<{ kind: string; payload: Json }[]>`SELECT kind, payload FROM outbox_events WHERE payload->>'event' = 'owner_token_issued'`;
		assert.equal(outbox.length, 1);
		assert.equal(outbox[0]!.kind, 'notify');
		assert.equal(outbox[0]!.payload.dedup_key, `owner_token_issued:${audits[0]!.id}`);
		assert.equal(audits[0]!.details.revoked_token_ids.length, 2);
		// The relay accepts the order, and the database accepts the notice type it raises.
		const order = readNotifyOrder(outbox[0]!.payload);
		assert.equal(typeof order, 'object');
		await admin`INSERT INTO notifications (id, event_type, dedup_key, state, occurrences, first_raised_at, last_raised_at) VALUES (gen_random_uuid(), 'owner_token_issued', ${outbox[0]!.payload.dedup_key}, 'open', 1, now(), now())`;

		const again = await provision(['owner-token', '--confirm-owner-name', 'Ada']);
		assert.equal(again.code, 0);
		assert.equal(await count(admin`SELECT count(*)::int AS n FROM audit_log WHERE action = 'owner.token_reissue'`), 2);
		assert.equal(await count(admin`SELECT count(*)::int AS n FROM outbox_events WHERE payload->>'event' = 'owner_token_issued'`), 2);
		assert.equal(await status(reissued), 401, 'a second reissue revokes the first reissued token');
		reissued = again.value.token;
	});

	it('the secret is in the one output line only: not in logs, errors, files, audit, outbox or the tokens table', async () => {
		for (const secret of [installToken, secondToken, reissued]) {
			const bare = secret.replace(/^afk_[0-9a-f]+_/u, '');
			const everywhere = [
				logLines.join('\n'), everyError.join('\n'), [...files.values()].join('\n'),
				JSON.stringify(await admin`SELECT * FROM audit_log`), JSON.stringify(await admin`SELECT * FROM outbox_events`), JSON.stringify(await admin`SELECT * FROM api_tokens`),
			].join('\n');
			assert.ok(!everywhere.includes(secret) && !everywhere.includes(bare), 'a token secret leaked');
		}
	});
});
