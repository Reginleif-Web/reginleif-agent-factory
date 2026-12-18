import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { routes } from '../contracts/routes.ts';
import { createApiServer } from '../api/server.ts';
import { registerAllHandlers } from '../api/handlers/register-all.ts';
import { migrate } from '../db/migrate.ts';
import { createRepo, type Repo } from '../db/repo/index.ts';
import { applyEraseList, readEraseList } from '../history/erase-list.ts';
import { erasureFileIn, readErasureFile } from '../history/erasure-file.ts';
import { connectBench, databaseBench } from './database-bench.ts';
import { disposeScratch, makeScratch } from './scratch.ts';
import { TEST_CALL_KEY } from './test-call-key.ts';

const benchPromise = databaseBench(import.meta.url);
const owner = randomUUID();
let sql: ReturnType<typeof connectBench>, repo: Repo, api: ReturnType<typeof createApiServer>, base: string;
let holder: ReturnType<typeof connectBench> | undefined;
let backups: Awaited<ReturnType<typeof makeScratch>>, erasureFile: string;
const tokens: Record<string, string> = {};

const addToken = async (name: string, role: string, extra: Record<string, unknown> = {}) => {
	const prefix = name + randomUUID().slice(0, 6), secret = randomUUID();
	await repo.tokens.create({ id: randomUUID(), role, prefix, tokenHash: createHash('sha256').update(secret).digest('hex'), ...extra } as never);
	tokens[name] = `Bearer afk_${prefix}_${secret}`;
};

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	sql = connectBench(bench.migratorUrl);
	repo = createRepo(drizzle(sql));
	await sql`INSERT INTO owners (id, name, telegram_user_id) VALUES (${owner}, 'Bench owner', 42)`;
	await addToken('owner', 'owner', { ownerId: owner });
	await addToken('reader', 'reader');
	await addToken('relay', 'relay');
	await addToken('hub', 'hub');
	await addToken('registry', 'registry', { sessionRef: 'session-1' });
	// A transaction that stays open for the whole file, as one in another test database or another suite does: xids are cluster-wide,
	// so while it is open pg_snapshot_xmin stays at its xid and the default horizon hides every row this file commits. Every test
	// below therefore runs under the worst case a busy cluster can produce, not under whatever the neighbours happen to do.
	holder = connectBench(bench.migratorUrl);
	await holder`BEGIN`;
	await holder`SELECT pg_current_xact_id()`;
	await repo.settings.set('confirm.windowSeconds', 60, owner);
	backups = await makeScratch('af-test-history-api-backups-');
	erasureFile = erasureFileIn(backups.path);
	api = createApiServer({ tokens: repo.tokens, clock: () => new Date() });
	// Same technique as handlers-admin.test.ts: the handlers see a horizon above everything this database has committed, because the
	// real one is cluster-wide and any open transaction elsewhere (or the one held above) hides rows committed a moment ago.
	const covering: Repo = { ...repo, history: { ...repo.history, snapshotXmin: async () => String((await sql`SELECT (pg_current_xact_id()::text::bigint + 1)::text AS horizon`)[0]!.horizon) } };
	registerAllHandlers(api, covering, { callKey: TEST_CALL_KEY, now: () => new Date(), erasureFile });
	base = `http://127.0.0.1:${(await api.listen(0)).port}`;
});
after(async () => { try { await api?.close(); await holder?.end(); /* closing the connection ends the open transaction */ await sql?.end(); } finally { await disposeScratch(backups); } });

type Answer = { status: number; body: any; headers: Headers };
async function call(method: string, path: string, who: string | null, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
	const init: Record<string, string> = { ...headers };
	if (who) init.authorization = tokens[who]!;
	if (method !== 'GET') init['idempotency-key'] ??= randomUUID();
	if (body !== undefined) init['content-type'] = 'application/json';
	const res = await fetch(base + path, { method, headers: init, body: body === undefined ? undefined : JSON.stringify(body) });
	const text = await res.text();
	return { status: res.status, body: text ? JSON.parse(text) : {}, headers: res.headers };
}
const ownEvent = (rationale: string, extra: Record<string, unknown> = {}) => ({ kind: 'own_initiative', rationale, ...extra });

test('the history routes of the contract list exactly the roles the spec allows', () => {
	const rolesOf = (key: string) => routes.find((route) => `${route.method} ${route.path}` === key)?.roles;
	assert.deepEqual(rolesOf('GET /history/events'), ['owner', 'reader', 'registry']);
	assert.deepEqual(rolesOf('GET /history/chronicle'), ['owner', 'reader', 'registry']);
	assert.deepEqual(rolesOf('POST /history/events'), ['owner', 'registry']);
	assert.deepEqual(rolesOf('POST /history/chronicle'), ['owner', 'registry']);
	// the erasure is the owner's alone and takes the second press; no role of an agent, the chief engineer's included, is on it
	assert.deepEqual(rolesOf('POST /history/erase'), ['owner']);
	assert.equal(routes.find((route) => route.path === '/history/erase')?.secondPress, 'always');
});

test('read route permissions: owner, reader and registry read; relay, hub and an unknown caller do not', async () => {
	for (const path of ['/history/events', '/history/chronicle']) {
		for (const who of ['owner', 'reader', 'registry']) assert.equal((await call('GET', path, who)).status, 200, `${who} ${path}`);
		for (const who of ['relay', 'hub']) assert.equal((await call('GET', path, who)).status, 403, `${who} ${path}`);
		assert.equal((await call('GET', path, null)).status, 401);
	}
});

test('write permissions: owner and registry write, reader and relay do not; the erasure is the owner only', async () => {
	for (const path of ['/history/events', '/history/chronicle']) {
		const body = path === '/history/events' ? ownEvent('permission probe') : { text: 'permission probe' };
		for (const who of ['owner', 'registry']) assert.equal((await call('POST', path, who, body)).status, 201, `${who} ${path}`);
		for (const who of ['reader', 'relay', 'hub']) assert.equal((await call('POST', path, who, body)).status, 403, `${who} ${path}`);
		assert.equal((await call('POST', path, null, body)).status, 401);
	}
	const target = randomUUID();
	await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${target}, 'agent', 'a1', 'own_initiative', 'to be left alone')`;
	for (const who of ['reader', 'relay', 'hub', 'registry']) {
		const answer = await call('POST', '/history/erase', who, { table: 'history_events', id: target, reason: 'secret' });
		assert.equal(answer.status, 403, who);
	}
	// even with a valid first press in hand a registry token cannot press: the role is refused before anything is issued
	assert.equal((await sql`SELECT erased_at FROM history_events WHERE id = ${target}`)[0]?.erased_at, null);
	assert.equal((await sql`SELECT id FROM confirmations WHERE target_id = ${target}`).length, 0);
});

test('the initiator is the authenticated principal; a body that names one is refused', async () => {
	const byOwner = await call('POST', '/history/events', 'owner', ownEvent('owner wrote this'));
	assert.equal(byOwner.body.initiator_kind, 'human');
	assert.equal(byOwner.body.initiator_id, owner);
	const byAgent = await call('POST', '/history/events', 'registry', ownEvent('agent wrote this'));
	assert.equal(byAgent.body.initiator_kind, 'agent');
	assert.notEqual(byAgent.body.initiator_id, owner);
	assert.equal((await call('POST', '/history/events', 'registry', ownEvent('forged', { initiator_kind: 'human', initiator_id: owner }))).status, 422);
	const entry = await call('POST', '/history/chronicle', 'registry', { text: 'my view', linked_event_ids: [byOwner.body.id] });
	assert.equal(entry.body.author_kind, 'agent');
	assert.deepEqual(entry.body.linked_event_ids, [byOwner.body.id]);
	// the selection rule is the owner's text
	assert.equal((await call('POST', '/history/events', 'registry', { kind: 'selection_rule', rationale: 'record less' })).status, 403);
	assert.equal((await call('POST', '/history/events', 'owner', { kind: 'selection_rule', rationale: 'record the following as well' })).status, 201);
	// a source kind and the erasure kind are written by the database only
	for (const kind of ['audit_event_of_note', 'erase', 'right_grant']) assert.equal((await call('POST', '/history/events', 'owner', { kind, rationale: 'x' })).status, 422, kind);
});

test('a secret is refused with 422, leaves no row and no stale idempotency key, and one audit row without the text', async () => {
	const secret = 'AKIA' + 'ABCDEFGHIJKLMNOP';
	const key = randomUUID();
	const before = (await sql`SELECT count(*)::int AS n FROM history_events`)[0]!.n;
	const refused = await call('POST', '/history/events', 'registry', ownEvent(`the key is ${secret}`), { 'idempotency-key': key });
	assert.equal(refused.status, 422);
	assert.equal(refused.body.code, 'secret_detected');
	assert.doesNotMatch(JSON.stringify(refused.body), /AKIA/);
	const refusedEntry = await call('POST', '/history/chronicle', 'owner', { text: `password = ${'Tr0ub4dor' + '&3xyz'}` });
	assert.equal(refusedEntry.body.code, 'secret_detected');
	assert.equal((await sql`SELECT count(*)::int AS n FROM history_events`)[0]!.n, before, 'nothing was written');
	assert.equal((await sql`SELECT id FROM chronicle_entries WHERE text ILIKE '%Tr0ub4dor%'`).length, 0);
	const audit = await sql`SELECT outcome, details FROM audit_log WHERE action IN ('history.write','chronicle.write') AND outcome = 'denied' AND details->>'reason' = 'secret_detected' ORDER BY seq`;
	assert.equal(audit.length, 2);
	assert.equal(audit[0]?.details.pattern, 'aws_access_key_id');
	assert.doesNotMatch(JSON.stringify(audit), /AKIA|Tr0ub4dor/);
	// the key of the refused call was not spent: the corrected text goes through under it
	assert.equal((await call('POST', '/history/events', 'registry', ownEvent('the key was removed'), { 'idempotency-key': key })).status, 201);
});

test('a text above the size cap is refused whole, at the default and at the owner\'s setting', async () => {
	const over = await call('POST', '/history/chronicle', 'owner', { text: 'x'.repeat(8193) });
	assert.equal(over.status, 422);
	assert.equal(over.body.code, 'history_too_large');
	assert.equal((await call('POST', '/history/chronicle', 'owner', { text: 'x'.repeat(8192) })).status, 201);
	await repo.settings.set('history.maxEntryBytes', 50, owner);
	try {
		assert.equal((await call('POST', '/history/events', 'owner', ownEvent('y'.repeat(51)))).body.code, 'history_too_large');
		assert.equal((await call('POST', '/history/events', 'owner', ownEvent('y'.repeat(50)))).status, 201);
		assert.equal((await sql`SELECT id FROM history_events WHERE rationale = ${'y'.repeat(51)}`).length, 0, 'refused, not cut');
	} finally { await repo.settings.set('history.maxEntryBytes', 8192, owner); }
});

test('a retried write returns the first answer; the same key with another body is a conflict', async () => {
	const key = randomUUID();
	const first = await call('POST', '/history/events', 'owner', ownEvent('written once'), { 'idempotency-key': key });
	const again = await call('POST', '/history/events', 'owner', ownEvent('written once'), { 'idempotency-key': key });
	assert.equal(again.status, 201);
	assert.equal(again.body.id, first.body.id);
	assert.equal(again.headers.get('idempotent-replay'), 'true');
	assert.equal((await sql`SELECT id FROM history_events WHERE rationale = 'written once'`).length, 1);
	assert.equal((await call('POST', '/history/events', 'owner', ownEvent('another body'), { 'idempotency-key': key })).body.code, 'idempotency_conflict');
	assert.equal((await call('POST', '/history/events', 'owner', ownEvent('no key'), { 'idempotency-key': 'short' })).status, 422);
});

test('every chronicle entry comes back marked as opinion, an erased one too', async () => {
	const written = await call('POST', '/history/chronicle', 'registry', { text: 'a reading of the review rounds' });
	assert.equal(written.body.marking, 'opinion');
	const listed = await call('GET', '/history/chronicle?limit=100', 'reader');
	assert.ok(listed.body.items.length >= 1);
	for (const item of listed.body.items) assert.equal(item.marking, 'opinion');
	// events are not marked: they are the objective history
	for (const item of (await call('GET', '/history/events?limit=100', 'reader')).body.items) assert.equal('marking' in item, false);
});

test('lists page by one cursor per space, filter, and refuse a cursor of another space', async () => {
	for (let index = 0; index < 3; index++) await call('POST', '/history/events', 'owner', ownEvent(`paged ${index}`, {}));
	const seen: string[] = [];
	let cursor = '';
	for (let round = 0; round < 50; round++) {
		const page = await call('GET', `/history/events?limit=2${cursor ? `&cursor=${cursor}` : ''}`, 'owner');
		assert.equal(page.status, 200);
		if (page.body.items.length === 0) break;
		assert.ok(page.body.items.length <= 2);
		seen.push(...page.body.items.map((item: { id: string }) => item.id));
		cursor = page.body.next_cursor;
	}
	assert.equal(new Set(seen).size, seen.length, 'no row twice');
	assert.equal(seen.length, Number((await sql`SELECT count(*)::int AS n FROM history_events`)[0]!.n));
	const chronicle = await call('GET', '/history/chronicle?limit=1', 'owner');
	assert.equal((await call('GET', `/history/events?cursor=${chronicle.body.next_cursor}`, 'owner')).status, 400);
	const selected = await call('GET', '/history/events?kind=selection_rule', 'owner');
	assert.ok(selected.body.items.length >= 1);
	for (const item of selected.body.items) assert.equal(item.kind, 'selection_rule');
	assert.equal((await call('GET', '/history/events?related_to=not-a-uuid', 'owner')).status, 422);
	assert.equal((await call('GET', '/history/events?initiator_kind=robot', 'owner')).status, 422);
});

test('the erasure takes the second press, leaves a tombstone and a linked erasure event, and nothing else of the text is readable', async () => {
	const secretText = 'the leaked value is hunter2-hunter2-hunter2';
	const event = randomUUID(), entry = randomUUID(), consequence = randomUUID();
	await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${event}, 'agent', 'a1', 'own_initiative', ${secretText})`;
	await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale, related_event_ids) VALUES (${consequence}, 'agent', 'a1', 'consequence', 'it was noticed later', ${sql.array([event])}::uuid[])`;
	await sql`INSERT INTO chronicle_entries (id, author_kind, author_id, text, linked_event_ids) VALUES (${entry}, 'agent', 'a1', ${secretText}, ${sql.array([event])}::uuid[])`;
	const body = { table: 'history_events', id: event, reason: 'secret' };
	const key = randomUUID();

	// no press: nothing changes; a reason of any other kind, an unknown table and an unknown row are refused first
	const first = await call('POST', '/history/erase', 'owner', body, { 'idempotency-key': key });
	assert.equal(first.status, 409);
	assert.equal(first.body.code, 'confirmation_required');
	assert.equal((await sql`SELECT rationale FROM history_events WHERE id = ${event}`)[0]?.rationale, secretText);
	for (const reason of ['other', 'wrong_fact', 'outdated', '']) assert.equal((await call('POST', '/history/erase', 'owner', { ...body, reason })).status, 422, reason);
	assert.equal((await call('POST', '/history/erase', 'owner', { ...body, table: 'registry_records' })).status, 422);
	assert.equal((await call('POST', '/history/erase', 'owner', { ...body, id: randomUUID() })).status, 404);

	const press = `${first.body.confirmation_id}.${first.body.nonce}`;
	// a second press that belongs to another target is not accepted
	const other = await call('POST', '/history/erase', 'owner', { ...body, table: 'chronicle_entries', id: entry }, { 'x-confirm': press });
	assert.equal(other.status, 409);
	assert.equal((await sql`SELECT rationale FROM history_events WHERE id = ${event}`)[0]?.rationale, secretText);

	const done = await call('POST', '/history/erase', 'owner', body, { 'idempotency-key': key, 'x-confirm': press });
	assert.equal(done.status, 200, JSON.stringify(done.body));
	assert.equal(done.body.erased_by, owner);
	assert.equal((await call('POST', '/history/erase', 'owner', body, { 'x-confirm': press })).status, 409, 'a press works once');
	// erasing an erased row again, with a press of its own, answers with its tombstone and writes nothing
	const again = await call('POST', '/history/erase', 'owner', body);
	const againDone = await call('POST', '/history/erase', 'owner', body, { 'x-confirm': `${again.body.confirmation_id}.${again.body.nonce}` });
	assert.equal(againDone.status, 200);
	assert.equal(againDone.body.erased_by, owner);
	assert.equal((await sql`SELECT id FROM history_events WHERE kind = 'erase' AND related_event_ids = ${sql.array([event])}::uuid[]`).length, 1);

	const [row] = await sql`SELECT * FROM history_events WHERE id = ${event}`;
	assert.equal(row?.rationale, null);
	assert.equal(row?.erase_reason, 'secret');
	assert.equal(row?.erased_by, owner);
	assert.equal(row?.kind, 'own_initiative');
	assert.equal(row?.initiator_id, 'a1');
	// the same through the read route
	const read = (await call('GET', `/history/events?limit=100`, 'registry')).body.items.find((item: { id: string }) => item.id === event);
	assert.equal(read.rationale, null);
	assert.equal(read.erase_reason, 'secret');
	assert.ok(read.erased_at);
	// the consequence that links the erased row stays and still points at it
	assert.deepEqual((await sql`SELECT related_event_ids FROM history_events WHERE id = ${consequence}`)[0]?.related_event_ids, [event]);
	// the erasure is itself a history event naming the row and the reason, not the text
	const events = (await call('GET', `/history/events?kind=erase&related_to=${event}`, 'owner')).body.items;
	assert.equal(events.length, 1);
	assert.equal(events[0].initiator_kind, 'human');
	assert.match(events[0].rationale, /history_events/);
	assert.doesNotMatch(JSON.stringify(events), /hunter2/);
	assert.equal((await sql`SELECT id FROM history_erase_list WHERE target_id = ${event}`).length, 1);
	// the erasure is in the erasure file kept beside the backups too: the id, the reason and who erased, never the text
	const listed = (await readErasureFile(erasureFile))?.find((item) => item.targetId === event);
	assert.deepEqual({ table: listed?.targetTable, reason: listed?.reason, by: listed?.erasedBy }, { table: 'history_events', reason: 'secret', by: owner });
	assert.doesNotMatch(await readFile(erasureFile, 'utf8'), /hunter2/);
	const audit =await sql`SELECT outcome, details FROM audit_log WHERE action = 'history.erase' AND target_id = ${event}`;
	assert.equal(audit.length, 1);
	assert.equal(audit[0]?.outcome, 'ok');
	assert.doesNotMatch(JSON.stringify(audit), /hunter2/);

	// the chronicle entry is erased by its own press; afterwards no table of the factory keeps the text through the read routes
	const entryBody = { table: 'chronicle_entries', id: entry, reason: 'personal_data' };
	const entryFirst = await call('POST', '/history/erase', 'owner', entryBody);
	const entryDone = await call('POST', '/history/erase', 'owner', entryBody, { 'x-confirm': `${entryFirst.body.confirmation_id}.${entryFirst.body.nonce}` });
	assert.equal(entryDone.status, 200, JSON.stringify(entryDone.body));
	const readEntry = (await call('GET', '/history/chronicle?limit=200', 'owner')).body.items.find((item: { id: string }) => item.id === entry);
	assert.equal(readEntry.text, null);
	assert.equal(readEntry.erase_reason, 'personal_data');
	assert.equal(readEntry.marking, 'opinion');
	for (const space of ['events', 'chronicle']) assert.doesNotMatch(JSON.stringify((await call('GET', `/history/${space}?limit=200`, 'owner')).body), /hunter2/);
});

// An erasure must be durable outside the database before it is reported done (history.md "Emergency erase"): when the erasure file
// cannot be written the erasure fails whole (text kept, no tombstone, no list row, no erasure event, press kept), and without a configured
// place for the file the route erases nothing at all.
test('the erasure fails cleanly when the erasure file cannot be written, and when none is configured', async () => {
	const secretText = 'the leaked value is plain-text-' + randomUUID();
	const event = randomUUID();
	await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${event}, 'agent', 'a1', 'own_initiative', ${secretText})`;
	const body = { table: 'history_events', id: event, reason: 'secret' };
	const unchanged = async () => {
		const [row] = await sql`SELECT rationale, erased_at FROM history_events WHERE id = ${event}`;
		assert.equal(row?.rationale, secretText);
		assert.equal(row?.erased_at, null);
		assert.equal((await sql`SELECT id FROM history_erase_list WHERE target_id = ${event}`).length, 0);
		assert.equal((await sql`SELECT id FROM history_events WHERE kind = 'erase' AND related_event_ids = ${sql.array([event])}::uuid[]`).length, 0);
		assert.equal((await sql`SELECT id FROM audit_log WHERE action = 'history.erase' AND target_id = ${event}`).length, 0);
	};
	const serve = async (file: string | undefined) => {
		const other = createApiServer({ tokens: repo.tokens, clock: () => new Date() });
		registerAllHandlers(other, repo, { callKey: TEST_CALL_KEY, now: () => new Date(), erasureFile: file });
		const url = `http://127.0.0.1:${(await other.listen(0)).port}`;
		const post = async (headers: Record<string, string>, what: unknown = body) => {
			const res = await fetch(url + '/history/erase', { method: 'POST', headers: { authorization: tokens.owner!, 'content-type': 'application/json', 'idempotency-key': randomUUID(), ...headers }, body: JSON.stringify(what) });
			return { status: res.status, body: (await res.json()) as any };
		};
		return { other, post };
	};

	// a directory that does not exist: the write fails after the database erased, so the transaction must roll the erasure back
	const broken = await serve(erasureFileIn(backups.path + '-no-such-directory'));
	try {
		const first = await broken.post({});
		assert.equal(first.status, 409);
		const failed = await broken.post({ 'x-confirm': `${first.body.confirmation_id}.${first.body.nonce}` });
		assert.equal(failed.status, 503, JSON.stringify(failed.body));
		assert.equal(failed.body.code, 'unavailable');
		assert.doesNotMatch(JSON.stringify(failed.body), /plain-text/);
		await unchanged();
		// the press was not spent: the same press goes through once the file can be written
		const fine = await serve(erasureFile);
		try {
			const done = await fine.post({ 'x-confirm': `${first.body.confirmation_id}.${first.body.nonce}` });
			assert.equal(done.status, 200, JSON.stringify(done.body));
		} finally { await fine.other.close(); }
		assert.equal((await readErasureFile(erasureFile))?.some((item) => item.targetId === event), true);
	} finally { await broken.other.close(); }

	// no place for the file configured: nothing is erased and no press is issued
	const target = randomUUID();
	await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${target}, 'agent', 'a1', 'own_initiative', 'text that stays')`;
	const unconfigured = await serve(undefined);
	try {
		const answer = await unconfigured.post({}, { table: 'history_events', id: target, reason: 'secret' });
		assert.equal(answer.status, 503);
		assert.equal((await sql`SELECT id FROM confirmations WHERE target_id = ${target}`).length, 0);
		assert.equal((await sql`SELECT rationale FROM history_events WHERE id = ${target}`)[0]?.rationale, 'text that stays');
	} finally { await unconfigured.other.close(); }
});

test('a row erased before the erasure file existed is added to it when the owner presses again', async () => {
	const event = randomUUID();
	await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${event}, 'agent', 'a1', 'own_initiative', 'older erasure text')`;
	// erased straight in the database: the database holds the erasure, the file does not
	await sql`SELECT af_history_erase('history_events', ${event}, 'secret', 'owner-old')`;
	assert.equal((await readErasureFile(erasureFile))?.some((item) => item.targetId === event) ?? false, false);
	const body = { table: 'history_events', id: event, reason: 'secret' };
	const first = await call('POST', '/history/erase', 'owner', body);
	const done = await call('POST', '/history/erase', 'owner', body, { 'x-confirm': `${first.body.confirmation_id}.${first.body.nonce}` });
	assert.equal(done.status, 200, JSON.stringify(done.body));
	assert.equal((await readErasureFile(erasureFile))?.find((item) => item.targetId === event)?.erasedBy, 'owner-old');
});

test('a source reference holds no text, so there is nothing to blank and no press is issued for it', async () => {
	const reference = randomUUID();
	await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, source_type, source_id) VALUES (${reference}, 'system', 'test', 'audit_event_of_note', 'audit_log', ${randomUUID()})`;
	const answer = await call('POST', '/history/erase', 'owner', { table: 'history_events', id: reference, reason: 'secret' });
	assert.equal(answer.status, 422);
	assert.equal((await sql`SELECT id FROM confirmations WHERE target_id = ${reference}`).length, 0);
});

test('a restore applies the erasure list: a row loaded with its text is blanked again', async () => {
	const event = randomUUID(), entry = randomUUID();
	const [at] = await sql<{ now: Date }[]>`SELECT now()`;
	// what a backup older than the erasure holds: the rows with their text, and a list carried over from a newer one
	await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${event}, 'agent', 'a1', 'own_initiative', 'older backup text')`;
	await sql`INSERT INTO chronicle_entries (id, author_kind, author_id, text) VALUES (${entry}, 'agent', 'a1', 'older backup text')`;
	await applyEraseList(sql, [
		{ targetTable: 'history_events', targetId: event, reason: 'secret', erasedBy: 'owner-9', erasedAt: at!.now },
		{ targetTable: 'chronicle_entries', targetId: entry, reason: 'personal_data', erasedBy: 'owner-9', erasedAt: at!.now },
		{ targetTable: 'history_events', targetId: randomUUID(), reason: 'secret', erasedBy: 'owner-9', erasedAt: at!.now },
	]);
	assert.equal((await sql`SELECT rationale FROM history_events WHERE id = ${event}`)[0]?.rationale, null);
	assert.equal((await sql`SELECT text FROM chronicle_entries WHERE id = ${entry}`)[0]?.text, null);
	const list = (await readEraseList(sql)).filter((item) => item.erasedBy === 'owner-9');
	assert.equal(list.length, 3);
	await applyEraseList(sql, list);
	assert.equal((await readEraseList(sql)).filter((item) => item.erasedBy === 'owner-9').length, 3, 'applying twice changes nothing');
});
