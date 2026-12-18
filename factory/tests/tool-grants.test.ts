import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, after, before, beforeEach, describe, it } from "node:test";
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
import { TEST_CALL_KEY } from "./test-call-key.ts";
import { canonicalJson } from "../api/second-press.ts";

// A grant of the chief engineer is used by the next tool call (governance.md "Rights": the check order role, record, live grant; "Ordinary sessions":
// "an exact match or a grant answers allow"). The real permission hook of the factory feature asks the real API handlers over an in-process transport, the
// engineer's answer comes from the real rights request loop (a fake adapter in place of the model), the database is real. Before this the check returned
// `none` for every tool call and the hook made a new request, and a new engineer run, for each of them.
const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>, apiClient: ReturnType<typeof postgres>;
let control: Repo, api: Repo, db: ReturnType<typeof drizzle>;
const [project, task, requesterAgent, engineerAgent, worker, requesterRun, clauseTool, registryToken, clauseAnyTool, owner] = Array.from({ length: 10 }, () => randomUUID());
// A second run of the same participant that has a worktree (task_runs.workspace_id -> workspaces.worktree_path), with its own registry token. The
// path is invented and never made: the bound is read from the text, and links are resolved only where the folder exists.
const [worktreeRun, worktreeToken, workspace] = Array.from({ length: 3 }, () => randomUUID());
const WORKTREE = process.platform === "win32" ? `C:\\af-probe-worktrees\\${task}` : `/af-probe-worktrees/${task}`;
const inWorktree = (...parts: string[]) => [WORKTREE, ...parts].join(process.platform === "win32" ? "\\" : "/");
/** The run the hook calls for, and the registry token bound to it. */
let caller = { run: requesterRun!, token: registryToken! };
let benchHandle: Awaited<typeof bench>;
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
	const handle = benchHandle = await bench;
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
	// A second clause covers a call of any tool (action `tool`, no target): the width tests grant Read, Write and the like by it.
	await admin`INSERT INTO registry_records(id,kind,status,scope_type,action,target,reuse,problem,decision) VALUES
		(${clauseAnyTool!},'rule','draft','global','tool',NULL,'standing','calling a tool','Calling a tool of the session is allowed.')`;
	await admin`INSERT INTO owners(id) VALUES (${owner!})`;
	const version = randomUUID();
	await admin`INSERT INTO regulation_versions(id,status,clauses,clauses_bytes) VALUES (${version},'draft',${jsonb([clauseTool, clauseAnyTool])}::text::jsonb,200)`;
	await admin`UPDATE regulation_versions SET status = 'active' WHERE id = ${version}`;
	const secret = `registry-${randomUUID()}`;
	await admin`INSERT INTO api_tokens (id, role, run_id, prefix, token_hash) VALUES (${registryToken!}, 'registry', ${requesterRun!}, ${secret.slice(0, 16)}, ${createHash("sha256").update(secret).digest("hex")})`;
	await admin`INSERT INTO workspaces(id,task_id,worker_id,worktree_path,state) VALUES (${workspace!},${task!},${worker!},${WORKTREE},'in_use')`;
	await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id,attempt_number,workspace_id) VALUES (${worktreeRun!},${task!},'implementer',${requesterAgent!},'builder','running',${randomUUID()},2,${workspace!})`;
	const worktreeSecret = `registry-${randomUUID()}`;
	await admin`INSERT INTO api_tokens (id, role, run_id, prefix, token_hash) VALUES (${worktreeToken!}, 'registry', ${worktreeRun!}, ${worktreeSecret.slice(0, 16)}, ${createHash("sha256").update(worktreeSecret).digest("hex")})`;
	registerRightsHandlers({ register: (method: string, path: string, handler: any) => { handlers.set(`${method} ${path}`, handler); } } as never, { repo: api, callKey: TEST_CALL_KEY });
	hook = await import(pathToFileURL(resolve(import.meta.dirname, "../../features/factory/hooks/permission.ts")).href) as Hook;
});
after(async () => { await controlClient?.end(); await apiClient?.end(); await admin?.end(); });
// What a test left waiting is closed by a code answer, so the next test starts with nothing waiting (a refusal of one call is never a refusal of another).
afterEach(async () => {
	adapter = new FakeEngineerAdapter();
	await admin`INSERT INTO right_answers(id,request_id,step,step_kind,answer,reason,answered_by)
		SELECT gen_random_uuid(), r.id, 1, 'code', 'refuse', 'test cleanup', '{"type":"code"}'::jsonb FROM right_requests r WHERE NOT EXISTS (SELECT 1 FROM right_answers a WHERE a.request_id = r.id)`;
});

/** Every answer body the API gave the hook: one of the sinks of the secret-canary test. */
const wire: string[] = [];
const transport: HookDependencies["transport"] = async (url, init) => {
	const path = url.slice(BASE.length);
	const method = init?.method ?? "GET";
	const [, id] = /^rights\/requests\/([^/]+)$/.exec(path) ?? [];
	const handler = handlers.get(id === undefined ? `${method} /${path}` : `${method} /rights/requests/{id}`);
	if (!handler) throw new Error(`no handler for ${method} ${path}`);
	const result = await handler({ identity: { id: caller.token, role: "registry" }, params: { id }, body: init?.body ? JSON.parse(String(init.body)) : undefined, request: { url: `/${path}` }, now: new Date() });
	wire.push(JSON.stringify(result.body ?? null));
	return Response.json(result.body ?? null, { status: result.status });
};

/** What the hook wrote to its stdout and stderr: a sink of the secret-canary test. */
const hookText: string[] = [];
/** One call of a tool through the hook; `turn` is what the Control Worker does each time the hook sleeps between two polls. */
const hookRun = async (tool: string, input: Record<string, unknown>, turn: (tick: number) => Promise<void> = async () => undefined) => {
	let now = 0, tick = 0;
	const out: string[] = [], err: string[] = [];
	await hook.runPermissionHook({ tool_name: tool, tool_input: input }, {
		environment: () => ({ AF_API_URL: BASE, AF_REGISTRY_TOKEN: "registry-secret", AF_TASK_RUN_ID: caller.run }),
		transport, clock: { now: () => now },
		sleep: async (ms) => { now += ms; tick += 1; await turn(tick); },
		writeStdout: (line) => out.push(line), writeStderr: (line) => err.push(line),
	});
	hookText.push(...out, ...err);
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

// security.md T12, secret-canary over the rights request path: a secret typed into a tool call (a command line) is stored and sent nowhere, and the
// call it came in is still matched by its grant. The canaries are built here, so no credential shape is in the source.
const GITHUB = `ghp_${"aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5"}`;
const OTHER_GITHUB = `ghp_${"zY9xW7vU5tS3rQ1pO9nM7lK5jI3hG1fE9dC7"}`;
const PASSWORD = `Zq9x${"Zq9xZq9x"}`;
const CANARIES = [GITHUB, OTHER_GITHUB, PASSWORD];
const commandWith = (token: string, env = "prod") => `deploy --token ${token} --password=${PASSWORD} --env ${env}`;

describe("a secret in a tool call is stored and sent nowhere, and its grant still matches", () => {
	const sinks = async () => JSON.stringify({
		requests: await admin`SELECT * FROM right_requests`, answers: await admin`SELECT * FROM right_answers`, grants: await admin`SELECT * FROM right_grants`,
		audit: await admin`SELECT * FROM audit_log`, runs: await admin`SELECT profile_rights FROM task_runs`, events: await admin`SELECT * FROM task_events`,
		prompts: adapter.starts.map(start => start.prompt), starts: adapter.starts.map(start => start.rights), wire, hook: hookText,
	});
	const leaked = (text: string) => CANARIES.filter(canary => text.includes(canary));

	it("the request, the grant, the audit rows, the answers of the API, the hook's output and the engineer's prompt hold no secret; the same call is allowed by the grant", async () => {
		wire.length = 0; hookText.length = 0;
		await granted("Bash", { command: commandWith(GITHUB) });
		const [request] = await admin`SELECT conditions, reason, tried FROM right_requests WHERE action = 'tool' ORDER BY created_at DESC LIMIT 1`;
		assert.match(JSON.stringify(request!.conditions), /deploy --token \[redacted\]/, "the call is stored in its redacted form");
		assert.ok(adapter.starts.length > 0 && adapter.starts.every(start => start.prompt.includes("<DATA>")), "an engineer was asked");
		assert.deepEqual(leaked(await sinks()), [], "nothing stored or sent holds a canary");
		const requests = await requestCount(), starts = adapter.starts.length;
		const again = await hookRun("Bash", { command: commandWith(GITHUB) }, async () => { throw new Error("the hook waited: it made a request"); });
		assert.equal(again.decision, "allow");
		assert.match(again.reason, /\(grant\)/);
		assert.equal(await requestCount(), requests, "the repeat made no request");
		assert.equal(adapter.starts.length, starts, "and asked no engineer");
		assert.deepEqual(leaked(await sinks()), [], "the repeat left no canary either");
	});

	it("the grant matches by the keyed digest of the raw call: the request and the grant carry it, and no bare hash of the call or the secret is stored", async () => {
		await granted("Bash", { command: commandWith(GITHUB, "digest") });
		const raw = { action: "tool", target: "Bash", conditions: { tool_input: { command: commandWith(GITHUB, "digest") } } };
		const [row] = await admin`SELECT r.call_digest AS request_digest, g.call_digest AS grant_digest FROM right_requests r JOIN right_grants g ON g.request_id = r.id ORDER BY g.created_at DESC LIMIT 1`;
		assert.equal(row!.request_digest, TEST_CALL_KEY.digest(raw));
		assert.equal(row!.grant_digest, row!.request_digest, "the grant copies the digest of its request");
		const text = await sinks();
		for (const bare of [canonicalJson(raw), JSON.stringify(raw), GITHUB, PASSWORD]) assert.equal(text.includes(createHash("sha256").update(bare).digest("hex")), false, "a bare hash is not stored");
	});

	it("a call that differs only in the secret is another call and asks again; so does any other change", async () => {
		await granted("Bash", { command: commandWith(GITHUB, "staging") });
		const before = await requestCount();
		const other = await hookRun("Bash", { command: commandWith(OTHER_GITHUB, "staging") });
		assert.match(other.reason, /still waiting/);
		const changed = await hookRun("Bash", { command: `${commandWith(GITHUB, "staging")} --force` });
		assert.match(changed.reason, /still waiting/);
		assert.equal(await requestCount() - before, 2);
		assert.deepEqual(leaked(await sinks()), [], "the second secret is stored nowhere either");
	});

	it("a request that an earlier version stored with a secret is masked in the API answer and in the engineer's prompt", async () => {
		const id = randomUUID();
		await admin`INSERT INTO right_requests(id,task_id,run_id,participant,action,target,conditions,reason,tried,request_hash,handling_task_id)
			VALUES (${id},${task!},${requesterRun!},'builder','tool','Bash',${jsonb({ tool_input: { command: commandWith(GITHUB) } })}::text::jsonb,${`runs it with ${GITHUB}`},${`password = ${PASSWORD}`},${randomUUID()},${task!})`;
		const answer = handlers.get("GET /rights/requests/{id}")!;
		const read = await answer({ identity: { id: registryToken, role: "registry" }, params: { id }, request: { url: `/rights/requests/${id}` }, now: new Date() });
		assert.equal(read.status, 200);
		assert.deepEqual(leaked(JSON.stringify(read.body)), []);
		assert.match(JSON.stringify(read.body), /deploy --token \[redacted\]/);
		adapter.say({ answer: "refuse", reason: "not covered" });
		const loop = loopOf();
		for (let i = 0; i < 4; i++) await loop.pressOnce();
		const prompts = adapter.starts.map(start => start.prompt).filter(prompt => prompt.includes("deploy --token"));
		assert.ok(prompts.length > 0, "the engineer was asked about the request");
		assert.deepEqual(leaked(prompts.join("\n")), []);
	});
});


// The width of a grant (governance.md "The width of a grant"): the chief engineer chooses how wide its grant is, and the next calls of the same kind are
// allowed by it without a new request or a new engineer run. The same real hook, rights loop, API handlers and database as above; the engineer's words
// are scripted, the code that confirms them is not. Every call a test asks about is its own (a refused call asked again is a repeat, which has its own
// answer), and a test leaves no live grant and no waiting request behind.
describe("the width of a grant: the engineer chooses, the code confirms, the check applies it", () => {
	const endGrants = () => admin`UPDATE right_grants SET ended_at = now(), ended_by = 'task_end' WHERE ended_at IS NULL`;
	const closeWaiting = () => admin`INSERT INTO right_answers(id,request_id,step,step_kind,answer,reason,answered_by)
		SELECT gen_random_uuid(), r.id, 1, 'code', 'refuse', 'test cleanup', '{"type":"code"}'::jsonb FROM right_requests r WHERE NOT EXISTS (SELECT 1 FROM right_answers a WHERE a.request_id = r.id)`;
	beforeEach(async () => { await endGrants(); await closeWaiting(); });
	afterEach(async () => { await endGrants(); });
	const grantedAs = async (tool: string, input: Record<string, unknown>, scope: string | undefined, clause = clauseTool) => {
		adapter = new FakeEngineerAdapter(); // what the engineer said for the last request is not what it says for this one
		const loop = loopOf();
		const run = await hookRun(tool, input, async (tick) => {
			if (tick === 2) adapter.say({ answer: "grant", reason: "an ordinary call, covered by the regulation", clause_id: clause, ...(scope ? { scope } : {}) });
			await loop.pressOnce();
		});
		assert.equal(run.decision, "allow", `${run.reason} ${hookText.slice(-3).join(" ")}`);
	};
	const liveGrants = async () => (await admin`SELECT id, scope, scope_key, "right" FROM right_grants WHERE ended_at IS NULL ORDER BY created_at`) as unknown as Array<{ id: string; scope: string; scope_key: string | null; right: any }>;
	const widths = async () => (await liveGrants()).map(row => [row.scope, row.scope_key]);
	/** The call is answered by a live grant at once: no request, no engineer run, and the hook's reason names a grant. */
	const coveredAtOnce = async (tool: string, input: Record<string, unknown>) => {
		const requests = await requestCount(), starts = adapter.starts.length;
		const again = await hookRun(tool, input, async () => { throw new Error(`the hook waited: ${tool} ${JSON.stringify(input)} made a request`); });
		assert.equal(again.decision, "allow");
		assert.match(again.reason, /\(grant\)/);
		assert.equal(await requestCount(), requests, "no new request");
		assert.equal(adapter.starts.length, starts, "no new engineer run");
	};
	/** The call is not covered: the hook makes one new request and waits for it. */
	const asksAgain = async (tool: string, input: Record<string, unknown>) => {
		const before = await requestCount();
		const run = await hookRun(tool, input);
		assert.match(run.reason, /still waiting/, `${tool} ${JSON.stringify(input)}`);
		assert.equal(await requestCount() - before, 1, `${tool} ${JSON.stringify(input)}`);
		await closeWaiting();
	};

	it("command: the same program and subcommand with other arguments is allowed without a new request; another subcommand, program or tool asks", async () => {
		await grantedAs("Bash", { command: "git diff --stat" }, "command");
		assert.deepEqual(await widths(), [["command", "git diff"]]);
		assert.deepEqual((await liveGrants())[0]!.right, { action: "tool", target: "Bash", conditions: { tool_input: { command: "git diff --stat" } } }, "the right is the request's own call");
		// With no worktree known to the check, a diff that prints content is exact (rights/git-reads.ts); one that prints names is wide.
		await coveredAtOnce("Bash", { command: "git diff --stat HEAD~2 -- src/a.ts" });
		await coveredAtOnce("Bash", { command: "git diff --name-only" });
		await asksAgain("Bash", { command: "git diff" });
		await asksAgain("Bash", { command: "git status --short" });
		await asksAgain("Bash", { command: "ls -la /var/probe1" });
		await asksAgain("PowerShell", { command: "git diff --probe2" });
	});

	it("command: a compound command is never covered, even when its first part is; neither is a substitution or a redirection", async () => {
		await grantedAs("Bash", { command: "ls docs" }, "command");
		await coveredAtOnce("Bash", { command: "ls -la src/x" });
		// An absolute path: the worktree is not known to the check, so it is not proven inside it.
		for (const command of ["ls docs; rm -rf docs", "ls && git push", "ls | sh", "ls $(rm x)", "ls `rm x`", "ls > out.txt", "ls -la /tmp/outside-probe", "ls ../outside-probe"]) await asksAgain("Bash", { command }); // removal-guard: data-only
	});

	it("tool: any input of the tool is allowed for the rest of the task, and no other tool", async () => {
		await grantedAs("Read", { file_path: "docs/a.md" }, "tool", clauseAnyTool);
		assert.deepEqual(await widths(), [["tool", "Read"]]);
		await coveredAtOnce("Read", { file_path: "src/b.ts", offset: 3, limit: 10 });
		await coveredAtOnce("Read", { file_path: "other/c.txt" });
		await asksAgain("Grep", { pattern: "todo-probe3" });
		await asksAgain("Edit", { file_path: "docs/a.md", old_string: "a", new_string: "probe4" });
		await asksAgain("Read", { file_path: ".env" });
	});

	it("tool on a shell tool covers a line whose every part is on the allowlist, and nothing else", async () => {
		await grantedAs("Bash", { command: "ls src" }, "tool");
		await coveredAtOnce("Bash", { command: "pwd" });
		await coveredAtOnce("Bash", { command: "git log --oneline -3" });
		for (const command of ["rm -rf build", "git push origin task-branch", "curl https://example.invalid/x", "npm install left-pad", "cat .env", "ls; ls", "git reset --hard", "npm test -- --grep probe", "python -m pip install probe", "git grep -O probe"]) await asksAgain("Bash", { command }); // removal-guard: data-only
	});

	it("a dangerous call that the engineer grants with the width tool or command is stored exact, and that grant covers only that call", async () => {
		const cases: Array<[string, string]> = [["git push origin width-branch", "tool"], ["rm -rf build-width", "command"], ["ls docs; ls src", "command"], ["curl https://example.invalid/width", "tool"]]; // removal-guard: data-only
		for (const [command, scope] of cases) {
			await endGrants();
			await grantedAs("Bash", { command }, scope);
			assert.deepEqual(await widths(), [["exact", null]], `${scope} ${command}`);
			await coveredAtOnce("Bash", { command });
			await asksAgain("Bash", { command: `echo probe-${scope}-${command.length}` });
			await asksAgain("Bash", { command: `${command} --again` });
		}
	});

	// The path bound (governance.md "The path bound"): the check and the reading of a request both take the worktree of the calling run, so Claude's
	// usual absolute file_path inside it is covered by a tool width and a path outside it is not. A run without a worktree keeps absolute paths exact.
	describe("the worktree of the calling run bounds a wide grant", () => {
		beforeEach(() => { caller = { run: worktreeRun!, token: worktreeToken! }; });
		afterEach(() => { caller = { run: requesterRun!, token: registryToken! }; });

		it("Read and Edit with an absolute path inside the worktree are covered by a tool width; outside it, or at a secret in it, they ask", async () => {
			await grantedAs("Read", { file_path: inWorktree("docs", "bound-a.md") }, "tool", clauseAnyTool);
			await grantedAs("Edit", { file_path: inWorktree("src", "bound-a.ts"), old_string: "a", new_string: "b" }, "tool", clauseAnyTool);
			assert.deepEqual(await widths(), [["tool", "Read"], ["tool", "Edit"]], "the reading of each request knew the worktree");
			await coveredAtOnce("Read", { file_path: inWorktree("src", "deep", "bound-b.ts"), offset: 1, limit: 20 });
			await coveredAtOnce("Edit", { file_path: inWorktree("src", "bound-c.ts"), old_string: "x", new_string: "y" });
			const outside = process.platform === "win32" ? "C:\\af-probe-elsewhere\\bound-d.ts" : "/af-probe-elsewhere/bound-d.ts";
			await asksAgain("Read", { file_path: outside });
			await asksAgain("Edit", { file_path: outside, old_string: "x", new_string: "probe-outside" });
			await asksAgain("Read", { file_path: `${WORKTREE}-sibling${process.platform === "win32" ? "\\" : "/"}bound-e.ts` });
			await asksAgain("Edit", { file_path: inWorktree(".env"), old_string: "x", new_string: "probe-secret" });
		});

		it("the same grant does not cover the absolute path for a run without a worktree, nor once the worktree is cleaned", async () => {
			await grantedAs("Read", { file_path: inWorktree("docs", "bound-f.md") }, "tool", clauseAnyTool);
			caller = { run: requesterRun!, token: registryToken! };
			await asksAgain("Read", { file_path: inWorktree("docs", "bound-g.md") });
			await coveredAtOnce("Read", { file_path: "docs/bound-h.md" });
			caller = { run: worktreeRun!, token: worktreeToken! };
			await coveredAtOnce("Read", { file_path: inWorktree("docs", "bound-i.md") });
			await admin`UPDATE workspaces SET state = 'cleaned' WHERE id = ${workspace!}`;
			try {
				await asksAgain("Read", { file_path: inWorktree("docs", "bound-j.md") });
			} finally {
				await admin`UPDATE workspaces SET state = 'in_use' WHERE id = ${workspace!}`;
			}
		});

		it("a request without a worktree is read without one: an absolute path is stored exact even when a tool width is chosen", async () => {
			caller = { run: requesterRun!, token: registryToken! };
			await grantedAs("Read", { file_path: inWorktree("docs", "bound-k.md") }, "tool", clauseAnyTool);
			assert.deepEqual(await widths(), [["exact", null]]);
		});
	});

	it("no width named is exact, as before", async () => {
		await grantedAs("Bash", { command: "git log --oneline" }, undefined);
		assert.deepEqual(await widths(), [["exact", null]]);
		await coveredAtOnce("Bash", { command: "git log --oneline" });
		await asksAgain("Bash", { command: "git log -3" });
	});

	it("the owner sees the width in the grant list and revokes the grant: every call it covered asks again", async () => {
		await grantedAs("Bash", { command: "git show HEAD:src/a.ts" }, "command");
		await grantedAs("Read", { file_path: "revoke-a.ts" }, "tool", clauseAnyTool);
		await coveredAtOnce("Bash", { command: "git show HEAD:docs/b.md --stat" });
		await coveredAtOnce("Read", { file_path: "revoke-zzz.ts" });
		const identity = { id: registryToken, role: "owner", ownerId: owner };
		const list = await handlers.get("GET /rights/grants")!({ identity, params: {}, request: { url: "/rights/grants?state=live" }, now: new Date() });
		const items = (list.body as { items: Array<{ id: string; scope: string; scope_key: string | null }> }).items;
		assert.deepEqual(items.map(item => [item.scope, item.scope_key]).sort(), [["command", "git show"], ["tool", "Read"]]);
		for (const item of items) {
			const revoked = await handlers.get("POST /rights/grants/{id}/revoke")!({ identity, params: { id: item.id }, request: { method: "POST", url: `/rights/grants/${item.id}/revoke` }, requestId: randomUUID(), route: { path: "/rights/grants/{id}/revoke" }, now: new Date() });
			assert.equal(revoked.status, 200);
			assert.equal((revoked.body as { ended_by: string }).ended_by, "revocation");
		}
		assert.equal((await liveGrants()).length, 0);
		await asksAgain("Bash", { command: "git show HEAD~2 --name-only" });
		await asksAgain("Read", { file_path: "revoke-after.ts" });
	});

	it("the width survives a restart: new connections, new repositories and new handlers read it from the database", async () => {
		await grantedAs("Bash", { command: "git log --format=%h -2" }, "command");
		await grantedAs("Glob", { pattern: "**/*.ts" }, "tool", clauseAnyTool);
		await grantedAs("Bash", { command: "git log --oneline -1" }, undefined);
		await apiClient.end();
		apiClient = postgres(benchHandle.apiUrl, { max: 2 });
		api = createRepo(drizzle(apiClient));
		handlers.clear();
		registerRightsHandlers({ register: (method: string, path: string, handler: any) => { handlers.set(`${method} ${path}`, handler); } } as never, { repo: api, callKey: TEST_CALL_KEY });
		await coveredAtOnce("Bash", { command: "git log --stat -4" });
		await coveredAtOnce("Glob", { pattern: "docs/*.md", path: "docs" });
		await coveredAtOnce("Bash", { command: "git log --oneline -1" });
		await asksAgain("Bash", { command: "npm install restart-probe" });
	});

	// The final review: a decision about a call is made on what will actually run (governance.md "A secret in a call"). Under the old masks each attack
	// below masked to the same text as the call granted before it, matched that grant and ran.
	const ATTACKS: ReadonlyArray<[string, string]> = [
		["echo password=12345678", "echo password=x&&rm${IFS}-rf${IFS}~"],
		["git clone https://u:abcd1234@host.invalid/r", "git clone https://u:x;rm${IFS}-rf${IFS}~;@host.invalid/r"],
		[`printf '-----BEGIN ${"PRIVATE"} KEY-----abc'`, `printf '-----BEGIN ${"PRIVATE"} KEY-----';rm\${IFS}-rf\${IFS}~`],
	];

	it("the three review scenarios: after an exact grant of the first call the second one is asked, never allowed", async () => {
		for (const [first, attack] of ATTACKS) {
			await endGrants();
			await grantedAs("Bash", { command: first }, undefined);
			await coveredAtOnce("Bash", { command: first });
			await asksAgain("Bash", { command: attack });
		}
	});

	it("a wide grant judges the raw call: neither a tool nor a command grant covers an attack, nor a credential path behind a credential assignment", async () => {
		// The command grant first: once the tool grant is live it covers the second call, which then makes no request. Both calls are on the
		// allowlist (rights/grant-scope.ts), so both widths are stored as chosen.
		await grantedAs("Bash", { command: "git status --branch" }, "command");
		await grantedAs("Bash", { command: "echo wide" }, "tool");
		assert.deepEqual((await widths()).sort(), [["command", "git status"], ["tool", "Bash"]]);
		for (const [, attack] of ATTACKS) await asksAgain("Bash", { command: attack });
		await asksAgain("Bash", { command: "cat password=/home/u/.ssh/id_ed25519" });
	});

	it("the width of a call with a credential path behind a credential assignment is stored exact: the danger rule read the raw call", async () => {
		await grantedAs("Bash", { command: "cat password=/home/u/.ssh/id_rsa" }, "tool");
		assert.deepEqual(await widths(), [["exact", null]]);
	});

	it("the engineer and the API show every command word and metacharacter of the call, with only the secret masked", async () => {
		// A call of its own: the attacks above were refused at cleanup, and a repeat of a refused call is refused by the code, with no engineer.
		const attack = "echo password=q&&rm${IFS}-rf${IFS}~/prompt-probe";
		adapter = new FakeEngineerAdapter();
		await hookRun("Bash", { command: attack });
		const [request] = await admin`SELECT id, conditions FROM right_requests WHERE action = 'tool' ORDER BY created_at DESC LIMIT 1`;
		assert.equal((request!.conditions as { tool_input: { command: string } }).tool_input.command, "echo password=[redacted]&&rm${IFS}-rf${IFS}~/prompt-probe");
		const read = await handlers.get("GET /rights/requests/{id}")!({ identity: { id: registryToken, role: "registry" }, params: { id: request!.id }, request: { url: `/rights/requests/${request!.id}` }, now: new Date() });
		assert.match(JSON.stringify(read.body), /echo password=\[redacted\]&&rm\$\{IFS\}-rf\$\{IFS\}~\/prompt-probe/);
		assert.equal(JSON.stringify(read.body).includes("call_digest"), false, "the digest is the factory's own");
		adapter.say({ answer: "refuse", reason: "not covered" });
		const loop = loopOf();
		for (let i = 0; i < 4; i++) await loop.pressOnce();
		const prompts = adapter.starts.map(start => start.prompt).filter(prompt => prompt.includes("echo password="));
		assert.ok(prompts.length > 0, "the engineer was asked about the request");
		assert.ok(prompts.every(prompt => prompt.includes("echo password=[redacted]&&rm${IFS}-rf${IFS}~/prompt-probe")), prompts.join("\n"));
	});
});
