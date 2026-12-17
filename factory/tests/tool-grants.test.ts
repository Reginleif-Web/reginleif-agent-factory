import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { registerRightsHandlers } from "../api/handlers/rights.ts";
import { createEngineerSteps } from "../control/activities/index.ts";
import type { AskChiefEngineerWiring } from "../control/activities/chief-engineer.ts";
import { createRightsRequestLoop } from "../control/rights-request-loop.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";

// A grant of the chief engineer is used by the next tool call (governance.md "Rights": the check order role, record, live grant; "Ordinary sessions":
// "an exact match or a grant answers allow"). The real permission hook of the factory feature asks the real API handlers over an in-process transport, the
// engineer's answer comes from the real rights request loop (a fake adapter in place of the model), the database is real. Before this the check returned
// `none` for every tool call and the hook made a new request, and a new engineer run, for each of them.
const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>, apiClient: ReturnType<typeof postgres>;
let control: Repo, api: Repo, db: ReturnType<typeof drizzle>;
const [project, task, requesterAgent, engineerAgent, worker, requesterRun, clauseTool, registryToken] = Array.from({ length: 8 }, () => randomUUID());
let adapter = new FakeEngineerAdapter();
const wiring = (): AskChiefEngineerWiring => ({ adapter, model: "fake-model", maxSeconds: 60, scratchDir: (id) => `scratch/${id}` });
const BOUND = { seconds: 30, windowSeconds: 90 };
const loopOf = () => {
	const steps = createEngineerSteps(control, db, wiring(), { bounds: { AskChiefEngineer: BOUND, AnswerBlock: BOUND }, log: () => undefined });
	return createRightsRequestLoop({ repo: control, ask: (input) => steps.AskChiefEngineer(input), log: () => undefined });
};

type HookDependencies = { environment: () => Record<string, string | undefined>; transport: (url: string, init?: RequestInit) => Promise<Response>; clock: { now: () => number }; sleep: (ms: number) => Promise<void>; writeStdout: (line: string) => void; writeStderr: (line: string) => void };
type Hook = { runPermissionHook: (payload: Record<string, unknown>, dependencies: HookDependencies) => Promise<number> };
const handlers = new Map<string, (context: any) => Promise<{ status: number; body?: unknown }>>();
const BASE = "https://factory.invalid/api/";
let hook: Hook;

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 4 });
	apiClient = postgres(handle.apiUrl, { max: 2 });
	db = drizzle(controlClient);
	control = createRepo(db);
	api = createRepo(drizzle(apiClient));
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'tool grants')`;
	await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES
		(${requesterAgent!},'requester','fake','fake','{}'::jsonb,true,1,'{}'::jsonb), (${engineerAgent!},'engineer','fake','claude','{}'::jsonb,true,1,'{}'::jsonb)`;
	await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${worker!},'tg-machine','online',${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
	await admin`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id) VALUES (${task!},${project!},'RUNNING','owner',0,${"task-" + task})`;
	await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id,attempt_number) VALUES (${requesterRun!},${task!},'implementer',${requesterAgent!},'builder','running',${randomUUID()},1)`;
	await admin`INSERT INTO settings(key,value) VALUES ('registry.clauseMaxBytes','100000'::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	await admin`INSERT INTO settings(key,value) VALUES ('chiefEngineer.agentId', ${jsonb(engineerAgent)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	// The regulation has one clause: a call of the tool Bash (clauses cover the action and the target, never the conditions).
	await admin`INSERT INTO registry_records(id,kind,status,scope_type,action,target,reuse,problem,decision) VALUES
		(${clauseTool!},'rule','draft','global','tool','Bash','standing','running shell commands','Calling Bash is allowed.')`;
	const version = randomUUID();
	await admin`INSERT INTO regulation_versions(id,status,clauses,clauses_bytes) VALUES (${version},'draft',${jsonb([clauseTool])}::text::jsonb,100)`;
	await admin`UPDATE regulation_versions SET status = 'active' WHERE id = ${version}`;
	const secret = `registry-${randomUUID()}`;
	await admin`INSERT INTO api_tokens (id, role, run_id, prefix, token_hash) VALUES (${registryToken!}, 'registry', ${requesterRun!}, ${secret.slice(0, 16)}, ${createHash("sha256").update(secret).digest("hex")})`;
	registerRightsHandlers({ register: (method: string, path: string, handler: any) => { handlers.set(`${method} ${path}`, handler); } } as never, { repo: api });
	hook = await import(pathToFileURL(resolve(import.meta.dirname, "../../features/factory/hooks/permission.ts")).href) as Hook;
});
after(async () => { await controlClient?.end(); await apiClient?.end(); await admin?.end(); });
// What a test left waiting is closed by a code answer, so the next test starts with nothing waiting (a refusal of one call is never a refusal of another).
afterEach(async () => {
	adapter = new FakeEngineerAdapter();
	await admin`INSERT INTO right_answers(id,request_id,step,step_kind,answer,reason,answered_by)
		SELECT gen_random_uuid(), r.id, 1, 'code', 'refuse', 'test cleanup', '{"type":"code"}'::jsonb FROM right_requests r WHERE NOT EXISTS (SELECT 1 FROM right_answers a WHERE a.request_id = r.id)`;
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

/** One call of a tool through the hook; `turn` is what the Control Worker does each time the hook sleeps between two polls. */
const hookRun = async (tool: string, input: Record<string, unknown>, turn: (tick: number) => Promise<void> = async () => undefined) => {
	let now = 0, tick = 0;
	const out: string[] = [], err: string[] = [];
	await hook.runPermissionHook({ tool_name: tool, tool_input: input }, {
		environment: () => ({ AF_API_URL: BASE, AF_REGISTRY_TOKEN: "registry-secret", AF_TASK_RUN_ID: requesterRun! }),
		transport, clock: { now: () => now },
		sleep: async (ms) => { now += ms; tick += 1; await turn(tick); },
		writeStdout: (line) => out.push(line), writeStderr: (line) => err.push(line),
	});
	assert.equal(out.length, 1, err.join("\n"));
	const output = JSON.parse(out[0]!).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };
	return { decision: output.permissionDecision, reason: output.permissionDecisionReason, ticks: tick };
};
const requestCount = async () => (await admin`SELECT count(*)::int AS n FROM right_requests WHERE action = 'tool'`)[0]!.n as number;
const granted = async (tool: string, input: Record<string, unknown>) => {
	const loop = loopOf();
	const run = await hookRun(tool, input, async (tick) => {
		if (tick === 2) adapter.say({ answer: "grant", reason: "calling Bash is covered by the regulation", clause_id: clauseTool });
		await loop.pressOnce();
	});
	assert.equal(run.decision, "allow", run.reason);
	assert.match(run.reason, /answer to the right request/);
};
const liveGrantOf = async (command: string) => (await admin`SELECT id FROM right_grants WHERE ended_at IS NULL AND "right"->'conditions'->'tool_input'->>'command' = ${command}`)[0]!.id as string;

describe("a tool call that a live grant covers is allowed without a new request", () => {
	it("the request carries the call's conditions, and the same call afterwards is allowed by the grant: no request, no engineer run", async () => {
		await granted("Bash", { command: "echo first" });
		const [request] = await admin`SELECT conditions, target FROM right_requests WHERE action = 'tool' AND target = 'Bash' ORDER BY created_at DESC LIMIT 1`;
		assert.deepEqual(request!.conditions, { tool_input: { command: "echo first" } }, "the stored request holds the conditions the hook sent");
		const [grant] = await admin`SELECT "right" FROM right_grants ORDER BY created_at DESC LIMIT 1`;
		assert.deepEqual(grant!.right, { action: "tool", target: "Bash", conditions: { tool_input: { command: "echo first" } } });
		const requests = await requestCount(), starts = adapter.starts.length;
		const again = await hookRun("Bash", { command: "echo first" }, async () => { throw new Error("the hook waited: it made a request"); });
		assert.equal(again.decision, "allow");
		assert.match(again.reason, /\(grant\)/);
		assert.equal(await requestCount(), requests, "no new request");
		assert.equal(adapter.starts.length, starts, "no new engineer run");
	});

	it("a call outside the grant (other input, other tool) asks as before: a new waiting request", async () => {
		await granted("Bash", { command: "echo second" });
		const before = await requestCount();
		const otherInput = await hookRun("Bash", { command: "echo second", extra: true });
		assert.equal(otherInput.decision, "deny");
		assert.match(otherInput.reason, /still waiting/);
		const otherTool = await hookRun("Write", { command: "echo second" });
		assert.match(otherTool.reason, /still waiting/);
		assert.equal(await requestCount() - before, 2, "each call that the grant does not cover is a request of its own");
	});

	it("a revoked grant asks again", async () => {
		await granted("Bash", { command: "echo third" });
		assert.ok(await api.rightGrants.end(await liveGrantOf("echo third"), { endedBy: "revocation" }));
		const before = await requestCount();
		const run = await hookRun("Bash", { command: "echo third" });
		assert.match(run.reason, /still waiting/);
		assert.equal(await requestCount() - before, 1);
	});

	it("a grant that ended with its task or session asks again", async () => {
		await granted("Bash", { command: "echo fourth" });
		assert.ok(await api.rightGrants.end(await liveGrantOf("echo fourth"), { endedBy: "task_end" }));
		const before = await requestCount();
		const run = await hookRun("Bash", { command: "echo fourth" });
		assert.match(run.reason, /still waiting/);
		assert.equal(await requestCount() - before, 1);
	});
});
