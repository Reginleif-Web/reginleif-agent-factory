import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkForSubject, checkRights, type Right } from '../rights/check.ts';
import { redactRight, redactText } from '../rights/redact.ts';
import { createRightRequest } from '../rights/requests.ts';
import { buildEngineerPrompt } from '../rights/chief-engineer.ts';
import { maskSecretsIn, REDACTED, SECRET_PATTERN_NAMES } from '../lib/secret-scan.ts';
import { TEST_CALL_KEY } from './test-call-key.ts';

// Canaries are built here, so no credential shape is written out in the source (security.md T12, the secret-canary style of artifact-upload.test.ts).
const GITHUB = `ghp_${'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5'}`;
const OTHER_GITHUB = `ghp_${'zY9xW7vU5tS3rQ1pO9nM7lK5jI3hG1fE9dC7'}`;
const PASSWORD = `Zq9x${'Zq9xZq9x'}`;
const canaries = [GITHUB, OTHER_GITHUB, PASSWORD];
const callOf = (command: string): Right => ({ action: 'tool', target: 'Bash', conditions: { tool_input: { command } } });
const withSecret = (token: string) => callOf(`deploy --token ${token} --password=${PASSWORD}`);
const leaks = (value: unknown) => canaries.filter(canary => JSON.stringify(value).includes(canary));

test('the mask goes through every string and key of a value and keeps its shape', () => {
	const value = { a: [`x ${GITHUB} y`, 3, true, null], [GITHUB]: { n: 1.5, text: `password = ${PASSWORD}` }, plain: 'echo ok' };
	const masked = maskSecretsIn(value);
	assert.deepEqual(leaks(masked), []);
	assert.equal(masked.a[0], `x ${REDACTED} y`);
	assert.deepEqual(masked.a.slice(1), [3, true, null]);
	assert.equal(masked.plain, 'echo ok');
	assert.equal(masked[REDACTED as 'plain'] !== undefined, true, 'the key is masked, its value kept');
	assert.equal(JSON.stringify(value).includes(GITHUB), true, 'the input is not changed');
});

test('masking twice is masking once, for every pattern the scan knows', () => {
	const samples = [`a ${GITHUB} b`, `password = ${PASSWORD} x`, 'key -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----', `https://user:${PASSWORD}@host/x`, `sk-${'Qw3rTy7uIo9pAs1dFg5h'}`, `AKIA${'ABCDEFGHIJKLMNOP'}`];
	for (const sample of samples) {
		const once = maskSecretsIn({ command: sample });
		assert.deepEqual(maskSecretsIn(once), once, sample.slice(0, 12));
		const rights = redactRight(callOf(sample));
		assert.deepEqual(redactRight(rights), rights, `rights mask ${sample.slice(0, 12)}`);
		assert.deepEqual(leaks(rights), [], `rights mask ${sample.slice(0, 12)}`);
	}
	assert.ok(SECRET_PATTERN_NAMES.length > 0);
});

test('keys that are equal once masked are kept apart, and the result does not depend on their order', () => {
	const one = maskSecretsIn({ [GITHUB]: 1, [OTHER_GITHUB]: 2 });
	const two = maskSecretsIn({ [OTHER_GITHUB]: 2, [GITHUB]: 1 });
	assert.deepEqual(one, two);
	assert.equal(Object.keys(one).length, 2);
	assert.deepEqual(leaks(one), []);
});

test('a key named __proto__ stays a plain key', () => {
	const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>;
	const masked = maskSecretsIn(parsed) as Record<string, unknown>;
	assert.equal(Object.getPrototypeOf(masked), Object.prototype);
	assert.equal(Object.hasOwn(masked, '__proto__'), true);
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('redactRight masks the action, the target and the whole tool input; the rest of the call is kept', () => {
	const redacted = redactRight(withSecret(GITHUB));
	assert.deepEqual(leaks(redacted), []);
	assert.equal(redacted.action, 'tool');
	assert.equal(redacted.target, 'Bash');
	assert.match(JSON.stringify(redacted), /deploy --token \[redacted\]/);
	assert.deepEqual(redactRight(redacted), redacted, 'a stored form is its own redacted form');
	assert.equal(redactText(`tried ${GITHUB}`), `tried ${REDACTED}`);
});

// An exact grant holds the masked call for display and the keyed digest of the raw call for the match (rights/call-key.ts).
const grantOf = (call: Right) => ({ id: 'g', right: redactRight(call), callDigest: TEST_CALL_KEY.digest(call) });
const ask = (call: Right, grants: unknown[]) => checkRights({ call, key: TEST_CALL_KEY, suspended: false, guard: false, deny: [], roles: [], records: [], grants: grants as never, consume: async () => false });

test('a grant covers the same call when it comes again, with the secret in it', async () => {
	assert.deepEqual(await ask(withSecret(GITHUB), [grantOf(withSecret(GITHUB))]), { allowed: true, source: 'grant', ref: 'g' });
});

test('a call that differs only in the secret is another call: the digest of what will run decides', async () => {
	const grants = [grantOf(withSecret(GITHUB))];
	assert.equal((await ask(withSecret(OTHER_GITHUB), grants)).source, 'none', 'another secret in the same place');
	assert.equal((await ask(callOf(`deploy --token ${GITHUB} --password=${PASSWORD} --force`), grants)).source, 'none', 'another argument');
	assert.equal((await ask(callOf(`deploy --user admin --password=${PASSWORD}`), grants)).source, 'none', 'a secret in the place of a plain word');
	assert.equal((await ask({ ...withSecret(GITHUB), target: 'Write' }, grants)).source, 'none', 'another tool');
});

test('a denial and a role are compared with the raw call, as written', async () => {
	const input = { call: withSecret(GITHUB), suspended: false, guard: false, records: [], grants: [], consume: async () => false };
	assert.deepEqual(await checkRights({ ...input, deny: [withSecret(GITHUB)], roles: [] }), { allowed: false, source: 'refused', reason: 'denied' });
	assert.deepEqual(await checkRights({ ...input, deny: [], roles: [withSecret(GITHUB)] }), { allowed: true, source: 'role' });
	assert.deepEqual(await checkRights({ ...input, deny: [], roles: [redactRight(withSecret(GITHUB))] }), { allowed: false, source: 'none' }, 'a masked right names no call');
});

test('a grant that an earlier version stored without a digest asks again, and the answer holds no secret', async () => {
	const answer = await ask(withSecret(GITHUB), [{ id: 'old', right: withSecret(GITHUB) }]);
	assert.deepEqual(answer, { allowed: false, source: 'none' });
	assert.deepEqual(leaks(answer), []);
});

const subjectTx = (grant: Record<string, unknown>) => ({
	agents: { lock: async () => {}, get: async () => ({ configuration: {} }) }, policies: { effective: async () => undefined }, rightsSuspensions: { openForAgent: async () => undefined },
	registry: { lock: async () => {}, records: { list: async () => [], consumePermission: async () => null } },
	roleAssignments: { listForTask: async () => [] }, roles: { get: async () => undefined },
	rightGrants: { list: async () => [{ taskId: 'task', participant: 'p', endedAt: null, ...grant }] },
});
const subject = { projectId: 'project', taskId: 'task', participant: 'p', agentId: 'agent', sessionRef: null, worktree: null };

test('the subject check finds the grant of a call with a secret by its digest, and not the call with another secret', async () => {
	const tx = subjectTx(grantOf(withSecret(GITHUB)));
	assert.deepEqual(await checkForSubject(tx as never, subject, withSecret(GITHUB), new Date(0), { key: TEST_CALL_KEY }), { allowed: true, source: 'grant', ref: 'g' });
	assert.deepEqual(await checkForSubject(tx as never, subject, withSecret(OTHER_GITHUB), new Date(0), { key: TEST_CALL_KEY }), { allowed: false, source: 'none' });
});

test('a request is stored without the secret, with the digest a later check matches, and a repeat of the same call has the same hash', async () => {
	const created: Record<string, unknown>[] = [];
	const hashes: (string | undefined)[] = [];
	const tx = {
		tasks: {}, rightAnswers: { create: async () => ({}) },
		rightRequests: { list: async (filter: { requestHash?: string }) => { hashes.push(filter.requestHash); return []; }, create: async (row: Record<string, unknown>) => { created.push(row); return { id: 'r1', ...row }; } },
	};
	const ask = (token: string) => createRightRequest(tx as never, { subject, runId: 'run', right: withSecret(token), reason: `the agent runs it with ${token}`, tried: `tried the call with password = ${PASSWORD}`, key: TEST_CALL_KEY }, async () => ({ allowed: false, source: 'none' }));
	assert.equal((await ask(GITHUB)).status, 202);
	assert.equal((await ask(GITHUB)).status, 202);
	assert.equal((await ask(OTHER_GITHUB)).status, 202);
	assert.deepEqual(leaks(created), []);
	assert.deepEqual(leaks(hashes), []);
	assert.equal(created[0]!.requestHash, created[1]!.requestHash, 'the same call, the same hash, so a refusal of it is repeated');
	assert.notEqual(created[0]!.requestHash, created[2]!.requestHash, 'another secret is another call, with a hash of its own');
	assert.equal(created[0]!.callDigest, TEST_CALL_KEY.digest(withSecret(GITHUB)), 'the digest a grant copies and a later check matches');
	assert.deepEqual({ action: created[0]!.action, target: created[0]!.target, conditions: created[0]!.conditions }, redactRight(withSecret(GITHUB)));
	assert.match(String(created[0]!.reason), /runs it with \[redacted\]/);
});

test('the prompt of the chief engineer holds no secret, also from a row an earlier version stored', () => {
	const request = withSecret(GITHUB);
	const prompt = buildEngineerPrompt({
		request: { action: request.action, target: request.target, conditions: request.conditions, reason: `uses ${GITHUB}`, tried: `password = ${PASSWORD}` },
		task: { title: `fix ${OTHER_GITHUB}` }, role: null, clauses: [],
	});
	assert.deepEqual(leaks(prompt), []);
	assert.match(prompt, /deploy --token \[redacted\]/);
});
