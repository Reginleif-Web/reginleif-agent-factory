// The owner's notice of a supervisor that gave up (operations.md "Autostart and the supervisor"): `provision.ts supervisor-gave-up` opens one
// `infrastructure_unavailable` notice, asked again while it is open it adds nothing, and `supervisor-recovered` resolves it. Proved on a
// disposable database with the API's own account, the one the command runs with.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { migrate } from '../db/migrate.ts';
import { createRepo, type Repo } from '../db/repo/index.ts';
import { runProvision, SUPERVISOR_NOTICE_KEY, type ProvisionDeps } from '../deploy/provision.ts';
import { memoryCredentials } from '../worker/credentials.ts';
import { connectBench, databaseBench } from './database-bench.ts';

const benchPromise = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let apiClient: ReturnType<typeof postgres>;
let repo: Repo;
const output = { out: [] as string[], err: [] as string[] };

const deps = (): ProvisionDeps => ({
	env: {}, openRepo: async () => ({ repo, close: async () => undefined }), credentials: () => memoryCredentials(),
	readText: async () => null, writeText: async () => undefined, platform: 'win32', now: () => new Date('2031-05-06T07:08:09.000Z'),
	out: (line) => output.out.push(line), err: (text) => output.err.push(text),
});
const run = async (command: string): Promise<Record<string, unknown>> => {
	output.out.length = 0; output.err.length = 0;
	assert.equal(await runProvision([command], deps()), 0, output.err.join(''));
	return JSON.parse(output.out[0]!) as Record<string, unknown>;
};
const rows = async () => admin<{ state: string; event_type: string; occurrences: number }[]>`SELECT state, event_type, occurrences FROM notifications WHERE dedup_key = ${SUPERVISOR_NOTICE_KEY} ORDER BY seq`;

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	admin = connectBench(bench.migratorUrl);
	apiClient = postgres(bench.apiUrl, { max: 2 });
	repo = createRepo(drizzle(apiClient));
});
after(async () => { await apiClient?.end(); await admin?.end(); });

describe('the supervisor gave up: one owner notice per outage', () => {
	it('opens one infrastructure_unavailable notice, and asking again while it is open adds none', async () => {
		assert.deepEqual(await run('supervisor-gave-up'), { raised: true });
		assert.deepEqual(await run('supervisor-gave-up'), { raised: false });
		assert.deepEqual([...await rows()].map((row) => ({ ...row })), [{ state: 'open', event_type: 'infrastructure_unavailable', occurrences: 1 }]);
	});

	it('recovered resolves it, and recovered again changes nothing', async () => {
		assert.deepEqual(await run('supervisor-recovered'), { resolved: true });
		assert.deepEqual(await run('supervisor-recovered'), { resolved: false });
		assert.deepEqual((await rows()).map((row) => row.state), ['resolved']);
	});

	it('a later give-up is a new outage with a new notice', async () => {
		assert.deepEqual(await run('supervisor-gave-up'), { raised: true });
		assert.deepEqual((await rows()).map((row) => row.state), ['resolved', 'open']);
	});
});
