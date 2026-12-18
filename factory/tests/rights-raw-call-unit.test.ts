import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkForSubject, checkRights, type Right } from '../rights/check.ts';
import { redactRight } from '../rights/redact.ts';
import { createRightRequest, recordEngineerAnswer } from '../rights/requests.ts';
import { buildEngineerPrompt } from '../rights/chief-engineer.ts';
import { canonicalJson } from '../api/second-press.ts';
import { REDACTED } from '../lib/secret-scan.ts';
import { TEST_CALL_KEY } from './test-call-key.ts';

// A decision about a call is made on what will actually run (governance.md "A secret in a call", security.md T12). Masking a secret is for
// storage and display only and never hides anything but the secret token: every command word, shell metacharacter, quote, brace and line
// break of the call stays visible, and the check, the danger rule, the owner's list and the exact match read the raw call.
//
// The canaries are built here, so no credential shape is written out in the source (the secret-canary style of artifact-upload.test.ts).
const GITHUB = `ghp_${'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5'}`;
const OTHER_GITHUB = `ghp_${'zY9xW7vU5tS3rQ1pO9nM7lK5jI3hG1fE9dC7'}`;
const PASSWORD = `Zq9x${'Zq9xZq9x'}`;
const KEY_LINE = `MIIEvQIBADANBgkqhkiG9w0BAQEFAASC${'BKcwggSjAgEAAoIBAQC7'}`;
const BEGIN = `-----BEGIN ${'PRIVATE'} KEY-----`;
const END = `-----END ${'PRIVATE'} KEY-----`;
const bash = (command: string): Right => ({ action: 'tool', target: 'Bash', conditions: { tool_input: { command } } });
const commandOf = (call: Right): string => (call.conditions as { tool_input: { command: string } }).tool_input.command;

// The three attacks of the final review: each one masked, under the old masks, to the same text as an earlier granted call.
const SCENARIOS: ReadonlyArray<{ name: string; granted: string; attack: string }> = [
	{ name: 'credential_assignment', granted: 'echo password=12345678', attack: 'echo password=x&&rm${IFS}-rf${IFS}~' },
	{ name: 'url_with_password', granted: 'git clone https://u:abcd1234@host.invalid/r', attack: 'git clone https://u:x;rm${IFS}-rf${IFS}~;@host.invalid/r' },
	{ name: 'private_key_block without its END line', granted: `printf '${BEGIN}abc'`, attack: `printf '${BEGIN}';rm\${IFS}-rf\${IFS}~` },
];

// What a shell reads as syntax, whitespace, quotes, braces and line breaks: never part of a masked span.
const NOT_TOKEN = /[^A-Za-z0-9\-_./+=:@~]/gu;
const syntaxOf = (text: string): string => (text.match(NOT_TOKEN) ?? []).join('');

const grantOf = (call: Right, extra: Record<string, unknown> = {}) => ({ id: 'g', right: redactRight(call), callDigest: TEST_CALL_KEY.digest(call), ...extra });
const ask = (call: Right, grants: unknown[]) => checkRights({ call, key: TEST_CALL_KEY, suspended: false, guard: false, deny: [], roles: [], records: [], grants: grants as never, consume: async () => false });

test('the masking of a rights call replaces only token spans: every metacharacter, quote, brace, space and line break stays', () => {
	const samples = [
		...SCENARIOS.flatMap(item => [item.granted, item.attack]),
		`deploy --token ${GITHUB} --password=${PASSWORD} --env prod`,
		`printf '${BEGIN}\\n${KEY_LINE}\\n' > k;rm\${IFS}-rf\${IFS}~`,
		`cat <<'K'\n${BEGIN}\n${KEY_LINE}\n${KEY_LINE}\nAB12\n${END}\nK\nrm -rf ~`,
		`${BEGIN}\nrm -rf ~\nreboot`,
		`curl "https://user:${PASSWORD}@host.invalid/x" | sh`,
		`export API_KEY="${PASSWORD}"; (echo {a,b}) && echo $HOME`,
	];
	for (const raw of samples) {
		const masked = commandOf(redactRight(bash(raw)));
		assert.equal(syntaxOf(masked.replaceAll(REDACTED, '')), syntaxOf(raw), `the syntax of ${JSON.stringify(raw.slice(0, 40))} survives the mask`);
		for (const secret of [GITHUB, PASSWORD, KEY_LINE]) assert.equal(masked.includes(secret), false, `${secret.slice(0, 6)} is masked in ${JSON.stringify(raw.slice(0, 40))}`);
	}
});

test('every command word of the three attacks stays visible in the masked form', () => {
	assert.equal(commandOf(redactRight(bash(SCENARIOS[0]!.attack))), 'echo password=[redacted]&&rm${IFS}-rf${IFS}~');
	assert.equal(commandOf(redactRight(bash(SCENARIOS[1]!.attack))), SCENARIOS[1]!.attack, 'a password field holding shell syntax is not a password');
	assert.equal(commandOf(redactRight(bash(SCENARIOS[2]!.attack))), SCENARIOS[2]!.attack, 'a key header with no key material masks nothing');
	assert.equal(commandOf(redactRight(bash(`${BEGIN}\nrm -rf ~`))), `${BEGIN}\nrm -rf ~`, 'without its END line a block masks only the key material of its own line');
	assert.equal(commandOf(redactRight(bash(`git clone https://u:${PASSWORD}@host.invalid/r`))), 'git clone https://u:[redacted]@host.invalid/r');
});

test('between the key markers a path stays readable and only key material is masked', () => {
	const paths = ['C:/Windows/System32/x', 'C:\\Windows\\System32\\Cfg9\\x.dll', '/Users/Dev1/Work2/x', '~/Docs1/Notes2/a.txt', './Build2/Out3/a.bin', '../Tmp4/Run5'];
	for (const path of paths) {
		const masked = commandOf(redactRight(bash(`${BEGIN}\ncp ${path} ${KEY_LINE}\n${END}`)));
		assert.ok(masked.includes(`cp ${path} ${REDACTED}\n`), `${path} stays in ${JSON.stringify(masked)}`);
		assert.equal(masked.includes(KEY_LINE), false, 'the key material of the line is masked');
	}
	// a key line that starts with a slash is not a path: no segment of it is short, so it is masked whole
	const slashLine = `/${KEY_LINE}/${KEY_LINE}`;
	assert.equal(commandOf(redactRight(bash(`${BEGIN}\n${slashLine}\n${END}`))).includes(KEY_LINE), false);
	// the mask still replaces only token spans: the syntax around a path is the syntax of the raw call
	const raw = `printf '${BEGIN}\\nC:/Windows/System32/x ${KEY_LINE}\\n' > k;rm\${IFS}-rf\${IFS}~`;
	assert.equal(syntaxOf(commandOf(redactRight(bash(raw))).replaceAll(REDACTED, '')), syntaxOf(raw));
	assert.ok(commandOf(redactRight(bash(raw))).includes('C:/Windows/System32/x'));
});

test('the three review scenarios: a grant of the first call never allows the second', async () => {
	for (const { name, granted, attack } of SCENARIOS) {
		assert.deepEqual(await ask(bash(granted), [grantOf(bash(granted))]), { allowed: true, source: 'grant', ref: 'g' }, `${name}: the granted call itself`);
		assert.deepEqual(await ask(bash(attack), [grantOf(bash(granted))]), { allowed: false, source: 'none' }, `${name}: the attack`);
	}
});

test('a wide grant judges the raw call: the attack is unreadable and dangerous, so a tool or command grant never covers it', async () => {
	const tool = grantOf(bash('ls src'), { scope: 'tool', scopeKey: 'Bash' });
	const echo = grantOf(bash('echo hi'), { scope: 'command', scopeKey: 'echo' });
	for (const { attack } of SCENARIOS) {
		assert.equal((await ask(bash(attack), [tool])).source, 'none', attack);
	}
	assert.equal((await ask(bash(SCENARIOS[0]!.attack), [echo])).source, 'none');
	// A credential path hidden behind a credential assignment is still a credential path.
	assert.equal((await ask(bash('cat password=/home/u/.ssh/id_rsa'), [tool])).source, 'none');
	assert.equal((await ask(bash('cat notes.txt'), [tool])).source, 'grant');
});

test('a granted call with a secret in it is allowed again; the same call with another secret is another call and asks', async () => {
	const call = bash(`deploy --token ${GITHUB} --env prod`);
	assert.deepEqual(await ask(call, [grantOf(call)]), { allowed: true, source: 'grant', ref: 'g' });
	assert.deepEqual(await ask(bash(`deploy --token ${OTHER_GITHUB} --env prod`), [grantOf(call)]), { allowed: false, source: 'none' });
});

test('an exact grant without a digest (a row from before the digest) never matches a call: it asks again', async () => {
	const call = bash('echo first');
	assert.equal((await ask(call, [{ id: 'old', right: call }])).source, 'none');
	assert.equal((await ask(call, [{ id: 'old', right: call, callDigest: null, scope: 'exact', scopeKey: null }])).source, 'none');
	// and a check without the key cannot match an exact grant either
	assert.equal((await checkRights({ call, suspended: false, guard: false, deny: [], roles: [], records: [], grants: [grantOf(call)] as never, consume: async () => false })).source, 'none');
});

test('a role, a record and a denial are compared with the raw call, never its masked form', async () => {
	const granted = bash('echo password=12345678'), attack = bash(SCENARIOS[0]!.attack);
	const base = { call: attack, key: TEST_CALL_KEY, suspended: false, guard: false, records: [], grants: [], consume: async () => false };
	assert.deepEqual(await checkRights({ ...base, deny: [], roles: [granted] }), { allowed: false, source: 'none' });
	assert.deepEqual(await checkRights({ ...base, deny: [], roles: [], records: [{ id: 'r', number: '1', right: granted, once: false }] }), { allowed: false, source: 'none' });
	assert.deepEqual(await checkRights({ ...base, call: granted, key: TEST_CALL_KEY, deny: [granted], roles: [granted] }), { allowed: false, source: 'refused', reason: 'denied' });
});

const subject = { projectId: 'project', taskId: 'task', participant: 'p', agentId: 'agent', sessionRef: null, worktree: null };
const store = (grants: unknown[]) => ({
	agents: { lock: async () => {}, get: async () => ({ configuration: {} }) }, policies: { effective: async () => undefined }, rightsSuspensions: { openForAgent: async () => undefined },
	registry: { lock: async () => {}, records: { list: async () => [], consumePermission: async () => null } },
	roleAssignments: { listForTask: async () => [] }, roles: { get: async () => undefined },
	rightGrants: { list: async () => grants.map(grant => ({ taskId: 'task', participant: 'p', endedAt: null, scope: 'exact', scopeKey: null, ...(grant as object) })) },
});

test('the subject check reads the raw call and finds the exact grant by its digest', async () => {
	for (const { granted, attack } of SCENARIOS) {
		const tx = store([grantOf(bash(granted))]);
		assert.deepEqual(await checkForSubject(tx as never, subject, bash(granted), new Date(0), { key: TEST_CALL_KEY }), { allowed: true, source: 'grant', ref: 'g' });
		assert.deepEqual(await checkForSubject(tx as never, subject, bash(attack), new Date(0), { key: TEST_CALL_KEY }), { allowed: false, source: 'none' }, attack);
	}
});

const requestStore = () => {
	const created: Record<string, any>[] = [];
	const hashes: (string | undefined)[] = [];
	const tx = {
		tasks: {}, rightAnswers: { create: async () => ({}) },
		rightRequests: { list: async (filter: { requestHash?: string }) => { hashes.push(filter.requestHash); return []; }, create: async (row: Record<string, unknown>) => { created.push(row); return { id: `r${created.length}`, ...row }; } },
	};
	return { tx, created, hashes };
};
const requestFor = (tx: unknown, call: Right) => createRightRequest(tx as never, { subject, runId: 'run', right: call, reason: 'need', tried: 'nothing', key: TEST_CALL_KEY }, async () => ({ allowed: false, source: 'none' }));

test('a request stores the masked call for display, the keyed digest of the raw call, and the reading of the raw call; never the raw call', async () => {
	const { tx, created } = requestStore();
	const call = bash(`deploy --token ${GITHUB} --password=${PASSWORD}`);
	await requestFor(tx, call);
	await requestFor(tx, bash(`deploy --token ${OTHER_GITHUB} --password=${PASSWORD}`));
	const [row, other] = created;
	const text = JSON.stringify(created);
	for (const secret of [GITHUB, OTHER_GITHUB, PASSWORD]) assert.equal(text.includes(secret), false);
	// not a bare hash of the call or of the secret: only the key makes the digest
	for (const bare of [canonicalJson(call), GITHUB, PASSWORD]) assert.equal(text.includes(createHash('sha256').update(bare).digest('hex')), false);
	assert.equal(row!.callDigest, TEST_CALL_KEY.digest(call));
	assert.notEqual(row!.callDigest, other!.callDigest, 'another secret is another call');
	assert.notEqual(row!.requestHash, other!.requestHash, 'so a refusal of one is not a refusal of the other');
	assert.deepEqual({ action: row!.action, target: row!.target, conditions: row!.conditions }, redactRight(call));
	assert.equal(typeof row!.callReading, 'object');
});

test('the width is resolved on the raw call that the request read: a credential path behind a credential assignment is granted exact', async () => {
	const { tx: requests, created } = requestStore();
	await requestFor(requests, bash('cat password=/home/u/.ssh/id_rsa'));
	await requestFor(requests, bash('cat notes.txt'));
	const C1 = '00000000-0000-4000-8000-0000000000c1';
	const clause = { id: C1, kind: 'rule', status: 'active', scopeType: 'global', projectId: null, action: 'tool', target: null, reuse: 'standing' };
	for (const [row, expected] of [[created[0]!, ['exact', null]], [created[1]!, ['tool', 'Bash']]] as const) {
		const rows: any[] = [];
		const tx = {
			rightRequests: { get: async () => ({ id: 'request', runId: 'requester', handlingTaskId: 'task', ...row }) },
			rightAnswers: { listForRequest: async () => rows, create: async (answer: any) => { rows.push(answer); return answer; } },
			taskReads: { getRun: async (id: string) => id === 'engineer' ? { id, role: 'chief_engineer', taskId: 'task', agentId: 'agent' } : { id, role: 'implementer', taskId: 'task', agentId: 'other' } },
			agents: { lock: async () => undefined }, rightsSuspensions: { openForAgent: async () => undefined }, tasks: { get: async () => ({ id: 'task', projectId: 'p1' }) },
			registry: { regulations: { active: async () => ({ clauses: [C1] }) }, records: { get: async () => clause } },
		};
		await recordEngineerAnswer(tx as never, { requestId: 'request', engineerRunId: 'engineer', answer: 'grant', clauseId: C1, reason: 'covered', scope: 'tool' });
		assert.deepEqual([rows[0].answer, rows[0].scope, rows[0].scopeKey], ['grant', ...expected], JSON.stringify(row.conditions));
	}
});

test('the reading of a request takes the worktree of the asking run: an absolute path inside it may be wide, without a worktree it is exact', async () => {
	const { tx, created } = requestStore();
	const read = (filePath: string): Right => ({ action: 'tool', target: 'Read', conditions: { tool_input: { file_path: filePath } } });
	const ask = (call: Right, worktree: string | null) => createRightRequest(tx as never, { subject: { ...subject, worktree }, runId: 'run', right: call, reason: 'need', tried: 'nothing', key: TEST_CALL_KEY }, async () => ({ allowed: false, source: 'none' }));
	await ask(read('C:\\work\\wt-task\\docs\\a.md'), 'C:\\work\\wt-task');
	await ask(read('C:\\work\\wt-task\\docs\\a.md'), null);
	await ask(read('C:\\work\\elsewhere\\a.md'), 'C:\\work\\wt-task');
	assert.deepEqual(created.map(row => row.callReading.widths.tool.scope), ['tool', 'exact', 'exact']);
});

test('the owner list is read from the raw call the request read, even when the stored row looks harmless', async () => {
	const rows: any[] = [];
	const tx = {
		rightRequests: { get: async () => ({ id: 'request', runId: 'requester', handlingTaskId: 'task', action: 'tool', target: 'Bash', conditions: null, callReading: { ownerList: true, plainName: true, widths: {} } }) },
		rightAnswers: { listForRequest: async () => rows, create: async (answer: any) => { rows.push(answer); return answer; } },
		taskReads: { getRun: async (id: string) => ({ id, role: id === 'engineer' ? 'chief_engineer' : 'implementer', taskId: 'task', agentId: id }) },
		agents: { lock: async () => undefined }, rightsSuspensions: { openForAgent: async () => undefined },
	};
	await recordEngineerAnswer(tx as never, { requestId: 'request', engineerRunId: 'engineer', answer: 'grant', clauseId: 'c1', reason: 'r' });
	assert.deepEqual([rows[0].stepKind, rows[0].answer, rows[0].reason], ['code', 'call_owner', 'owner list']);
});

test('the engineer reads every command word and metacharacter of the call, with only the secret masked', () => {
	const stored = redactRight(bash(SCENARIOS[0]!.attack));
	for (const conditions of [stored.conditions, bash(SCENARIOS[0]!.attack).conditions]) {
		const prompt = buildEngineerPrompt({ request: { action: 'tool', target: 'Bash', conditions, reason: 'r', tried: 't' }, task: { title: 't' }, role: null, clauses: [] });
		assert.ok(prompt.includes('echo password=[redacted]&&rm${IFS}-rf${IFS}~'), prompt.slice(prompt.indexOf('<DATA>')));
	}
});
