import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { registerRightsHandlers } from "../api/handlers/rights.ts";
import { canonicalJson, requestHash } from "../api/second-press.ts";
import type { AskChiefEngineerResult, AskChiefEngineerWiring } from "../control/activities/chief-engineer.ts";
import { createEngineerSteps } from "../control/activities/index.ts";
import { createRightsRequestLoop } from "../control/rights-request-loop.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { DANGEROUS_OPERATIONS } from "../rights/chief-engineer.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";
import { TEST_CALL_KEY } from "./test-call-key.ts";

// The Control Worker's loop over the right requests that wait for the chief engineer (temporal.md, the `AskChiefEngineer` row; governance.md "Rights",
// "Ordinary sessions"; api.md `POST /rights/requests`), on the real database and the real step, with a fake that implements the AgentAdapter
// interface in place of the model (tests/fake-engineer-adapter.ts). The second part is the permission-by-record case end to end: the real permission hook
// of the factory feature asks the real API handlers, and the engineer's answer comes from this loop instead of the hook running out its wait.
const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>, apiClient: ReturnType<typeof postgres>;
let control: Repo, api: Repo, db: ReturnType<typeof drizzle>;
const [project, task, requesterAgent, engineerAgent, worker, requesterRun, clauseRead, clauseTool, registryToken] = Array.from({ length: 9 }, () => randomUUID());

let adapter = new FakeEngineerAdapter();
const wiring = (): AskChiefEngineerWiring => ({ adapter, model: "fake-model", maxSeconds: 60, scratchDir: (id) => `scratch/${id}` });
const BOUND = { seconds: 30, windowSeconds: 90 };
/** The step as the Control Worker makes it (`createEngineerSteps`: with its deadline), and a loop over it: a new one is a restarted Control Worker. */
const loopOf = (extra: { batch?: number } = {}) => {
	const steps = createEngineerSteps(control, db, wiring(), { bounds: { AskChiefEngineer: BOUND, AnswerBlock: BOUND }, log: () => undefined });
	return createRightsRequestLoop({ repo: control, ask: (input) => steps.AskChiefEngineer(input), log: () => undefined, ...extra });
};
const resultOf = (round: Awaited<ReturnType<ReturnType<typeof loopOf>["pressOnce"]>>, requestId: string) => round.asked.find((entry) => entry.requestId === requestId)?.result;
const answersOf = async (requestId: string) => [...await admin`SELECT step, step_kind, answer, clause_id, reason, answer_run_id FROM right_answers WHERE request_id = ${requestId} ORDER BY step`];
const grantsOf = async (requestId: string) => [...await admin`SELECT id, task_id, participant, clause_id, ended_at FROM right_grants WHERE request_id = ${requestId}`];
const engineerRuns = async () => [...await admin`SELECT id, status, execution_id FROM task_runs WHERE role = 'chief_engineer' ORDER BY created_at`];
const noticesRaised = async () => (await admin`SELECT (SELECT count(*)::int FROM notifications) + (SELECT count(*)::int FROM outbox_events WHERE kind = 'notify') AS n`)[0]!.n as number;

// A request row, as the request path writes it (the handler writes it with af_api; the fields are the same).
let counter = 0;
const makeRequest = async (action: string, target: string, options: { taskId?: string; createdAt?: Date; runId?: string; hash?: string } = {}): Promise<string> => {
	const id = randomUUID();
	const taskId = options.taskId ?? task!;
	await admin`INSERT INTO right_requests(id,task_id,run_id,participant,action,target,conditions,reason,tried,request_hash,handling_task_id,created_at)
		VALUES (${id},${taskId},${options.runId ?? requesterRun!},'builder',${action},${target},null,'need it','nothing',${options.hash ?? requestHash(canonicalJson({ action, target, n: ++counter }))},${taskId},${options.createdAt ?? new Date()})`;
	return id;
};

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 4 });
	apiClient = postgres(handle.apiUrl, { max: 2 });
	db = drizzle(controlClient);
	control = createRepo(db);
	api = createRepo(drizzle(apiClient));
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'rights request loop')`;
	await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES
		(${requesterAgent!},'requester','fake','fake','{}'::jsonb,true,1,'{}'::jsonb), (${engineerAgent!},'engineer','fake','claude','{}'::jsonb,true,1,'{}'::jsonb)`;
	await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${worker!},'rl-machine','online',${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
	await admin`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id) VALUES (${task!},${project!},'RUNNING','owner',0,${"task-" + task})`;
	await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id,attempt_number) VALUES (${requesterRun!},${task!},'implementer',${requesterAgent!},'builder','running',${randomUUID()},1)`;
	await admin`INSERT INTO settings(key,value) VALUES ('registry.clauseMaxBytes','100000'::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	await admin`INSERT INTO settings(key,value) VALUES ('chiefEngineer.agentId', ${jsonb(engineerAgent)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	// The regulation: reading is allowed, and so is a call of the tool Bash (what the permission hook asks for below).
	await admin`INSERT INTO registry_records(id,kind,status,scope_type,action,target,reuse,problem,decision) VALUES
		(${clauseRead!},'rule','draft','global','read',null,'standing','reading project files','Reading a project file is allowed.'),
		(${clauseTool!},'rule','draft','global','tool','Bash','standing','running shell commands','Calling Bash is allowed.')`;
	const version = randomUUID();
	await admin`INSERT INTO regulation_versions(id,status,clauses,clauses_bytes) VALUES (${version},'draft',${jsonb([clauseRead, clauseTool])}::text::jsonb,100)`;
	await admin`UPDATE regulation_versions SET status = 'active' WHERE id = ${version}`;
	// A registry token bound to the requester's run: what the permission hook of a Factory run holds.
	const secret = `registry-${randomUUID()}`;
	await admin`INSERT INTO api_tokens (id, role, run_id, prefix, token_hash) VALUES (${registryToken!}, 'registry', ${requesterRun!}, ${secret.slice(0, 16)}, ${createHash("sha256").update(secret).digest("hex")})`;
});
after(async () => { await controlClient?.end(); await apiClient?.end(); await admin?.end(); });
// Every test starts with no request waiting and no engineer away: what a test left waiting is closed by a code answer, and the engineer's gate is open.
afterEach(async () => {
	adapter = new FakeEngineerAdapter();
	await admin`UPDATE agents SET configuration = '{}'::jsonb WHERE id = ${engineerAgent!}`;
	await admin`INSERT INTO right_answers(id,request_id,step,step_kind,answer,reason,answered_by)
		SELECT gen_random_uuid(), r.id, 1, 'code', 'refuse', 'test cleanup', '{"type":"code"}'::jsonb FROM right_requests r WHERE NOT EXISTS (SELECT 1 FROM right_answers a WHERE a.request_id = r.id)`;
});

describe("the loop asks the engineer about the requests that wait for it", () => {
	it("a waiting request is answered by one round; every later round writes and asks nothing more (one request, one answer, one run)", async () => {
		const request = await makeRequest("read", "docs/a.md");
		adapter.say({ answer: "grant", reason: "reading is covered", clause_id: clauseRead });
		const loop = loopOf();
		const first = resultOf(await loop.pressOnce(), request);
		assert.ok(first && first.outcome === "answered", JSON.stringify(first));
		assert.deepEqual([first.state, first.stepKind, first.clauseId, first.written], ["granted", "chief_engineer", clauseRead, true]);
		const starts = adapter.starts.length;
		for (let round = 0; round < 3; round++) assert.equal(resultOf(await loop.pressOnce(), request), undefined, "an answered request is not asked again");
		assert.equal(adapter.starts.length, starts);
		assert.deepEqual((await answersOf(request)).map((row) => [row.step_kind, row.answer, row.clause_id]), [["chief_engineer", "grant", clauseRead]]);
		const grants = await grantsOf(request);
		assert.deepEqual([grants.length, grants[0]!.task_id, grants[0]!.participant, grants[0]!.clause_id, grants[0]!.ended_at], [1, task, "builder", clauseRead, null], "the grant is written in the same transaction as the answer");
		assert.equal((await engineerRuns()).length, 1);
	});

	it("the engineer's refusal is a refused request and writes no grant", async () => {
		const request = await makeRequest("read", "docs/b.md");
		adapter.say({ answer: "refuse", reason: "not needed for this task" });
		const result = resultOf(await loopOf().pressOnce(), request);
		assert.ok(result && result.outcome === "answered");
		assert.deepEqual([result.state, result.stepKind], ["refused", "chief_engineer"]);
		assert.equal((await grantsOf(request)).length, 0);
	});

	it("a grant that the code check refuses (a clause that does not cover the request) is a code refusal, whatever the engineer said", async () => {
		const request = await makeRequest("write", "docs/c.md");
		adapter.say({ answer: "grant", reason: "close enough", clause_id: clauseRead });
		const result = resultOf(await loopOf().pressOnce(), request);
		assert.ok(result && result.outcome === "answered");
		assert.deepEqual([result.state, result.stepKind], ["refused", "code"]);
		assert.equal((await grantsOf(request)).length, 0);
	});

	for (const entry of DANGEROUS_OPERATIONS.filter((item) => item.dangerous).slice(0, 2)) {
		it(`the owner's list (${entry.id}) is handed to the owner by the code, the model is never asked, and the request is not asked again`, async () => {
			const request = await makeRequest(entry.actions[0]!, "main");
			adapter.say({ answer: "grant", reason: "the model would grant it", clause_id: clauseRead });
			const loop = loopOf();
			const result = resultOf(await loop.pressOnce(), request);
			assert.ok(result && result.outcome === "answered");
			assert.deepEqual([result.state, result.stepKind, result.ownerCall], ["call_owner", "code", true]);
			assert.equal(adapter.starts.length, 0);
			assert.equal(resultOf(await loop.pressOnce(), request), undefined, "a request that waits for the owner does not wait for the engineer");
			assert.equal((await grantsOf(request)).length, 0);
		});
	}

	it("a request that the request path already answered (a code answer) is not listed", async () => {
		const request = await makeRequest("read", "docs/d.md");
		await admin`INSERT INTO right_answers(id,request_id,step,step_kind,answer,reason,answered_by) VALUES (${randomUUID()},${request},1,'code','refuse','repeat of a refusal','{"type":"code"}'::jsonb)`;
		adapter.say({ answer: "grant", reason: "never asked", clause_id: clauseRead });
		assert.equal(resultOf(await loopOf().pressOnce(), request), undefined);
		assert.equal(adapter.starts.length, 0);
	});

	it("a request whose handling task was deleted is not asked", async () => {
		const gone = randomUUID();
		await admin`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id,deleted_at) VALUES (${gone},${project!},'CANCELLED','owner',0,${"task-" + gone},now())`;
		const request = await makeRequest("read", "docs/e.md", { taskId: gone });
		adapter.say({ answer: "grant", reason: "never asked", clause_id: clauseRead });
		assert.equal(resultOf(await loopOf().pressOnce(), request), undefined);
		assert.equal(adapter.starts.length, 0);
	});

	it("a request is answered also when it is older than the permission hook's wait: the hook gave up with \"still waiting\", the grant stands for the agent's next ask (governance.md)", async () => {
		const request = await makeRequest("read", "docs/f.md", { createdAt: new Date(Date.now() - 10 * 60_000) });
		adapter.say({ answer: "grant", reason: "covered", clause_id: clauseRead });
		const result = resultOf(await loopOf().pressOnce(), request);
		assert.ok(result && result.outcome === "answered" && result.state === "granted");
		assert.equal((await grantsOf(request)).length, 1);
	});
});

describe("restart, concurrency and an engineer that is away", () => {
	it("a Control Worker that restarts while the engineer is still thinking continues the same run: one run, one answer", async () => {
		const request = await makeRequest("read", "docs/g.md");
		const runsBefore = (await engineerRuns()).length;
		// The engineer is still thinking: the first Control Worker's round starts the run and finds it going.
		assert.deepEqual((await loopOf().pressOnce()).asked.map((entry) => [entry.requestId, entry.result.outcome]).filter(([id]) => id === request), [[request, "pending"]]);
		assert.equal(adapter.starts.length, 1);
		// A new process (a new loop and a new step over the same database) asks again: still going, still one run.
		assert.equal(resultOf(await loopOf().pressOnce(), request)?.outcome, "pending");
		assert.equal(adapter.starts.length, 1);
		adapter.say({ answer: "grant", reason: "covered", clause_id: clauseRead });
		const result = resultOf(await loopOf().pressOnce(), request);
		assert.ok(result && result.outcome === "answered" && result.written);
		assert.equal(adapter.starts.length, 1, "no second run of the engineer");
		assert.equal((await engineerRuns()).length - runsBefore, 1);
		assert.equal((await answersOf(request)).length, 1);
		assert.equal((await grantsOf(request)).length, 1);
	});

	it("two Control Workers asking at once write one answer, one grant and start one run", async () => {
		const request = await makeRequest("read", "docs/h.md");
		const runsBefore = (await engineerRuns()).length;
		adapter.say({ answer: "grant", reason: "covered", clause_id: clauseRead });
		const rounds = await Promise.all([loopOf().pressOnce(), loopOf().pressOnce(), loopOf().pressOnce()]);
		const answered = rounds.map((round) => resultOf(round, request)).filter((result): result is Extract<AskChiefEngineerResult, { outcome: "answered" }> => result?.outcome === "answered");
		assert.ok(answered.length >= 1);
		assert.equal(answered.filter((result) => result.written).length, 1, "exactly one call wrote the row");
		assert.equal(new Set(answered.map((result) => result.answerId)).size, 1, "all of them name the same row");
		assert.equal((await answersOf(request)).length, 1);
		assert.equal((await grantsOf(request)).length, 1);
		assert.equal((await engineerRuns()).length - runsBefore, 1);
	});

	it("an engineer that is away leaves the request waiting and tells nobody; when it is back the request is answered once", async () => {
		const request = await makeRequest("read", "docs/i.md");
		await admin`UPDATE agents SET configuration = ${jsonb({ gateBlocked: true, gateResetAt: "2999-01-01T00:00:00.000Z" })}::text::jsonb WHERE id = ${engineerAgent!}`;
		const loop = loopOf();
		const before = await noticesRaised();
		for (let round = 0; round < 3; round++) assert.deepEqual(resultOf(await loop.pressOnce(), request), { outcome: "waiting", reason: "engineer_unavailable" });
		assert.deepEqual(await answersOf(request), []);
		assert.equal(adapter.starts.length, 0);
		assert.equal(await noticesRaised(), before, "no notice and no message to the owner while the engineer is away (G13, G14)");
		await admin`UPDATE agents SET configuration = '{}'::jsonb WHERE id = ${engineerAgent!}`;
		adapter.say({ answer: "grant", reason: "covered", clause_id: clauseRead });
		const result = resultOf(await loop.pressOnce(), request);
		assert.ok(result && result.outcome === "answered" && result.written);
		assert.equal((await answersOf(request)).length, 1);
		assert.equal(await noticesRaised(), before, "the answer is a row, not a message (no notice type exists for a right request)");
	});

	it("an engineer whose answer cannot be used leaves the request waiting; the next round asks again with a new run", async () => {
		const request = await makeRequest("read", "docs/j.md");
		adapter.say("this is not a decision");
		const loop = loopOf();
		assert.deepEqual(resultOf(await loop.pressOnce(), request), { outcome: "waiting", reason: "unusable_answer" });
		assert.deepEqual(await answersOf(request), []);
		adapter.say({ answer: "grant", reason: "covered", clause_id: clauseRead });
		assert.equal(resultOf(await loop.pressOnce(), request)?.outcome, "answered");
		assert.equal((await answersOf(request)).length, 1);
	});
});

// A write of the engineer's answer that the database refuses (migration 0019 guard: "grant task has ended", "requesting agent suspended") must end the request,
// never leave it open for a paid engineer run every round. The class: an answer write refused by a database guard is not turned into a terminal answer.
describe("an answer the database refuses ends the request; no round launches a paid run again", () => {
	/** A task, its requester agent and requester run of their own, so ending the task or suspending the agent touches no other test. */
	const freshRequester = async (status = "RUNNING") => {
		const [taskId, agentId, runId] = [randomUUID(), randomUUID(), randomUUID()];
		await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES (${agentId},${"requester-" + agentId},'fake','fake','{}'::jsonb,true,1,'{}'::jsonb)`;
		await admin`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id) VALUES (${taskId},${project!},'RUNNING','owner',0,${"task-" + taskId})`;
		await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id,attempt_number) VALUES (${runId},${taskId},'implementer',${agentId},'builder','running',${randomUUID()},1)`;
		if (status !== "RUNNING") await admin`UPDATE tasks SET status = ${status} WHERE id = ${taskId}`;
		return { taskId, agentId, runId };
	};
	const suspend = (agentId: string) => admin`INSERT INTO rights_suspensions(id,agent_id,event_key) VALUES (${randomUUID()},${agentId},${randomUUID()})`;

	it("the task ends while the engineer thinks: the grant is refused by the database, the request ends as a code refusal with the reason, and later rounds start no run", async () => {
		const { taskId, runId } = await freshRequester();
		const request = await makeRequest("read", "docs/ended.md", { taskId, runId });
		adapter.say({ answer: "grant", reason: "covered", clause_id: clauseRead });
		adapter.onCollect = async () => { await admin`UPDATE tasks SET status = 'FAILED' WHERE id = ${taskId}`; };
		const loop = loopOf();
		const first = resultOf(await loop.pressOnce(), request);
		assert.ok(first && first.outcome === "answered", JSON.stringify(first));
		assert.deepEqual([first.state, first.stepKind], ["refused", "code"]);
		assert.match(first.reason ?? "", /grant task has ended/);
		for (let round = 0; round < 3; round++) await loop.pressOnce();
		assert.equal(adapter.starts.length, 1, "one paid run for the request, never one per round");
		assert.deepEqual((await answersOf(request)).map((row) => [row.step_kind, row.answer]), [["code", "refuse"]]);
		assert.equal((await grantsOf(request)).length, 0);
	});

	it("the requester is suspended while the engineer thinks: the same, a code refusal with the reason", async () => {
		const { taskId, agentId, runId } = await freshRequester();
		const request = await makeRequest("read", "docs/suspended-late.md", { taskId, runId });
		adapter.say({ answer: "grant", reason: "covered", clause_id: clauseRead });
		adapter.onCollect = async () => { await suspend(agentId); };
		const loop = loopOf();
		const first = resultOf(await loop.pressOnce(), request);
		assert.ok(first && first.outcome === "answered", JSON.stringify(first));
		assert.deepEqual([first.state, first.stepKind], ["refused", "code"]);
		assert.match(first.reason ?? "", /requesting agent suspended/);
		for (let round = 0; round < 2; round++) await loop.pressOnce();
		assert.equal(adapter.starts.length, 1);
	});

	it("a request whose task is already final is not listed, and the step itself refuses it by code without asking the model", async () => {
		const { taskId, runId } = await freshRequester("FAILED");
		const request = await makeRequest("read", "docs/final.md", { taskId, runId });
		adapter.say({ answer: "grant", reason: "never asked", clause_id: clauseRead });
		const loop = loopOf();
		assert.equal(resultOf(await loop.pressOnce(), request), undefined, "a final task's request does not wait for the engineer");
		const steps = createEngineerSteps(control, db, wiring(), { bounds: { AskChiefEngineer: BOUND, AnswerBlock: BOUND }, log: () => undefined });
		const direct = await steps.AskChiefEngineer({ requestId: request });
		assert.ok(direct.outcome === "answered", JSON.stringify(direct));
		assert.deepEqual([direct.state, direct.stepKind, direct.reason], ["refused", "code", "task ended"]);
		assert.equal(adapter.starts.length, 0);
	});

	it("a request of a suspended requester is refused by code before the model is asked", async () => {
		const { taskId, agentId, runId } = await freshRequester();
		await suspend(agentId);
		const request = await makeRequest("read", "docs/suspended.md", { taskId, runId });
		adapter.say({ answer: "grant", reason: "never asked", clause_id: clauseRead });
		const result = resultOf(await loopOf().pressOnce(), request);
		assert.ok(result && result.outcome === "answered", JSON.stringify(result));
		assert.deepEqual([result.state, result.stepKind, result.reason], ["refused", "code", "requesting agent suspended"]);
		assert.equal(adapter.starts.length, 0);
	});

	// A refusal about the state of the moment (the requester suspended) is not a judgement of the call: once the suspension is lifted the same call in the same
	// task is asked again, the engineer is asked and may grant it. The engineer's own refusal of a call still repeats (chief-engineer.test.ts).
	it("a refusal of the moment (suspended requester) is not repeated for the same call after the suspension is lifted", async () => {
		const { taskId, agentId, runId } = await freshRequester();
		const hash = requestHash(canonicalJson({ momentRefusal: randomUUID() }));
		const first = await makeRequest("read", "docs/lifted.md", { taskId, runId, hash });
		const suspensionId = randomUUID();
		await admin`INSERT INTO rights_suspensions(id,agent_id,event_key) VALUES (${suspensionId},${agentId},${randomUUID()})`;
		const loop = loopOf();
		const refused = resultOf(await loop.pressOnce(), first);
		assert.ok(refused && refused.outcome === "answered", JSON.stringify(refused));
		assert.deepEqual([refused.state, refused.stepKind, refused.reason], ["refused", "code", "requesting agent suspended"]);
		const restorer = randomUUID();
		await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id) VALUES (${restorer},${taskId},'chief_engineer',${engineerAgent!},'chief_engineer','finished',${randomUUID()})`;
		await admin`UPDATE rights_suspensions SET ended_at = now(), restored_by = ${jsonb({ type: "run", id: restorer })}::text::jsonb, restore_reason = 'test' WHERE id = ${suspensionId}`;
		const second = await makeRequest("read", "docs/lifted.md", { taskId, runId, hash });
		adapter.say({ answer: "grant", reason: "covered", clause_id: clauseRead });
		const again = resultOf(await loop.pressOnce(), second);
		assert.ok(again && again.outcome === "answered", JSON.stringify(again));
		assert.deepEqual([again.state, again.stepKind], ["granted", "chief_engineer"], "the engineer was asked, the earlier refusal of the moment was not copied");
		assert.equal(adapter.starts.length, 1);
	});

	it("a write that fails for another reason (the database is away) leaves the finished run collectable: the next round writes the same answer, with no second run", async () => {
		const request = await makeRequest("read", "docs/away.md");
		adapter.say({ answer: "grant", reason: "covered", clause_id: clauseRead });
		let broken = true;
		const away: Repo = { ...control, transaction: (operation) => broken ? Promise.reject(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" })) : control.transaction(operation) };
		const steps = createEngineerSteps(away, db, wiring(), { bounds: { AskChiefEngineer: BOUND, AnswerBlock: BOUND }, log: () => undefined });
		const loop = createRightsRequestLoop({ repo: control, ask: (input) => steps.AskChiefEngineer(input), log: () => undefined });
		assert.equal(resultOf(await loop.pressOnce(), request)?.outcome, "failed");
		broken = false;
		const second = resultOf(await loop.pressOnce(), request);
		assert.ok(second && second.outcome === "answered" && second.state === "granted", JSON.stringify(second));
		assert.equal(adapter.starts.length, 1, "the engineer's run was collected again, not launched again");
	});
});

// permission-by-record, end to end. The real hook program of the factory feature (features/factory/hooks/permission.ts) asks the real API handlers with the
// token of a run, over an in-process transport; its clock is fake and so is its sleep, and each sleep is one turn of the Control Worker's loop. Before the loop
// existed nothing called the step and the hook ran out its wait with "request still waiting" for every call.
type HookDependencies = { environment: () => Record<string, string | undefined>; transport: (url: string, init?: RequestInit) => Promise<Response>; clock: { now: () => number }; sleep: (ms: number) => Promise<void>; writeStdout: (line: string) => void; writeStderr: (line: string) => void };
type Hook = { runPermissionHook: (payload: Record<string, unknown>, dependencies: HookDependencies) => Promise<number>; PERMISSION_HOOK_TIMEOUT_SECONDS: number };
describe("permission-by-record: a hook request is answered by the engineer instead of timing out", () => {
	const handlers = new Map<string, (context: any) => Promise<{ status: number; body?: unknown }>>();
	const BASE = "https://factory.invalid/api/";
	let hook: Hook;
	before(async () => {
		registerRightsHandlers({ register: (method: string, path: string, handler: any) => { handlers.set(`${method} ${path}`, handler); } } as never, { repo: api, callKey: TEST_CALL_KEY });
		hook = await import(pathToFileURL(resolve(import.meta.dirname, "../../features/factory/hooks/permission.ts")).href) as Hook;
	});

	const transport: HookDependencies["transport"] = async (url, init) => {
		const path = url.slice(BASE.length);
		const method = init?.method ?? "GET";
		const [, id] = /^rights\/requests\/([^/]+)$/.exec(path) ?? [];
		const handler = handlers.get(id === undefined ? `${method} /${path}` : `${method} /rights/requests/{id}`);
		if (!handler) throw new Error(`no handler for ${method} ${path}`);
		const result = await handler({ identity: { id: registryToken, role: "registry" }, params: { id }, body: init?.body ? JSON.parse(String(init.body)) : undefined, request: { url: `/${path}` }, now: new Date() });
		return Response.json(result.body ?? null, { status: result.status });
	};

	/** Runs the hook for one call of a tool; `turn` is what happens in the Control Worker each time the hook sleeps between two polls. */
	const hookRun = async (tool: string, turn: (tick: number) => Promise<void>) => {
		let now = 0, tick = 0;
		const out: string[] = [], err: string[] = [];
		await hook.runPermissionHook({ tool_name: tool, tool_input: { command: "ls" } }, {
			environment: () => ({ AF_API_URL: BASE, AF_REGISTRY_TOKEN: "registry-secret", AF_TASK_RUN_ID: requesterRun! }),
			transport, clock: { now: () => now },
			sleep: async (ms) => { now += ms; tick += 1; await turn(tick); },
			writeStdout: (line) => out.push(line), writeStderr: (line) => err.push(line),
		});
		assert.equal(out.length, 1, err.join("\n"));
		const output = JSON.parse(out[0]!).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };
		return { decision: output.permissionDecision, reason: output.permissionDecisionReason, elapsedMs: now, ticks: tick };
	};
	const waitingRequests = async () => [...await admin`SELECT id FROM right_requests r WHERE r.action = 'tool' AND NOT EXISTS (SELECT 1 FROM right_answers a WHERE a.request_id = r.id)`].map((row) => row.id as string);

	it("the hook's request is answered by the engineer's grant within its wait: allow, with the grant written for the run's participant", async () => {
		const loop = loopOf();
		const run = await hookRun("Bash", async (tick) => {
			// The engineer thinks through the first turn and has its answer in the second.
			if (tick === 2) adapter.say({ answer: "grant", reason: "calling Bash is covered by the regulation", clause_id: clauseTool });
			await loop.pressOnce();
		});
		assert.equal(run.decision, "allow", run.reason);
		assert.match(run.reason, /answer to the right request/);
		assert.ok(run.elapsedMs < (hook.PERMISSION_HOOK_TIMEOUT_SECONDS - 10) * 1000, "answered inside the hook's wait, not at its end");
		assert.equal(adapter.starts.length, 1);
		const [request] = await admin`SELECT id FROM right_requests WHERE action = 'tool' AND target = 'Bash' ORDER BY created_at DESC LIMIT 1`;
		assert.deepEqual((await answersOf(request!.id)).map((row) => [row.step_kind, row.answer]), [["chief_engineer", "grant"]]);
		const grants = await grantsOf(request!.id);
		assert.equal(grants.length, 1, "the grant is written with the answer, for the participant of the run");
		assert.deepEqual([grants[0]!.task_id, grants[0]!.participant], [task, "builder"]);
		assert.equal((await waitingRequests()).length, 0, "nothing is left waiting");
	});

	it("the engineer's refusal denies the call, and an answer of call_owner leaves the owner's prompt", async () => {
		const refusing = loopOf();
		const denied = await hookRun("WebFetch", async (tick) => { if (tick === 1) adapter.say({ answer: "refuse", reason: "no clause allows a fetch" }); await refusing.pressOnce(); });
		assert.equal(denied.decision, "deny");
		assert.match(denied.reason, /refused/);
		adapter = new FakeEngineerAdapter();
		const handing = loopOf();
		const asked = await hookRun("Write", async (tick) => { if (tick === 1) adapter.say({ answer: "call_owner", reason: "not clear who may write" }); await handing.pressOnce(); });
		assert.equal(asked.decision, "ask");
	});

	it("without the loop the request waits out the hook's wait (denied as still waiting) and the answer comes later: the loop answers a request after the hook left it", async () => {
		const timedOut = await hookRun("Edit", async () => undefined);
		assert.equal(timedOut.decision, "deny");
		assert.match(timedOut.reason, /still waiting/);
		const [request] = await waitingRequests();
		assert.ok(request, "the request stays open: the agent asks for it again by its number");
		adapter.say({ answer: "grant", reason: "covered", clause_id: clauseRead });
		const result = resultOf(await loopOf().pressOnce(), request!);
		assert.ok(result && result.outcome === "answered");
		// What the agent finds when it asks by the number.
		const read = await transport(`${BASE}rights/requests/${request}`);
		assert.equal(((await read.json()) as { state: string }).state, "refused", "the engineer could not grant Edit with the clause of reading: a code refusal");
	});

	// The request path connects as af_api, which the trigger of right_answers (migration 0007, database.md "Rights tables") allows the `owner` step only: the
	// `code` step (the owner's list, a repeat of a refusal) is af_control's, written by the loop's step before any model call. These ran with the request path
	// writing the code step itself: the insert was refused for the role, the request failed and the hook said "unreachable".
	const requestOf = async (target: string) => (await admin`SELECT id FROM right_requests WHERE action = 'tool' AND target = ${target} ORDER BY created_at DESC LIMIT 1`)[0]!.id as string;

	it("a repeat of a refused call: the request path stays open under af_api and the loop's code step refuses it again, so the hook denies (not 'unreachable') and the model is not asked", async () => {
		const first = loopOf();
		const refused = await hookRun("NotebookEdit", async (tick) => { if (tick === 1) adapter.say({ answer: "refuse", reason: "no clause allows notebooks" }); await first.pressOnce(); });
		assert.equal(refused.decision, "deny");
		const starts = adapter.starts.length;
		const repeat = loopOf();
		const again = await hookRun("NotebookEdit", async () => { await repeat.pressOnce(); });
		assert.equal(again.decision, "deny", again.reason);
		assert.doesNotMatch(again.reason, /unreachable/);
		assert.match(again.reason, /was refused/);
		assert.equal(adapter.starts.length, starts, "a repeat of a refusal never reaches the model");
		assert.deepEqual((await answersOf(await requestOf("NotebookEdit"))).map((row) => [row.step_kind, row.answer, row.reason]), [["code", "refuse", "no clause allows notebooks"]]);
	});

	it("the request path itself writes no answer, for a repeat of a refusal or for the owner's list: the request is created open under af_api", async () => {
		const create = async (action: string, target: string) => {
			const made = await transport(`${BASE}rights/requests`, { method: "POST", body: JSON.stringify({ run_id: requesterRun, action, target, reason: "need", tried: "nothing" }) });
			assert.equal(made.status, 202, await made.clone().text());
			return (await made.json()) as { id: string; state: string };
		};
		const listed = await create("merge", "main");
		assert.equal(listed.state, "open");
		assert.deepEqual(await answersOf(listed.id), []);
		// A refused call, asked again in the same task: same action, target and conditions.
		const old = await create("read", "docs/repeat.md");
		await admin`INSERT INTO right_answers(id,request_id,step,step_kind,answer,reason,answered_by) VALUES (${randomUUID()},${old.id},1,'code','refuse','not needed','{"type":"code"}'::jsonb)`;
		const repeated = await create("read", "docs/repeat.md");
		assert.equal(repeated.state, "open");
		assert.deepEqual(await answersOf(repeated.id), []);
	});

	it("a request on the owner's list is answered call_owner by the loop's code step with no model call, and the hook-side read shows it", async () => {
		const made = await transport(`${BASE}rights/requests`, { method: "POST", body: JSON.stringify({ run_id: requesterRun, action: "publish", target: "release", reason: "ship it", tried: "nothing" }) });
		assert.equal(made.status, 202);
		const { id } = (await made.json()) as { id: string };
		adapter.say({ answer: "grant", reason: "the model would grant it", clause_id: clauseRead });
		const result = resultOf(await loopOf().pressOnce(), id);
		assert.ok(result && result.outcome === "answered");
		assert.deepEqual([result.state, result.stepKind, result.ownerCall, result.reason], ["call_owner", "code", true, "owner list"]);
		assert.equal(adapter.starts.length, 0);
		const read = await transport(`${BASE}rights/requests/${id}`);
		assert.equal(((await read.json()) as { state: string }).state, "call_owner");
	});
});
