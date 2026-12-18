import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { registerRightsHandlers } from '../api/handlers/rights.ts';
import { registerRunRegistryTokenHandler } from '../api/handlers/run-brief.ts';
import { createApiServer } from '../api/server.ts';
import { CONTRACT_VERSION } from '../contracts/contract-version.ts';
import { RUN_HOOK_TIMEOUT_SECONDS } from '../contracts/run-hook.ts';
import { routes } from '../contracts/routes.ts';
import { migrate } from '../db/migrate.ts';
import { createRepo, type Repo } from '../db/repo/index.ts';
import { connectBench, databaseBench } from './database-bench.ts';
import { TEST_CALL_KEY } from './test-call-key.ts';

// `POST /runs/{execution_id}/registry-token` (api.md "Worker and artifact endpoints"): the assigned machine gets the registry token of its
// run, nobody else; a second call revokes the first token; the token lives the run's time limit plus the hook's own wait. The token is
// proved by the real `POST /rights/check` of the same server. The server runs as the API's own database role, so a missing grant fails here.
const bench = databaseBench(import.meta.url);
let sql: ReturnType<typeof connectBench>, apiSql: ReturnType<typeof connectBench>, repo: Repo, api: ReturnType<typeof createApiServer>, base: string;
const ids = { owner: randomUUID(), machineA: randomUUID(), machineB: randomUUID(), project: randomUUID(), bareProject: randomUUID(), agent: randomUUID(), task: randomUUID(), bareTask: randomUUID(), run: randomUUID(), otherRun: randomUUID(), bareRun: randomUUID(), execution: randomUUID(), otherExecution: randomUUID(), bareExecution: randomUUID() };
const MAX_RUN_SECONDS = 600;
// The handler's clock: the test's own, so the expiry is exact. It is the real time at the start, so the tokens it makes are not expired for the server.
const clock = new Date();
const tokens = new Map<string, string>();
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

async function token(name: string, role: string, extra: { worker?: string; session?: string; owner?: string } = {}) {
  const prefix = `rrt-${name}`, secret = randomUUID();
  await sql`INSERT INTO api_tokens (id, role, owner_id, worker_id, session_ref, prefix, token_hash) VALUES (${randomUUID()}, ${role}, ${extra.owner ?? null}, ${extra.worker ?? null}, ${extra.session ?? null}, ${prefix}, ${sha(secret)})`;
  tokens.set(name, `Bearer afk_${prefix}_${secret}`);
}

const ask = async (who: string | null, executionId: string = ids.execution) => {
  const headers: Record<string, string> = { 'x-factory-contract': String(CONTRACT_VERSION) };
  if (who !== null) headers.authorization = tokens.get(who)!;
  const response = await fetch(`${base}/runs/${executionId}/registry-token`, { method: 'POST', headers });
  return { status: response.status, text: await response.text(), get json() { return JSON.parse(this.text) as Record<string, any>; } };
};

// What the run's hook does with the secret: asks the real rights check for a run.
const check = async (bearer: string, runId: string) => {
  const response = await fetch(`${base}/rights/check`, {
    method: 'POST', headers: { authorization: bearer, 'content-type': 'application/json' },
    body: JSON.stringify({ run_id: runId, action: 'tool', target: 'Bash' }),
  });
  return { status: response.status, text: await response.text() };
};

const liveTokensOf = async (runId: string) => await sql`SELECT id, role, name, created_by, expires_at, revoked_at FROM api_tokens WHERE run_id = ${runId} ORDER BY created_at, id`;

before(async () => {
  const db = await bench;
  await migrate({ url: db.migratorUrl });
  sql = connectBench(db.migratorUrl);
  apiSql = connectBench(db.apiUrl);
  repo = createRepo(drizzle(apiSql));
  await sql`INSERT INTO owners (id, name) VALUES (${ids.owner}, 'Owner')`;
  await sql`INSERT INTO workers (id, machine_id) VALUES (${ids.machineA}, 'machine-a'), (${ids.machineB}, 'machine-b')`;
  await sql`INSERT INTO projects(id,name,settings) VALUES (${ids.project},'token project','{}'::jsonb), (${ids.bareProject},'project without a policy','{}'::jsonb)`;
  await sql`INSERT INTO execution_policies (id, project_id, version, allowed_commands, allowed_directories, allowed_repositories, network, git_operations, confirmation_required, allowed_tools, max_run_seconds, created_by)
    VALUES (${randomUUID()}, ${ids.project}, 1, '{}', '{}', '{}', '{}', '{}', '{}', '{}', ${MAX_RUN_SECONDS}, ${ids.owner})`;
  await sql`INSERT INTO agents (id, name, provider, configuration) VALUES (${ids.agent}, 'token agent', 'claude', '{"model":"m"}'::jsonb)`;
  for (const [task, project] of [[ids.task, ids.project], [ids.bareTask, ids.bareProject]] as const) {
    await sql`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id,title,current_revision) VALUES (${task},${project},'ASSIGNED','owner',0,${'task-' + task},'Token task',1)`;
    await sql`INSERT INTO task_revisions(id,task_id,revision_number,requirements,acceptance_criteria,constraints,change_reason) VALUES (${randomUUID()},${task},1,'Text.','[]'::jsonb,'{}'::jsonb,'first')`;
  }
  // Two runs of machine A (the second is the "other run" a token must not reach), one of the project with no policy.
  for (const [run, execution, task, attempt] of [[ids.run, ids.execution, ids.task, 1], [ids.otherRun, ids.otherExecution, ids.task, 2], [ids.bareRun, ids.bareExecution, ids.bareTask, 1]] as const) {
    await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status,attempt_number) VALUES (${run},${task},'implementer',${ids.agent},${ids.machineA},${execution},'starting',${attempt})`;
  }
  await token('machineA', 'worker', { worker: ids.machineA });
  await token('machineB', 'worker', { worker: ids.machineB });
  await token('agent', 'registry', { session: 'rrt-session' });
  await token('owner', 'owner', { owner: ids.owner });
  api = createApiServer({ tokens: repo.tokens });
  registerRunRegistryTokenHandler(api, { repo, now: () => clock });
  registerRightsHandlers(api, { repo, now: () => clock, callKey: TEST_CALL_KEY });
  base = `http://127.0.0.1:${(await api.listen(0)).port}`;
});

after(async () => {
  await api?.close();
  await Promise.all([sql?.end(), apiSql?.end()]);
});

test('the assigned machine gets a registry token bound to its run, and the rights check accepts it for that run only', async () => {
  const answer = await ask('machineA');
  assert.equal(answer.status, 201, answer.text);
  const body = answer.json;
  assert.deepEqual(Object.keys(body).sort(), ['expires_at', 'run_id', 'secret', 'token_id']);
  assert.equal(body.run_id, ids.run);
  assert.match(body.secret, /^afk_[0-9a-f]{12}_[A-Za-z0-9_-]+$/);
  const route = routes.find(entry => entry.method === 'POST' && entry.path === '/runs/{execution_id}/registry-token');
  assert.ok(route);
  assert.deepEqual(route.roles, ['worker']);
  const schema = route.responses[201];
  assert.ok(schema && typeof schema !== 'string');
  schema.parse(body);
  const rows = await liveTokensOf(ids.run);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.id, rows[0]!.role, rows[0]!.name, rows[0]!.revoked_at], [body.token_id, 'registry', `run ${ids.run}`, null]);
  const workerToken = await sql`SELECT id FROM api_tokens WHERE prefix = 'rrt-machineA'`;
  assert.equal(rows[0]!.created_by, workerToken[0]!.id, 'created by the worker token that asked');
  const bearer = `Bearer ${body.secret}`;
  assert.equal((await check(bearer, ids.run)).status, 200, 'the token reaches the check of its own run');
  assert.equal((await check(bearer, ids.otherRun)).status, 403, 'and no other run');
  assert.equal((await check(bearer, randomUUID())).status, 403, 'nor a run that does not exist');
});

test('expires_at is now plus the run time limit of the policy plus the hook limit', async () => {
  const answer = await ask('machineA');
  assert.equal(answer.status, 201, answer.text);
  assert.equal(RUN_HOOK_TIMEOUT_SECONDS, 60);
  assert.equal(new Date(answer.json.expires_at).getTime(), clock.getTime() + (MAX_RUN_SECONDS + 60) * 1000);
  const rows = await liveTokensOf(ids.run);
  assert.equal(rows.at(-1)!.expires_at.getTime(), clock.getTime() + (MAX_RUN_SECONDS + 60) * 1000);
});

test('a second call revokes the first token of the run and leaves the runs of others alone', async () => {
  const other = await ask('machineA', ids.otherExecution);
  assert.equal(other.status, 201, other.text);
  const first = (await ask('machineA')).json;
  const second = (await ask('machineA')).json;
  assert.notEqual(first.token_id, second.token_id);
  assert.equal((await check(`Bearer ${first.secret}`, ids.run)).status, 401, 'the first secret is refused');
  assert.equal((await check(`Bearer ${second.secret}`, ids.run)).status, 200);
  assert.equal((await check(`Bearer ${other.json.secret}`, ids.otherRun)).status, 200, 'the token of the other run is untouched');
  const live = (await liveTokensOf(ids.run)).filter(row => row.revoked_at === null);
  assert.deepEqual(live.map(row => row.id), [second.token_id], 'a run has one live token');
});

test('another machine, an agent token, the owner, no token, a run that does not exist and a wrong contract are refused', async () => {
  const before = (await liveTokensOf(ids.run)).length;
  const refused = [await ask('machineB'), await ask('agent'), await ask('owner')];
  assert.deepEqual(refused.map(answer => answer.status), [403, 403, 403]);
  assert.deepEqual(refused.map(answer => answer.json.code), ['forbidden', 'forbidden', 'forbidden']);
  for (const answer of refused) assert.ok(!answer.text.includes('secret'), 'a refusal carries no secret');
  assert.equal((await ask(null)).status, 401);
  assert.equal((await ask('machineA', randomUUID())).status, 403);
  assert.equal((await ask('machineA', 'not-a-uuid')).status, 403);
  const old = await fetch(`${base}/runs/${ids.execution}/registry-token`, { method: 'POST', headers: { authorization: tokens.get('machineA')!, 'x-factory-contract': '99' } });
  assert.equal(old.status, 426);
  assert.equal((await liveTokensOf(ids.run)).length, before, 'a refused call makes no token');
  const denied = await sql`SELECT count(*)::int AS n FROM audit_log WHERE action = 'run.registry_token' AND outcome = 'denied'`;
  assert.ok(denied[0]!.n >= 3, 'a refusal of a worker is audited');
});

test('a project with no run time limit in its policy gets 409 and no token', async () => {
  const answer = await ask('machineA', ids.bareExecution);
  assert.equal(answer.status, 409, answer.text);
  assert.equal(answer.json.code, 'brief_incomplete');
  assert.equal((await liveTokensOf(ids.bareRun)).length, 0);
});

// The token is the run's own for the run's life: it lives to start + max_run_seconds + the hook's wait as a backstop, but a run that has ended no longer has a
// reason to call the registry, and a leaked secret must not file requests whose grants (per task and participant) would benefit the next run. Two guards:
// the database revokes the run's registry tokens in the statement that ends the run (a trigger on task_runs, so every path that finishes a run is covered),
// and the server refuses a registry token whose run is not live even if a token were left unrevoked.
for (const ended of ['finished', 'failed', 'died', 'cancelled']) {
  test(`the registry token of a run is revoked when the run becomes ${ended}`, async () => {
    const [run, execution] = [randomUUID(), randomUUID()];
    await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status,attempt_number) VALUES (${run},${ids.task},'implementer',${ids.agent},${ids.machineA},${execution},'running',${10 + ['finished', 'failed', 'died', 'cancelled'].indexOf(ended)})`;
    const minted = (await ask('machineA', execution)).json;
    const bearer = `Bearer ${minted.secret}`;
    assert.equal((await check(bearer, run)).status, 200, 'live while the run lives');
    await sql`UPDATE task_runs SET status = ${ended} WHERE id = ${run}`;
    assert.equal((await check(bearer, run)).status, 401, 'refused once the run has ended');
    assert.notEqual((await liveTokensOf(run))[0]!.revoked_at, null);
  });
}

test('a run that is still ending (cancelling) keeps its token, and a token left unrevoked on an ended run is refused by the check', async () => {
  const [run, execution] = [randomUUID(), randomUUID()];
  await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status,attempt_number) VALUES (${run},${ids.task},'implementer',${ids.agent},${ids.machineA},${execution},'running',20)`;
  const minted = (await ask('machineA', execution)).json;
  const bearer = `Bearer ${minted.secret}`;
  await sql`UPDATE task_runs SET status = 'cancelling' WHERE id = ${run}`;
  assert.equal((await check(bearer, run)).status, 200, 'a run that is being cancelled is still the hook\'s to ask for');
  // A token that was never revoked, as one written after the run ended (the trigger fires on the change of status, not on a later insert).
  const [endedRun, secret] = [randomUUID(), randomUUID()];
  await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status,attempt_number) VALUES (${endedRun},${ids.task},'implementer',${ids.agent},${ids.machineA},${randomUUID()},'finished',21)`;
  await sql`INSERT INTO api_tokens (id, role, run_id, prefix, token_hash) VALUES (${randomUUID()}, 'registry', ${endedRun}, 'rrt-ended', ${sha(secret)})`;
  assert.equal((await check(`Bearer afk_rrt-ended_${secret}`, endedRun)).status, 403, 'a registry token of an ended run files nothing');
  const response = await fetch(`${base}/rights/requests`, { method: 'POST', headers: { authorization: `Bearer afk_rrt-ended_${secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ run_id: endedRun, action: 'tool', target: 'Bash', reason: 'late', tried: 'none' }) });
  assert.equal(response.status, 403);
});

test('the audit rows name the run and the tokens, and never the secret', async () => {
  const answer = (await ask('machineA')).json;
  const rows = await sql`SELECT action, target_type, target_id, details, request_hash FROM audit_log WHERE action = 'token.create' AND target_id = ${answer.token_id}`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.target_type, 'token');
  assert.equal(rows[0]!.details.run_id, ids.run);
  assert.ok(Array.isArray(rows[0]!.details.revoked_token_ids) && rows[0]!.details.revoked_token_ids.length === 1, 'the revoked earlier token is named');
  const secretPart = answer.secret.split('_').slice(2).join('_');
  const everything = JSON.stringify(await sql`SELECT * FROM audit_log`);
  assert.ok(!everything.includes(secretPart), 'no audit row holds the secret');
  assert.ok(!everything.includes(answer.secret));
});
