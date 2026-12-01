import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { registerRunBriefHandler } from '../api/handlers/run-brief.ts';
import { createApiServer } from '../api/server.ts';
import { CONTRACT_VERSION } from '../contracts/contract-version.ts';
import { routes } from '../contracts/routes.ts';
import { runBriefSchema } from '../contracts/schemas/run-brief.ts';
import { migrate } from '../db/migrate.ts';
import { createRepo, type Repo } from '../db/repo/index.ts';
import { readRunBrief } from '../worker/client.ts';
import { connectBench, databaseBench, jsonb } from './database-bench.ts';

// `GET /runs/{execution_id}/brief` (api.md "Worker and artifact endpoints"): the assigned machine reads it, nobody else; every
// field comes from the records; a secret refuses it. The server runs as the API's own database role, so a missing grant fails here.
const bench = databaseBench(import.meta.url);
let sql: ReturnType<typeof connectBench>, apiSql: ReturnType<typeof connectBench>, repo: Repo, api: ReturnType<typeof createApiServer>, base: string;
const ids = { owner: randomUUID(), machineA: randomUUID(), machineB: randomUUID(), project: randomUUID(), otherProject: randomUUID(), agent: randomUUID(), task: randomUUID(), run: randomUUID(), execution: randomUUID() };
const tokens = new Map<string, string>();
const REPO_URL = 'https://example.invalid/brief-repo.git';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
// A GitHub token shape the shared scan knows (lib/secret-scan.ts github_token); built here so no real credential is in the source.
const FAKE_GITHUB_TOKEN = `ghp_${'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5'}`;

async function token(name: string, role: string, extra: { worker?: string; session?: string; owner?: string } = {}) {
  const prefix = `brief-${name}`, secret = randomUUID();
  await sql`INSERT INTO api_tokens (id, role, owner_id, worker_id, session_ref, prefix, token_hash) VALUES (${randomUUID()}, ${role}, ${extra.owner ?? null}, ${extra.worker ?? null}, ${extra.session ?? null}, ${prefix}, ${sha(secret)})`;
  tokens.set(name, `Bearer afk_${prefix}_${secret}`);
}

async function record(right: unknown, { reuse = 'standing', scope = 'global', project = null as string | null, machine = null as string | null } = {}) {
  const id = randomUUID();
  await sql`INSERT INTO registry_records(id,kind,authority,source,status,scope_type,project_id,machine_id,reuse,"right") VALUES (${id},'permission','owner','owner_button','draft',${scope},${project},${machine},${reuse},${jsonb(right)}::text::jsonb)`;
  await sql`UPDATE registry_records SET status='active' WHERE id=${id}`;
  return id;
}

async function assign(executionId: string, type: 'lifecycle_agent_assigned' | 'lifecycle_side_run_started', machineId: string, role?: string) {
  await sql`INSERT INTO task_events(id,task_id,event_type,actor_type,payload,dedupe_key) VALUES (${randomUUID()},${ids.task},${type},'workflow',${jsonb({ executionId, agentId: ids.agent, machineId, ...(role ? { role } : {}) })}::text::jsonb,${`key-${executionId}`})`;
}

// A side run as the workflow leaves it: the row names the machine (RecordRun), the event names the role the row cannot (review or settle).
async function sideRun(role: 'plan' | 'review' | 'settle', machineId = ids.machineA) {
  const executionId = randomUUID();
  await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status) VALUES (${randomUUID()},${ids.task},${role === 'plan' ? 'planner' : 'reviewer'},${ids.agent},${machineId},${executionId},'starting')`;
  await assign(executionId, 'lifecycle_side_run_started', machineId, role);
  return executionId;
}

const brief = async (who: string | null, executionId: string = ids.execution, contract: string | null = String(CONTRACT_VERSION)) => {
  const headers: Record<string, string> = {};
  if (who !== null) headers.authorization = tokens.get(who)!;
  if (contract !== null) headers['x-factory-contract'] = contract;
  const response = await fetch(`${base}/runs/${executionId}/brief`, { headers });
  return { status: response.status, text: await response.text(), get json() { return JSON.parse(this.text) as Record<string, any>; } };
};

before(async () => {
  const db = await bench;
  await migrate({ url: db.migratorUrl });
  sql = connectBench(db.migratorUrl);
  apiSql = connectBench(db.apiUrl);
  repo = createRepo(drizzle(apiSql));
  await sql`INSERT INTO owners (id, name) VALUES (${ids.owner}, 'Owner')`;
  await sql`INSERT INTO workers (id, machine_id) VALUES (${ids.machineA}, 'machine-a'), (${ids.machineB}, 'machine-b')`;
  await sql`INSERT INTO projects(id,name,repository_url,default_branch,settings) VALUES (${ids.project},'brief project',${REPO_URL},'main',${jsonb({ checks: [{ checkId: 'unit', command: 'npm', args: ['test'], timeoutSeconds: 900 }] })}::text::jsonb), (${ids.otherProject},'other brief project',null,null,'{}'::jsonb)`;
  await sql`INSERT INTO execution_policies (id, project_id, version, allowed_commands, allowed_directories, allowed_repositories, network, git_operations, confirmation_required, allowed_tools, max_run_seconds, created_by)
    VALUES (${randomUUID()}, ${ids.project}, 1, '{}', '{}', '{}', '{}', '{}', '{}', '{}', 600, ${ids.owner})`;
  await sql`INSERT INTO agents (id, name, provider, configuration) VALUES (${ids.agent}, 'brief agent', 'claude', ${jsonb({ model: 'model-from-record', gateBlocked: false })}::text::jsonb)`;
  await sql`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id,title,description,current_revision) VALUES (${ids.task},${ids.project},'ASSIGNED','owner',0,${'task-' + ids.task},'Add the thing','Plain description',1)`;
  await sql`INSERT INTO task_revisions(id,task_id,revision_number,requirements,acceptance_criteria,constraints,change_reason) VALUES (${randomUUID()},${ids.task},1,'Do the thing in the module.',${jsonb(['it works', 'it is tested'])}::text::jsonb,${jsonb({ platform: 'linux' })}::text::jsonb,'first')`;
  await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status,attempt_number) VALUES (${ids.run},${ids.task},'implementer',${ids.agent},${ids.machineA},${ids.execution},'starting',1)`;
  await assign(ids.execution, 'lifecycle_agent_assigned', ids.machineA);
  await token('machineA', 'worker', { worker: ids.machineA });
  await token('machineB', 'worker', { worker: ids.machineB });
  await token('agent', 'registry', { session: 'brief-session' });
  await token('owner', 'owner', { owner: ids.owner });
  api = createApiServer({ tokens: repo.tokens });
  registerRunBriefHandler(api, { repo });
  base = `http://127.0.0.1:${(await api.listen(0)).port}`;
});

after(async () => {
  await api?.close();
  await Promise.all([sql?.end(), apiSql?.end()]);
});

test('the assigned machine reads the brief, and the worker client accepts it as it stands', async () => {
  const standing = { action: 'tool', target: 'Bash', conditions: { commands: ['git status'] } };
  await record(standing);
  await record({ action: 'network', target: 'Docs.Example.Org', conditions: {} }, { scope: 'project', project: ids.project });
  const answer = await brief('machineA');
  assert.equal(answer.status, 200, answer.text);
  const body = answer.json;
  runBriefSchema.parse(body);
  // The wire is snake_case like every other worker route: no camelCase key is left on it.
  assert.deepEqual(Object.keys(body).filter(key => /[A-Z]/.test(key)), []);
  assert.deepEqual(Object.keys(body.checks[0]).filter(key => /[A-Z]/.test(key)), []);
  const read = readRunBrief(body);
  assert.deepEqual([read.runId, read.taskId, read.agentId, read.maxSeconds, read.extraNetworkHosts, read.checks], [body.run_id, body.task_id, body.agent_id, body.max_seconds, body.extra_network_hosts, [{ checkId: 'unit', command: 'npm', args: ['test'], timeoutSeconds: 900 }]], 'the worker client reads the snake_case wire into its own type');
  assert.equal(body.run_id, ids.run);
  assert.equal(body.task_id, ids.task);
  assert.equal(body.role, 'implement');
  assert.equal(body.agent_id, ids.agent);
  assert.equal(body.provider, 'claude');
  assert.equal(body.model, 'model-from-record');
  assert.equal(body.branch, `task/${ids.task}`);
  assert.equal(body.max_seconds, 600);
  assert.deepEqual(body.checks, [{ check_id: 'unit', command: 'npm', args: ['test'], timeout_seconds: 900 }]);
  for (const text of ['Task: Add the thing', 'Plain description', 'Do the thing in the module.', '- it works', '- it is tested', '"platform": "linux"']) assert.ok(body.prompt.includes(text), text);
  assert.deepEqual(body.rights.map((right: { action: string }) => right.action).sort(), ['network', 'tool']);
  assert.deepEqual(body.extra_network_hosts, ['docs.example.org']);
  assert.ok(body.rights.some((right: { target: string; conditions: unknown }) => right.target === 'Bash' && JSON.stringify(right.conditions) === JSON.stringify(standing.conditions)));
  const route = routes.find(entry => entry.method === 'GET' && entry.path === '/runs/{execution_id}/brief');
  assert.ok(route);
  const schema = route.responses[200];
  assert.ok(schema && typeof schema !== 'string');
  schema.parse(body);
});

test('another machine, an agent token, the owner and no token are refused; the contract version is checked', async () => {
  const refused = [await brief('machineB'), await brief('agent'), await brief('owner')];
  assert.deepEqual(refused.map(answer => answer.status), [403, 403, 403]);
  assert.deepEqual(refused.map(answer => answer.json.code), ['forbidden', 'forbidden', 'forbidden']);
  for (const answer of refused) assert.ok(!answer.text.includes('model-from-record') && !answer.text.includes('Do the thing'), 'a refusal carries none of the brief');
  assert.equal((await brief(null)).status, 401);
  // An execution that does not exist is the same answer as one that is not yours.
  assert.equal((await brief('machineA', randomUUID())).status, 403);
  assert.equal((await brief('machineA', 'not-a-uuid')).status, 403);
  assert.equal((await brief('machineA', ids.execution, null)).status, 426);
  assert.equal((await brief('machineA', ids.execution, '99')).status, 426);
});

test('the run row names the machine: a run recorded for no machine is nobody\'s, and the workflow\'s event must agree with the row', async () => {
  // No worker on the row: nobody's, whatever the events say.
  const unassigned = randomUUID();
  await sql`INSERT INTO task_runs(id,task_id,role,agent_id,execution_id,status) VALUES (${randomUUID()},${ids.task},'reviewer',${ids.agent},${unassigned},'starting')`;
  await assign(unassigned, 'lifecycle_side_run_started', ids.machineA, 'review');
  assert.equal((await brief('machineA', unassigned)).status, 403);
  // The row alone is enough for the implementer's run: the brief does not need the event.
  const rowOnly = randomUUID();
  await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status,attempt_number) VALUES (${randomUUID()},${ids.task},'implementer',${ids.agent},${ids.machineB},${rowOnly},'starting',2)`;
  assert.equal((await brief('machineB', rowOnly)).status, 200);
  assert.equal((await brief('machineB', rowOnly)).json.role, 'implement');
  assert.equal((await brief('machineA', rowOnly)).status, 403, 'the row holds machine B, so machine A is not the holder');
  // The event names another machine than the row: the records disagree, nobody gets the brief.
  const conflicting = await sideRun('review', ids.machineB);
  await sql`UPDATE task_runs SET worker_id = ${ids.machineA} WHERE execution_id = ${conflicting}`;
  assert.deepEqual([(await brief('machineA', conflicting)).status, (await brief('machineB', conflicting)).status], [403, 403]);
  // The event names a role the row cannot have (an implementer's row, a review role): the records disagree.
  const wrongRole = randomUUID();
  await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status,attempt_number) VALUES (${randomUUID()},${ids.task},'implementer',${ids.agent},${ids.machineA},${wrongRole},'starting',3)`;
  await assign(wrongRole, 'lifecycle_side_run_started', ids.machineA, 'review');
  assert.equal((await brief('machineA', wrongRole)).status, 403);
  // A reviewer row says neither review nor settle: with no event the role is unknown and no brief is given.
  const noEvent = randomUUID();
  await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status) VALUES (${randomUUID()},${ids.task},'reviewer',${ids.agent},${ids.machineA},${noEvent},'starting')`;
  assert.equal((await brief('machineA', noEvent)).status, 403);
});

test('the role and the branch come from the records of the run', async () => {
  const plan = await sideRun('plan'), review = await sideRun('review'), settle = await sideRun('settle');
  const planned = await brief('machineA', plan), reviewed = await brief('machineA', review), settled = await brief('machineA', settle);
  assert.deepEqual([planned.status, reviewed.status, settled.status], [200, 200, 200]);
  assert.deepEqual([planned.json.role, reviewed.json.role, settled.json.role], ['plan', 'review', 'settle']);
  assert.equal(planned.json.branch, `plan/${ids.task}`);
  assert.equal(reviewed.json.branch, `task/${ids.task}`);
  assert.equal(settled.json.branch, `task/${ids.task}`);
});

test('every field follows its record: model, time limit, checks, text, scope of the rights', async () => {
  const before = (await brief('machineA')).json;
  await sql`UPDATE agents SET configuration = ${jsonb({ model: 'another-model' })}::text::jsonb WHERE id = ${ids.agent}`;
  await sql`INSERT INTO execution_policies (id, project_id, version, allowed_commands, allowed_directories, allowed_repositories, network, git_operations, confirmation_required, allowed_tools, max_run_seconds, created_by)
    VALUES (${randomUUID()}, ${ids.project}, 2, '{}', '{}', '{}', '{}', '{}', '{}', '{}', 1200, ${ids.owner})`;
  await sql`UPDATE projects SET settings = ${jsonb({ checks: [{ checkId: 'lint', command: 'npm', args: ['run', 'lint'] }] })}::text::jsonb WHERE id = ${ids.project}`;
  await sql`INSERT INTO task_revisions(id,task_id,revision_number,requirements,acceptance_criteria,constraints,change_reason) VALUES (${randomUUID()},${ids.task},2,'Do the second thing.','[]'::jsonb,'{}'::jsonb,'changed')`;
  await sql`UPDATE tasks SET current_revision = 2 WHERE id = ${ids.task}`;
  const once = await record({ action: 'tool', target: 'WebFetch', conditions: {} }, { reuse: 'once' });
  const foreign = await record({ action: 'tool', target: 'NotebookEdit', conditions: {} }, { scope: 'project', project: ids.otherProject });
  await record({ action: 'tool', target: 'Write', conditions: {} }, { scope: 'global', machine: 'machine-b' });
  await record({ action: 'tool', target: 'Edit', conditions: {} }, { scope: 'global', machine: 'machine-a' });
  const after = (await brief('machineA')).json;
  assert.notEqual(before.model, after.model);
  assert.equal(after.model, 'another-model');
  assert.equal(after.max_seconds, 1200);
  assert.deepEqual(after.checks, [{ check_id: 'lint', command: 'npm', args: ['run', 'lint'] }]);
  assert.ok(after.prompt.includes('Do the second thing.') && !after.prompt.includes('Do the thing in the module.'));
  assert.ok(!after.prompt.includes('Acceptance criteria'), 'an empty list is left out');
  const targets = after.rights.map((right: { target: string }) => right.target);
  assert.ok(!targets.includes('WebFetch'), `a single-use record never enters a profile (${once})`);
  assert.ok(!targets.includes('NotebookEdit'), `a record of another project does not reach the run (${foreign})`);
  assert.ok(!targets.includes('Write'), 'a record for another machine does not reach the run');
  assert.ok(targets.includes('Bash'));
  assert.ok(targets.includes('Edit'), 'a record for this very machine reaches the run');
});

test('a suspended agent holds no right', async () => {
  const other = randomUUID(), task = randomUUID(), execution = randomUUID();
  await sql`INSERT INTO agents (id, name, provider, configuration) VALUES (${other}, 'suspended agent', 'codex', ${jsonb({ model: 'm' })}::text::jsonb)`;
  await sql`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id,title,current_revision) VALUES (${task},${ids.project},'ASSIGNED','owner',0,${'task-' + task},'Other task',1)`;
  await sql`INSERT INTO task_revisions(id,task_id,revision_number,requirements,acceptance_criteria,constraints,change_reason) VALUES (${randomUUID()},${task},1,'Text.','[]'::jsonb,'{}'::jsonb,'first')`;
  await sql`INSERT INTO task_runs(id,task_id,role,agent_id,worker_id,execution_id,status,attempt_number) VALUES (${randomUUID()},${task},'implementer',${other},${ids.machineA},${execution},'starting',1)`;
  await sql`INSERT INTO task_events(id,task_id,event_type,actor_type,payload,dedupe_key) VALUES (${randomUUID()},${task},'lifecycle_agent_assigned','workflow',${jsonb({ executionId: execution, agentId: other, machineId: ids.machineA })}::text::jsonb,'k')`;
  const live = await brief('machineA', execution);
  assert.equal(live.status, 200, live.text);
  assert.ok(live.json.rights.length > 0, 'the control: the same records give this agent rights while it is not suspended');
  assert.equal(live.json.provider, 'codex');
  await sql`INSERT INTO rights_suspensions(id,agent_id,event_key,reason) VALUES (${randomUUID()},${other},${randomUUID()},'owner_stop')`;
  const suspended = await brief('machineA', execution);
  assert.equal(suspended.status, 200, suspended.text);
  assert.deepEqual(suspended.json.rights, []);
  assert.deepEqual(suspended.json.extra_network_hosts, []);
});

test('what the run cannot start without is 409 brief_incomplete, never a default', async () => {
  const cases: [string, string, string][] = [
    ['an agent with no model', `UPDATE agents SET configuration = '{}'::jsonb WHERE id = '${ids.agent}'`, `UPDATE agents SET configuration = '{"model":"restored"}'::jsonb WHERE id = '${ids.agent}'`],
    ['malformed project checks', `UPDATE projects SET settings = '{"checks":[{"command":"npm"}]}'::jsonb WHERE id = '${ids.project}'`, `UPDATE projects SET settings = '{}'::jsonb WHERE id = '${ids.project}'`],
    ['an agent of a provider that has no worker adapter', `UPDATE agents SET provider = 'openai' WHERE id = '${ids.agent}'`, `UPDATE agents SET provider = 'claude' WHERE id = '${ids.agent}'`],
  ];
  assert.equal((await brief('machineA')).status, 200);
  for (const [name, breaks, fixes] of cases) {
    await sql.unsafe(breaks);
    const answer = await brief('machineA');
    assert.equal(answer.status, 409, name);
    assert.equal(answer.json.code, 'brief_incomplete', name);
    await sql.unsafe(fixes);
    assert.equal((await brief('machineA')).status, 200, `${name}: fixed`);
  }
});

test('a project with no checks gives an empty list', async () => {
  await sql`UPDATE projects SET settings = '{}'::jsonb WHERE id = ${ids.project}`;
  assert.deepEqual((await brief('machineA')).json.checks, []);
});

test('a secret in the task text refuses the whole brief, names no text and leaves one audit row', async () => {
  const marker = randomUUID();
  await sql`INSERT INTO task_revisions(id,task_id,revision_number,requirements,acceptance_criteria,constraints,change_reason) VALUES (${randomUUID()},${ids.task},3,${`Deploy with ${FAKE_GITHUB_TOKEN} please`},'[]'::jsonb,'{}'::jsonb,${marker})`;
  await sql`UPDATE tasks SET current_revision = 3 WHERE id = ${ids.task}`;
  const refused = await brief('machineA');
  assert.equal(refused.status, 422);
  assert.equal(refused.json.code, 'secret_detected');
  assert.ok(!refused.text.includes(FAKE_GITHUB_TOKEN) && !refused.text.includes('Deploy with'), 'the refusal carries none of the text');
  const rows = await sql`SELECT outcome, details FROM audit_log WHERE action = 'run.brief' AND details->>'reason' LIKE 'secret_detected%'`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, 'denied');
  assert.equal(rows[0]!.details.reason, 'secret_detected:github_token');
  assert.ok(!JSON.stringify(rows[0]).includes(FAKE_GITHUB_TOKEN));
  // A secret in a check command of the project is refused the same way.
  await sql`UPDATE tasks SET current_revision = 2 WHERE id = ${ids.task}`;
  assert.equal((await brief('machineA')).status, 200);
  await sql`UPDATE projects SET settings = ${jsonb({ checks: [{ checkId: 'unit', command: 'deploy', args: [`--token=${FAKE_GITHUB_TOKEN}`] }] })}::text::jsonb WHERE id = ${ids.project}`;
  assert.equal((await brief('machineA')).status, 422);
});

test('a worker asking for another machine\'s run leaves a denied audit row', async () => {
  const rows = await sql`SELECT outcome FROM audit_log WHERE action = 'run.brief' AND details->>'reason' = 'not_assigned'`;
  assert.ok(rows.length >= 1 && rows.every(row => row.outcome === 'denied'));
});
