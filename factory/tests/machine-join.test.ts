// Who creates the first owner and the machine rows, and how a new machine proves it belongs (owner's decision of 1 Dec; api.md "Joining a
// machine", deployment.md "Setting up the server and joining machines"). The whole flow on a disposable database, with the real API and the
// two commands' own code, over fakes of the only two things outside the process: the credential store and the machine's files.
//   a new server gives the owner a token and registers its own worker; `machine add` gives a code; `join` registers the second machine, which
//   gets its token and sends a heartbeat; a used, expired or wrong code is refused; a bound worker cannot be registered again by another
//   machine; no secret is in a log, in the audit or in the database.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { registerAdminHandlers } from '../api/handlers/index.ts';
import { hashJoinCode, JOIN_CODE_PREFIX, JOIN_CODE_TTL_SECONDS } from '../api/provisioning.ts';
import { createApiServer } from '../api/server.ts';
import { CONTRACT_VERSION } from '../contracts/contract-version.ts';
import { migrate } from '../db/migrate.ts';
import { createRepo, type Repo } from '../db/repo/index.ts';
import { runJoin, type JoinDeps } from '../deploy/join.ts';
import { issueCa, issueWorker, WORKER_URI_PREFIX as CERTS_PREFIX } from '../deploy/proxy/certs.ts';
import { ownerTokenFlagOf } from '../deploy/process-contract.ts';
import { runProvision, type ProvisionDeps } from '../deploy/provision.ts';
import { createLogger } from '../lib/log.ts';
import { WORKER_URI_PREFIX, workerCertificateId } from '../worker/certificate-id.ts';
import { CREDENTIAL_API_TOKEN, CREDENTIAL_CERTIFICATE, CREDENTIAL_OWNER_TOKEN, memoryCredentials, type ErasableCredentialStore, type WritableCredentialStore } from '../worker/credentials.ts';
import { connectBench, databaseBench } from './database-bench.ts';

type Json = Record<string, any>;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const benchPromise = databaseBench(import.meta.url);

let admin: ReturnType<typeof connectBench>;
let apiClient: ReturnType<typeof postgres>;
let repo: Repo;
let alone: { base: string; close: () => Promise<void> };
let gateway: { base: string; close: () => Promise<void> };
// The handlers' clock: a code's hour is measured on it, so the expiry tests move it instead of waiting.
let clock = new Date('2031-05-06T07:08:09.000Z');
const logLines: string[] = [];
const secrets: string[] = [];
const keep = (...values: (string | null | undefined)[]) => { for (const value of values) if (value) secrets.push(value, value.replace(/^afk_[0-9a-f]+_/u, '')); };

const ca = issueCa();
const certificate = (id: string) => issueWorker(ca, id).certPem;
const ROOT = (name: string) => resolve('/machine-join', name);

const workerJson = (name: string, machineId: string, baseUrl: string, tls: boolean): string => JSON.stringify({
	machineId, name, platform: 'windows', api: { baseUrl }, temporal: { address: 'proxy.invalid:7234', tls: tls ? { caFile: ROOT('ca.crt') } : null },
	credentials: { prefix: 'AF' }, rafHomes: [ROOT('raf')], worktreesRoot: ROOT('worktrees'),
	repositories: [{ url: 'https://example.invalid/r.git', path: ROOT('repo'), remotes: {} }],
});

const files = new Map<string, string>();
const output = { out: [] as string[], err: [] as string[] };
// Everything either command wrote to standard error over the whole file: one of the sinks the last test searches for secrets.
const everyError: string[] = [];
const provisionDeps = (store: ErasableCredentialStore): ProvisionDeps => ({
	env: {}, openRepo: async () => ({ repo, close: async () => undefined }), credentials: () => store,
	readText: async (path) => files.get(path.replaceAll('\\', '/')) ?? null, writeText: async (path, text) => { files.set(path.replaceAll('\\', '/'), text); },
	platform: 'win32', now: () => clock,
	out: (line) => output.out.push(line), err: (text) => { output.err.push(text); everyError.push(text); },
});
const provision = async (store: ErasableCredentialStore, args: string[]): Promise<{ code: number; value: Json }> => {
	output.out.length = 0; output.err.length = 0;
	const code = await runProvision(args, provisionDeps(store));
	const value = output.out[0] === undefined ? {} : JSON.parse(output.out[0]) as Json;
	return { code, value };
};
const join = async (store: WritableCredentialStore, root: string, joinCode: string): Promise<{ code: number; value: Json; err: string }> => {
	const out: string[] = []; const err: string[] = [];
	const deps: JoinDeps = {
		readText: async (path) => files.get(path.replaceAll('\\', '/')) ?? null, readCode: async () => `${joinCode}\n`, credentials: () => store,
		fetch, version: 'test-release', out: (line) => out.push(line), err: (text) => { err.push(text); everyError.push(text); },
	};
	const code = await runJoin(['--factory-root', root], deps);
	return { code, value: out[0] === undefined ? {} : JSON.parse(out[0]) as Json, err: err.join('') };
};
const call = async (base: string, method: string, path: string, token: string | null, body?: unknown): Promise<{ status: number; json: Json }> => {
	const headers: Record<string, string> = { 'content-type': 'application/json', 'X-Factory-Contract': String(CONTRACT_VERSION) };
	if (token !== null) headers.authorization = `Bearer ${token}`;
	const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	const text = await response.text();
	return { status: response.status, json: text === '' ? {} : JSON.parse(text) as Json };
};
const registerBody = (machine: string, name = machine) => ({ machine_id: machine, name, platform: 'windows', capabilities: {}, version: 'v', contract_version: CONTRACT_VERSION });
const joinBody = (code: string, name: string, machine: string, extra: Json = {}) => ({ code, ...registerBody(machine, name), ...extra });
const rowOf = async (name: string) => (await admin<{ id: string; machine_id: string | null; status: string; certificate_id: string | null; join_code_used_at: Date | null }[]>`SELECT id, machine_id, status, certificate_id, join_code_used_at FROM workers WHERE name = ${name}`)[0]!;

const serve = async (queueGatewayEnabled: boolean) => {
	const api = createApiServer({ tokens: repo.tokens, logger: createLogger({ sink: (line) => logLines.push(line) }) });
	registerAdminHandlers(api, { repo, queueGatewayEnabled, now: () => clock });
	const base = `http://127.0.0.1:${(await api.listen(0)).port}`;
	return { base, close: () => api.close() };
};

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	admin = connectBench(bench.migratorUrl);
	// The API's own account (`af_api`): the rights it has are all the provisioning needs, and a missing grant fails here.
	apiClient = postgres(bench.apiUrl, { max: 4 });
	repo = createRepo(drizzle(apiClient));
	alone = await serve(false);
	gateway = await serve(true);
});
after(async () => { await alone?.close(); await gateway?.close(); await apiClient?.end(); await admin?.end(); });

describe('the first owner and the server machine', () => {
	const serverStore = memoryCredentials({ [CREDENTIAL_CERTIFICATE]: certificate('srv-cert') });
	let ownerToken: string;
	let serverWorker: string;

	before(() => { files.set(`${ROOT('server')}/worker.json`.replaceAll('\\', '/'), workerJson('srv', 'srv-machine', alone.base, true)); });

	it('a new server gives the owner a token and registers its own worker, with its certificate id, and the worker token goes to the store only', async () => {
		const result = await provision(serverStore, ['server', '--factory-root', ROOT('server'), '--owner-name', 'Ada', '--telegram-user-id', '4242']);
		assert.equal(result.code, 0, output.err.join(''));
		assert.match(result.value.owner.token, /^afk_[0-9a-f]{12}_/u);
		assert.equal(result.value.owner.created, true);
		assert.equal(result.value.worker.created, true);
		assert.equal(result.value.worker.tokenStored, true);
		assert.equal(result.value.worker.certificateId, 'srv-cert');
		ownerToken = result.value.owner.token;
		const workerToken = await serverStore.read(CREDENTIAL_API_TOKEN);
		assert.match(workerToken ?? '', /^afk_[0-9a-f]{12}_/u);
		keep(ownerToken, workerToken);
		assert.ok(!output.out.join('').includes(workerToken!), 'the worker token is not in the command output');
		// The owner: the row, its Telegram id, one owner token that authenticates as owner.
		const owner = (await admin<{ id: string; name: string; telegram_user_id: string }[]>`SELECT id, name, telegram_user_id::text FROM owners`)[0]!;
		assert.deepEqual([owner.name, owner.telegram_user_id], ['Ada', '4242']);
		const listed = await call(alone.base, 'GET', '/workers', ownerToken);
		assert.equal(listed.status, 200);
		const row = (listed.json.items as Json[]).find((worker) => worker.name === 'srv')!;
		serverWorker = row.id;
		assert.deepEqual([row.status, row.machine_id, row.certificate_id], ['offline', null, 'srv-cert']);
		assert.ok(!('join_code_hash' in row) && !('join_created_by' in row), 'the join code hash is not shown');
		assert.equal((await call(alone.base, 'GET', '/tokens', ownerToken)).status, 200, 'the owner token has the owner role');
	});

	it('the local worker registers with its token (binding the machine) and sends a heartbeat', async () => {
		const token = (await serverStore.read(CREDENTIAL_API_TOKEN))!;
		const registered = await call(alone.base, 'POST', '/workers/register', token, registerBody('srv-machine', 'srv'));
		assert.equal(registered.status, 200, JSON.stringify(registered.json));
		assert.equal(registered.json.worker_id, serverWorker);
		const beat = await call(alone.base, 'POST', `/workers/${serverWorker}/heartbeat`, token, { run_ids: [] });
		assert.equal(beat.status, 200);
		assert.equal((await rowOf('srv')).machine_id, 'srv-machine');
	});

	it('repeating the setup creates no second owner, row or token', async () => {
		const before = (await admin`SELECT (SELECT count(*) FROM owners)::int AS owners, (SELECT count(*) FROM workers)::int AS workers, (SELECT count(*) FROM api_tokens)::int AS tokens`)[0]!;
		const result = await provision(serverStore, ['server', '--factory-root', ROOT('server'), '--owner-name', 'Ada', '--telegram-user-id', '4242']);
		assert.equal(result.code, 0, output.err.join(''));
		assert.deepEqual([result.value.owner.created, result.value.owner.token, result.value.worker.created, result.value.worker.tokenStored], [false, null, false, true]);
		assert.deepEqual((await admin`SELECT (SELECT count(*) FROM owners)::int AS owners, (SELECT count(*) FROM workers)::int AS workers, (SELECT count(*) FROM api_tokens)::int AS tokens`)[0], before);
	});

	it('a default owner name (the account name) never makes a second owner on a server that has one, but makes the first one on a new server', async () => {
		const count = async () => (await admin`SELECT count(*)::int AS n FROM owners`)[0]!.n;
		const owners = await count();
		const result = await provision(serverStore, ['server', '--factory-root', ROOT('server'), '--default-owner-name', 'account-name']);
		assert.equal(result.code, 0, output.err.join(''));
		assert.deepEqual([result.value.owner.name, result.value.owner.created, result.value.owner.token], ['Ada', false, null]);
		assert.equal(await count(), owners);
		assert.equal((await provision(serverStore, ['server', '--factory-root', ROOT('server')])).code, 2, 'one of the two name flags is required');
		assert.equal((await provision(serverStore, ['server', '--factory-root', ROOT('server'), '--owner-name', 'A', '--default-owner-name', 'B'])).code, 2);
	});

	it('a store that lost the worker token gets another token on the same row, and no second row', async () => {
		const fresh = memoryCredentials({ [CREDENTIAL_CERTIFICATE]: certificate('srv-cert') });
		const result = await provision(fresh, ['server', '--factory-root', ROOT('server'), '--owner-name', 'Ada']);
		assert.equal(result.code, 0, output.err.join(''));
		assert.equal(result.value.worker.id, serverWorker);
		assert.equal(result.value.worker.created, false);
		assert.match((await fresh.read(CREDENTIAL_API_TOKEN)) ?? '', /^afk_/u);
		assert.equal((await admin`SELECT count(*)::int AS n FROM workers WHERE name = 'srv'`)[0]!.n, 1);
	});

	it('a bad owner name or a taken Telegram id is refused and writes nothing', async () => {
		const owners = async () => (await admin`SELECT count(*)::int AS n FROM owners`)[0]!.n;
		const count = await owners();
		assert.equal((await provision(serverStore, ['server', '--factory-root', ROOT('server'), '--owner-name', '../x'])).code, 4);
		assert.equal((await provision(serverStore, ['server', '--factory-root', ROOT('server'), '--owner-name', 'Bo', '--telegram-user-id', '4242'])).code, 4);
		assert.match(output.err.join(''), /owner_telegram_conflict/u);
		assert.equal(await owners(), count);
	});

	it('a database that is not reachable is exit 3 with nothing written', async () => {
		const deps = { ...provisionDeps(serverStore), openRepo: async () => { throw new Error('connection refused'); } };
		output.err.length = 0;
		assert.equal(await runProvision(['server', '--factory-root', ROOT('server'), '--owner-name', 'Ada'], deps), 3);
		assert.match(output.err.join(''), /not reachable/u);
	});

	// The owner token is the only secret printed, and only at creation; the later steps run as the same owner.
	it('machine add: a worker row with no machine, disabled, and a code shown once, stored as a hash', async () => {
		const result = await provision(serverStore, ['machine-add', '--name', 'laptop']);
		assert.equal(result.code, 0, output.err.join(''));
		const code = result.value.code as string;
		keep(code);
		assert.match(code, new RegExp(`^${JOIN_CODE_PREFIX}`, 'u'));
		assert.equal(new Date(result.value.expiresAt).getTime() - clock.getTime(), JOIN_CODE_TTL_SECONDS * 1000, 'one hour');
		const row = (await admin<{ machine_id: string | null; status: string; join_code_hash: string; join_code_expires_at: Date; created_by: string }[]>`
			SELECT machine_id, status, join_code_hash, join_code_expires_at, join_created_by::text AS created_by FROM workers WHERE name = 'laptop'`)[0]!;
		assert.deepEqual([row.machine_id, row.status, row.join_code_hash], [null, 'disabled', sha(code)]);
		assert.equal(row.join_code_hash, hashJoinCode(code));
		const owner = (await admin<{ id: string }[]>`SELECT id::text FROM owners`)[0]!;
		assert.equal(row.created_by, owner.id);
		const shown = await call(alone.base, 'GET', '/workers', ownerToken);
		const listed = (shown.json.items as Json[]).find((worker) => worker.name === 'laptop')!;
		assert.deepEqual([listed.status, listed.machine_id, typeof listed.join_code_expires_at, listed.join_code_used_at], ['disabled', null, 'string', null]);
		assert.ok(!JSON.stringify(shown.json).includes(code) && !JSON.stringify(shown.json).includes(sha(code)));
	});

	it('machine add without an owner is refused', async () => {
		await admin`UPDATE owners SET disabled_at = now()`;
		try { assert.equal((await provision(serverStore, ['machine-add', '--name', 'ghost'])).code, 4); assert.match(output.err.join(''), /no_owner/u); }
		finally { await admin`UPDATE owners SET disabled_at = NULL`; }
		assert.equal((await admin`SELECT count(*)::int AS n FROM workers WHERE name = 'ghost'`)[0]!.n, 0);
	});

	it('machine add of the same name gives the same row a new code, and the old code stops working; a name that has joined is refused', async () => {
		const first = await provision(serverStore, ['machine-add', '--name', 'desk']);
		const second = await provision(serverStore, ['machine-add', '--name', 'desk']);
		keep(first.value.code, second.value.code);
		assert.equal(first.value.workerId, second.value.workerId);
		assert.equal(second.value.created, false);
		assert.equal((await call(gateway.base, 'POST', '/workers/join', null, joinBody(first.value.code, 'desk', 'desk-machine'))).status, 401, 'the replaced code');
		assert.equal((await call(gateway.base, 'POST', '/workers/join', null, joinBody(second.value.code, 'desk', 'desk-machine'))).status, 201);
		const again = await provision(serverStore, ['machine-add', '--name', 'desk']);
		assert.equal(again.code, 4);
		assert.match(output.err.join(''), /machine_exists/u);
		assert.equal((await provision(serverStore, ['machine-add', '--name', 'srv'])).code, 4, 'the name of the server worker');
	});

	it('the join: the second machine gets its token, is bound with its certificate id, and sends a heartbeat', async () => {
		const code = (await provision(serverStore, ['machine-add', '--name', 'laptop'])).value.code as string;
		keep(code);
		files.set(`${ROOT('laptop')}/worker.json`.replaceAll('\\', '/'), workerJson('laptop', 'laptop-machine', gateway.base, true));
		const store = memoryCredentials({ [CREDENTIAL_CERTIFICATE]: certificate('laptop-cert') });
		const result = await join(store, ROOT('laptop'), code);
		assert.equal(result.code, 0, result.err);
		assert.deepEqual([result.value.joined, result.value.status, result.value.certificateId], [true, 'online', 'laptop-cert']);
		const token = await store.read(CREDENTIAL_API_TOKEN);
		keep(token);
		assert.match(token ?? '', /^afk_[0-9a-f]{12}_/u);
		assert.ok(!JSON.stringify(result.value).includes(token!), 'the token is not printed');
		const row = await rowOf('laptop');
		assert.deepEqual([row.machine_id, row.status, row.certificate_id], ['laptop-machine', 'online', 'laptop-cert']);
		assert.notEqual(row.join_code_used_at, null);
		const beat = await call(gateway.base, 'POST', `/workers/${row.id}/heartbeat`, token, { run_ids: [] });
		assert.equal(beat.status, 200, JSON.stringify(beat.json));
		// The worker's own registration afterwards is the same machine: it is accepted and changes nothing about the binding.
		assert.equal((await call(gateway.base, 'POST', '/workers/register', token, registerBody('laptop-machine', 'laptop'))).status, 200);
		const issued = (await admin<{ role: string; worker_id: string; created_by: string }[]>`SELECT role, worker_id::text, created_by::text FROM api_tokens WHERE worker_id = ${row.id}`);
		assert.equal(issued.length, 1);
		assert.deepEqual([issued[0]!.role, issued[0]!.worker_id], ['worker', row.id]);
		// Repeating the join on this machine does not call the server and keeps the one token.
		const repeat = await join(store, ROOT('laptop'), code);
		assert.deepEqual([repeat.code, repeat.value.alreadyJoined], [0, true]);
		assert.equal((await admin`SELECT count(*)::int AS n FROM api_tokens WHERE worker_id = ${row.id}`)[0]!.n, 1);
	});

	it('a second register of a bound worker by another machine is refused, and a join code of a bound worker does not exist', async () => {
		const token = (await serverStore.read(CREDENTIAL_API_TOKEN))!;
		const refused = await call(alone.base, 'POST', '/workers/register', token, registerBody('other-machine', 'srv'));
		assert.deepEqual([refused.status, refused.json.code], [409, 'machine_mismatch']);
		assert.equal((await rowOf('srv')).machine_id, 'srv-machine');
		// Even a code that somehow stayed on a bound row is not usable: the consuming write also needs the worker to be unbound.
		await admin`UPDATE workers SET join_code_hash = ${sha('afj_planted-code-of-a-bound-worker')}, join_code_expires_at = ${new Date(clock.getTime() + 60_000)}, join_code_used_at = NULL WHERE name = 'srv'`;
		assert.equal((await call(gateway.base, 'POST', '/workers/join', null, joinBody('afj_planted-code-of-a-bound-worker', 'intruder', 'intruder'))).status, 401);
		assert.equal((await rowOf('srv')).machine_id, 'srv-machine');
	});
});

describe('a code that is not good', () => {
	const newCode = async (name: string): Promise<string> => {
		const result = await provision(memoryCredentials(), ['machine-add', '--name', name]);
		assert.equal(result.code, 0, output.err.join(''));
		keep(result.value.code);
		return result.value.code as string;
	};
	const refusedAsUnauthenticated = (response: { status: number; json: Json }) => assert.deepEqual([response.status, response.json.code], [401, 'unauthenticated']);
	// A machine that is ready to join: its own `worker.json` (no certificate setting) and an empty store.
	before(() => { files.set(`${ROOT('ready')}/worker.json`.replaceAll('\\', '/'), workerJson('ready', 'ready-machine', gateway.base, false)); });

	it('a used code is refused, and so are a wrong one and an empty-looking one, all with the same answer', async () => {
		const code = await newCode('used-once');
		assert.equal((await call(gateway.base, 'POST', '/workers/join', null, joinBody(code, 'used-once', 'used-once-machine'))).status, 201);
		refusedAsUnauthenticated(await call(gateway.base, 'POST', '/workers/join', null, joinBody(code, 'used-once', 'used-once-machine')));
		refusedAsUnauthenticated(await call(gateway.base, 'POST', '/workers/join', null, joinBody(`${JOIN_CODE_PREFIX}not-a-code-of-this-server`, 'wrong', 'wrong-machine')));
		const second = await join(memoryCredentials(), ROOT('ready'), code);
		assert.equal(second.code, 5);
		assert.match(second.err, /wrong, already used or expired/u);
		assert.ok(!second.err.includes(code));
		assert.equal((await rowOf('used-once')).machine_id, 'used-once-machine');
		assert.equal((await admin`SELECT count(*)::int AS n FROM api_tokens t JOIN workers w ON w.id = t.worker_id WHERE w.name = 'used-once'`)[0]!.n, 1, 'one token, from the first join only');
	});

	// The check is three conditions of one write (unused, unexpired, unbound); each one alone must refuse, whatever the others say.
	it('a code that is marked used is refused even on a row that has no machine, and an expired one even when unused', async () => {
		const code = await newCode('marked');
		await admin`UPDATE workers SET join_code_used_at = ${new Date(clock.getTime() - 1000)} WHERE name = 'marked'`;
		refusedAsUnauthenticated(await call(gateway.base, 'POST', '/workers/join', null, joinBody(code, 'marked', 'marked-machine')));
		await admin`UPDATE workers SET join_code_used_at = NULL, join_code_expires_at = ${new Date(clock.getTime() - 1000)} WHERE name = 'marked'`;
		refusedAsUnauthenticated(await call(gateway.base, 'POST', '/workers/join', null, joinBody(code, 'marked', 'marked-machine')));
		await admin`UPDATE workers SET join_code_expires_at = ${new Date(clock.getTime() + 60_000)} WHERE name = 'marked'`;
		assert.equal((await call(gateway.base, 'POST', '/workers/join', null, joinBody(code, 'marked', 'marked-machine'))).status, 201, 'with all three conditions met it works');
	});

	it('the hour is exact: a code works up to its last millisecond and not at its end', async () => {
		const early = await newCode('hour-early');
		const late = await newCode('hour-late');
		const issuedAt = clock;
		try {
			clock = new Date(issuedAt.getTime() + JOIN_CODE_TTL_SECONDS * 1000 - 1);
			assert.equal((await call(gateway.base, 'POST', '/workers/join', null, joinBody(early, 'hour-early', 'hour-early-machine'))).status, 201);
			clock = new Date(issuedAt.getTime() + JOIN_CODE_TTL_SECONDS * 1000);
			refusedAsUnauthenticated(await call(gateway.base, 'POST', '/workers/join', null, joinBody(late, 'hour-late', 'hour-late-machine')));
			clock = new Date(issuedAt.getTime() + 24 * 3600 * 1000);
			refusedAsUnauthenticated(await call(gateway.base, 'POST', '/workers/join', null, joinBody(late, 'hour-late', 'hour-late-machine')));
		} finally { clock = issuedAt; }
		assert.equal((await rowOf('hour-late')).machine_id, null);
		assert.equal((await rowOf('hour-late')).join_code_used_at, null, 'a refused expired code is not marked used');
	});

	it('concurrent joins with one code bind exactly one machine', async () => {
		const code = await newCode('race');
		const answers = await Promise.all(Array.from({ length: 6 }, (_, index) => call(gateway.base, 'POST', '/workers/join', null, joinBody(code, 'race', `race-machine-${index}`))));
		assert.equal(answers.filter((answer) => answer.status === 201).length, 1, JSON.stringify(answers.map((answer) => answer.status)));
		assert.ok(answers.filter((answer) => answer.status !== 201).every((answer) => answer.status === 401 || answer.status === 409), JSON.stringify(answers.map((answer) => answer.status)));
		assert.equal((await admin`SELECT count(*)::int AS n FROM api_tokens t JOIN workers w ON w.id = t.worker_id WHERE w.name = 'race'`)[0]!.n, 1);
	});

	it('a join the one-machine rule refuses leaves the code usable: it works on a server that declared the queue gateway', async () => {
		const code = await newCode('isolated');
		const refused = await call(alone.base, 'POST', '/workers/join', null, joinBody(code, 'isolated', 'isolated-machine'));
		assert.deepEqual([refused.status, refused.json.code], [409, 'queue_isolation_required']);
		assert.equal((await rowOf('isolated')).join_code_used_at, null);
		assert.equal((await admin`SELECT count(*)::int AS n FROM api_tokens t JOIN workers w ON w.id = t.worker_id WHERE w.name = 'isolated'`)[0]!.n, 0, 'no token from the refused join');
		assert.equal((await call(gateway.base, 'POST', '/workers/join', null, joinBody(code, 'isolated', 'isolated-machine'))).status, 201);
	});

	it('a machine id or a certificate that another worker holds is refused, and the code stays usable', async () => {
		const code = await newCode('clash');
		const machine = await call(gateway.base, 'POST', '/workers/join', null, joinBody(code, 'clash', 'srv-machine'));
		assert.deepEqual([machine.status, machine.json.code], [409, 'machine_conflict']);
		const certificate = await call(gateway.base, 'POST', '/workers/join', null, joinBody(code, 'clash', 'clash-machine', { certificate_id: 'srv-cert' }));
		assert.deepEqual([certificate.status, certificate.json.code], [409, 'certificate_conflict']);
		assert.equal((await rowOf('clash')).join_code_used_at, null);
		assert.equal((await call(gateway.base, 'POST', '/workers/join', null, joinBody(code, 'clash', 'clash-machine', { certificate_id: 'clash-cert' }))).status, 201);
		assert.equal((await rowOf('clash')).certificate_id, 'clash-cert');
	});

	it('a machine that is not ready does not use the code: no worker.json, or a certificate setting without the certificate', async () => {
		const code = await newCode('not-ready');
		assert.equal((await join(memoryCredentials(), ROOT('nowhere'), code)).code, 3);
		files.set(`${ROOT('bare')}/worker.json`.replaceAll('\\', '/'), workerJson('not-ready', 'not-ready-machine', gateway.base, true));
		const bare = await join(memoryCredentials(), ROOT('bare'), code);
		assert.equal(bare.code, 3);
		assert.match(bare.err, /certificate/u);
		assert.equal((await rowOf('not-ready')).join_code_used_at, null);
	});

	it('a join with no certificate setting records no certificate id', async () => {
		const code = await newCode('plain');
		files.set(`${ROOT('plain')}/worker.json`.replaceAll('\\', '/'), workerJson('plain', 'plain-machine', gateway.base, false));
		const store = memoryCredentials();
		const result = await join(store, ROOT('plain'), code);
		assert.equal(result.code, 0, result.err);
		assert.equal((await rowOf('plain')).certificate_id, null);
	});

	it('a store that cannot keep the token says so, without the token in the text', async () => {
		const code = await newCode('lost');
		files.set(`${ROOT('lost')}/worker.json`.replaceAll('\\', '/'), workerJson('lost', 'lost-machine', gateway.base, false));
		const base = memoryCredentials();
		const broken: WritableCredentialStore = { read: (name) => base.read(name), write: async () => { throw new Error('the store is locked'); } };
		const result = await join(broken, ROOT('lost'), code);
		assert.equal(result.code, 1);
		assert.match(result.err, /the store is locked/u);
	});
});

// The supervisor finishes a pending setup with nobody to read its answer (owner's decision of 1 Dec): the new owner's token goes to the
// credential store and a marker, and `owner-token-take` (run by `raf factory status`) hands it over once.
describe('the owner token kept for a person who is not there', () => {
	const flagPath = `${ownerTokenFlagOf(ROOT('keeper'))}`.replaceAll('\\', '/');
	before(() => { files.set(`${ROOT('keeper')}/worker.json`.replaceAll('\\', '/'), workerJson('keeper', 'keeper-machine', alone.base, false)); });
	const withNoOwner = async <T>(body: () => Promise<T>): Promise<T> => {
		await admin`UPDATE owners SET disabled_at = now()`;
		try { return await body(); } finally { await admin`UPDATE owners SET disabled_at = NULL`; }
	};

	it('owner-exists says whether the server has an owner', async () => {
		assert.equal((await provision(memoryCredentials(), ['owner-exists'])).value.exists, true);
		await withNoOwner(async () => assert.equal((await provision(memoryCredentials(), ['owner-exists'])).value.exists, false));
		assert.equal((await provision(memoryCredentials(), ['owner-exists', '--bogus'])).code, 2);
	});

	it('--keep-owner-token puts the new owner token in the store and the marker, never in the output, and owner-token-take hands it over once', async () => {
		const store = memoryCredentials();
		const made = await withNoOwner(() => provision(store, ['server', '--factory-root', ROOT('keeper'), '--default-owner-name', 'Grace', '--keep-owner-token']));
		assert.equal(made.code, 0, output.err.join(''));
		assert.deepEqual([made.value.owner.name, made.value.owner.created, made.value.owner.token, made.value.owner.tokenKept], ['Grace', true, null, true]);
		const kept = await store.read(CREDENTIAL_OWNER_TOKEN);
		assert.match(kept ?? '', /^afk_[0-9a-f]{12}_/u);
		keep(kept);
		assert.ok(!output.out.join('').includes(kept!), 'the kept token is not in the command output');
		assert.equal(files.get(flagPath), '1\n', 'the marker is written');
		assert.equal((await call(alone.base, 'GET', '/tokens', kept)).status, 200, 'it is a working owner token');

		const taken = await provision(store, ['owner-token-take', '--factory-root', ROOT('keeper')]);
		assert.deepEqual([taken.code, taken.value.token], [0, kept]);
		assert.equal(await store.read(CREDENTIAL_OWNER_TOKEN), null, 'it is gone from the store once shown');
		const again = await provision(store, ['owner-token-take', '--factory-root', ROOT('keeper')]);
		assert.deepEqual([again.code, again.value], [5, {}]);
	});

	it('without --keep-owner-token the token is printed as before and nothing is kept', async () => {
		const store = memoryCredentials();
		const made = await withNoOwner(() => provision(store, ['server', '--factory-root', ROOT('keeper'), '--default-owner-name', 'Judy']));
		assert.equal(made.code, 0, output.err.join(''));
		keep(made.value.owner.token);
		assert.match(made.value.owner.token, /^afk_/u);
		assert.equal(made.value.owner.tokenKept, false);
		assert.equal(await store.read(CREDENTIAL_OWNER_TOKEN), null);
	});

	it('a store that cannot keep the token rolls the owner back: no owner nobody has a token for', async () => {
		const base = memoryCredentials();
		const broken: ErasableCredentialStore = { ...base, write: async (name) => { if (name === CREDENTIAL_OWNER_TOKEN) throw new Error('the store is locked'); } };
		const made = await withNoOwner(() => provision(broken, ['server', '--factory-root', ROOT('keeper'), '--default-owner-name', 'Heidi', '--keep-owner-token']));
		assert.equal(made.code, 1);
		assert.match(output.err.join(''), /the store is locked/u);
		assert.equal((await admin`SELECT count(*)::int AS n FROM owners WHERE name = 'Heidi'`)[0]!.n, 0);
	});

	it('of two takers racing for the token only the one whose drop succeeded shows it', async () => {
		const base = memoryCredentials({ [CREDENTIAL_OWNER_TOKEN]: 'afk_000000000000_RACECANARYRACECANARY' });
		const lost: ErasableCredentialStore = { ...base, discard: async () => false };
		const result = await provision(lost, ['owner-token-take', '--factory-root', ROOT('keeper')]);
		assert.deepEqual([result.code, result.value], [5, {}]);
		const failing: ErasableCredentialStore = { ...base, discard: async () => { throw new Error('the store is locked'); } };
		const failed = await provision(failing, ['owner-token-take', '--factory-root', ROOT('keeper')]);
		assert.equal(failed.code, 1);
		assert.deepEqual(failed.value, {});
		assert.equal(await base.read(CREDENTIAL_OWNER_TOKEN), 'afk_000000000000_RACECANARYRACECANARY', 'a token that could not be dropped stays for the next look');
	});
});

describe('no secret is left behind', () => {
	it('the logs, the command errors, the audit, the tokens table and the workers table hold none of the owner token, worker tokens or codes', async () => {
		assert.ok(secrets.length >= 10, `the flow produced ${secrets.length} secrets to look for`);
		const audit = (await admin<{ text: string }[]>`SELECT audit_log::text AS text FROM audit_log`).map((row) => row.text).join('\n');
		const tokens = (await admin<{ text: string }[]>`SELECT api_tokens::text AS text FROM api_tokens`).map((row) => row.text).join('\n');
		const workers = (await admin<{ text: string }[]>`SELECT workers::text AS text FROM workers`).map((row) => row.text).join('\n');
		const sinks: Record<string, string> = { logs: logLines.join('\n'), commandErrors: everyError.join('\n'), audit, tokens, workers };
		for (const [name, text] of Object.entries(sinks)) {
			assert.ok(text.length > 0 || name === 'commandErrors' || name === 'logs', `${name} is read`);
			for (const secret of new Set(secrets)) assert.ok(!text.includes(secret), `${name} holds a secret`);
		}
		assert.ok(logLines.length > 0, 'the API logged requests, and the scan covered them');
		assert.ok(audit.includes('worker.join') && audit.includes('token.create') && audit.includes('owner.create'), 'the steps are in the audit');
	});

	it('the audit rows of the steps name the owner who made the code and the denied joins have no actor', async () => {
		const joined = await admin<{ outcome: string; actor_id: string | null }[]>`SELECT outcome, actor_id::text FROM audit_log WHERE action = 'worker.join' ORDER BY seq`;
		assert.ok(joined.some((row) => row.outcome === 'ok' && row.actor_id !== null));
		assert.ok(joined.some((row) => row.outcome === 'denied' && row.actor_id === null));
	});
});

describe('the certificate id of a worker', () => {
	it('is read from the URI of the worker certificate, and the prefix is the one the certificate command issues', () => {
		assert.equal(WORKER_URI_PREFIX, CERTS_PREFIX);
		assert.equal(workerCertificateId(certificate('worker-7')), 'worker-7');
		assert.equal(workerCertificateId(ca.certPem), null, 'the CA names no worker');
		assert.equal(workerCertificateId('not a certificate'), null);
	});
});
