// One decision point in a factory run (governance.md "Rights"): a call the run's profile does not allow outright is decided by the server's
// check of the run, the same check sessions use. Before this the run's own permission hook decided from the profile alone, so a grant of the
// chief engineer for an exact call or a command width never worked in a factory run (the call was denied again and asked again), and a tool
// width of a file tool entered the profile as the bare tool (Edit of `.env` inside the worktree allowed).
//
// End to end: the real API over HTTP (rights routes and the run's registry token route, real token authentication), the real test database,
// the real rights request loop with the chief engineer's step (a fake adapter in place of the model; the code that confirms the width is
// real), the real Claude profile builder and the real hook, both in process (with an injected clock, so a wait costs no time) and as the hook
// program Claude Code starts. No model is called.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import type { RunRegistry } from "../adapters/api.ts";
import { runHook } from "../adapters/claude/permission-hook.ts";
import { buildProfile, type ClaudeProfile } from "../adapters/claude/profile.ts";
import { registerRightsHandlers } from "../api/handlers/rights.ts";
import { registerRunRegistryTokenHandler } from "../api/handlers/run-brief.ts";
import { createApiServer } from "../api/server.ts";
import { CONTRACT_VERSION } from "../contracts/contract-version.ts";
import type { AskChiefEngineerWiring } from "../control/activities/chief-engineer.ts";
import { createEngineerSteps } from "../control/activities/index.ts";
import { createRightsRequestLoop } from "../control/rights-request-loop.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { claimPort } from "../deploy/port-retry.ts";
import { runRights } from "../rights/run-profile.ts";
import { execFileSyncHidden as execFileSync, spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { TEST_CALL_KEY } from "./test-call-key.ts";

const bench = databaseBench(import.meta.url);
const HOOK_SCRIPT = fileURLToPath(new URL("../adapters/claude/permission-hook.ts", import.meta.url));
const [project, task, requesterAgent, engineerAgent, worker, run, execution, workspace, clauseAnyTool, owner, workerToken, otherRun, otherExecution] = Array.from({ length: 13 }, () => randomUUID());
const PARTICIPANT = "builder";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const workerSecret = randomUUID();
const workerPrefix = `hookw-${randomUUID().slice(0, 8)}`;

let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>, apiClient: ReturnType<typeof postgres>;
let control: Repo, apiRepo: Repo, db: ReturnType<typeof drizzle>;
let server: ReturnType<typeof createApiServer>;
let base = "";
let scratch: Awaited<ReturnType<typeof makeScratch>> | undefined;
let worktree = "", files = "";
let registry: RunRegistry, otherRegistry: RunRegistry;
let adapter = new FakeEngineerAdapter();

const wiring = (): AskChiefEngineerWiring => ({ adapter, model: "fake-model", maxSeconds: 60, scratchDir: (id) => `scratch/${id}` });
const BOUND = { seconds: 30, windowSeconds: 90 };
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const loopOf = () => {
	const steps = createEngineerSteps(control, db, wiring(), { bounds: { AskChiefEngineer: BOUND, AnswerBlock: BOUND }, log: () => undefined });
	return createRightsRequestLoop({ repo: control, ask: (input) => steps.AskChiefEngineer(input), log: () => undefined });
};

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 4 });
	apiClient = postgres(handle.apiUrl, { max: 4 });
	db = drizzle(controlClient);
	control = createRepo(db);
	apiRepo = createRepo(drizzle(apiClient));
	scratch = await makeScratch("run-hook-registry-");
	worktree = path.join(scratch.path, "wt");
	files = path.join(scratch.path, "files");
	await Promise.all([fs.mkdir(path.join(worktree, "src"), { recursive: true }), fs.mkdir(files, { recursive: true })]);
	// A real repository with two commits: a command width on `git diff` is judged by asking git which files the call prints (rights/git-reads.ts),
	// and git answers nothing in a folder that is no repository (the call is then exact-only and asks).
	const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, env: GIT_ENV, encoding: "utf8" });
	git("init", "-q", "-b", "main");
	for (const text of ["one", "two"]) {
		await fs.writeFile(path.join(worktree, "src", "a.ts"), `export const note = "${text}";\n`);
		git("add", "-A");
		git("-c", "commit.gpgsign=false", "commit", "-q", "-m", text);
	}

	await admin`INSERT INTO owners(id) VALUES (${owner!})`;
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'run hook registry')`;
	await admin`INSERT INTO execution_policies (id, project_id, version, allowed_commands, allowed_directories, allowed_repositories, network, git_operations, confirmation_required, allowed_tools, max_run_seconds, created_by)
		VALUES (${randomUUID()}, ${project!}, 1, '{}', '{}', '{}', '{}', '{}', '{}', '{Bash,Edit,Read,Write}', 600, ${owner!})`;
	await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES
		(${requesterAgent!},'requester','claude','claude','{}'::jsonb,true,1,'{}'::jsonb), (${engineerAgent!},'engineer','fake','claude','{}'::jsonb,true,1,'{}'::jsonb)`;
	await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${worker!},'hook-machine','online',${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
	await admin`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id) VALUES (${task!},${project!},'RUNNING','owner',0,${"task-" + task})`;
	await admin`INSERT INTO workspaces(id,task_id,worker_id,worktree_path,state) VALUES (${workspace!},${task!},${worker!},${worktree},'in_use')`;
	await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id,attempt_number,workspace_id,worker_id) VALUES (${run!},${task!},'implementer',${requesterAgent!},${PARTICIPANT},'running',${execution!},1,${workspace!},${worker!})`;
	// A second run of the same task and participant (another attempt), whose own registry token the test mints below.
	await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id,attempt_number,workspace_id,worker_id) VALUES (${otherRun!},${task!},'implementer',${requesterAgent!},${PARTICIPANT},'running',${otherExecution!},2,${workspace!},${worker!})`;
	await admin`INSERT INTO settings(key,value) VALUES ('registry.clauseMaxBytes','100000'::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	await admin`INSERT INTO settings(key,value) VALUES ('chiefEngineer.agentId', ${jsonb(engineerAgent)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	// The regulation has one clause: a call of any tool (action `tool`, no target), which every grant below cites.
	await admin`INSERT INTO registry_records(id,kind,status,scope_type,action,target,reuse,problem,decision) VALUES
		(${clauseAnyTool!},'rule','draft','global','tool',NULL,'standing','calling a tool','Calling a tool of the run is allowed.')`;
	const version = randomUUID();
	await admin`INSERT INTO regulation_versions(id,status,clauses,clauses_bytes) VALUES (${version},'draft',${jsonb([clauseAnyTool])}::text::jsonb,200)`;
	await admin`UPDATE regulation_versions SET status = 'active' WHERE id = ${version}`;
	await admin`INSERT INTO api_tokens (id, role, worker_id, prefix, token_hash) VALUES (${workerToken!}, 'worker', ${worker!}, ${workerPrefix}, ${sha(workerSecret)})`;

	server = createApiServer({ tokens: apiRepo.tokens });
	registerRightsHandlers(server, { repo: apiRepo, callKey: TEST_CALL_KEY });
	registerRunRegistryTokenHandler(server, { repo: apiRepo });
	base = `http://127.0.0.1:${(await server.listen(0)).port}`;

	// The run's own registry token, minted by the server for the machine of the run, as the worker does right before it starts a Claude run.
	const mint = async (executionId: string): Promise<RunRegistry> => {
		const minted = await fetch(`${base}/runs/${executionId}/registry-token`, { method: "POST", headers: { authorization: `Bearer afk_${workerPrefix}_${workerSecret}`, "x-factory-contract": String(CONTRACT_VERSION) } });
		const body = await minted.json() as { run_id: string; secret: string };
		assert.equal(minted.status, 201, JSON.stringify(body));
		return { apiUrl: base, token: body.secret, runId: body.run_id };
	};
	registry = await mint(execution!);
	otherRegistry = await mint(otherExecution!);
});

after(async () => {
	await server?.close();
	await controlClient?.end();
	await apiClient?.end();
	await admin?.end();
	await disposeScratch(scratch);
});

const endGrants = () => admin`UPDATE right_grants SET ended_at = now(), ended_by = 'task_end' WHERE ended_at IS NULL`;
const closeWaiting = () => admin`INSERT INTO right_answers(id,request_id,step,step_kind,answer,reason,answered_by)
	SELECT gen_random_uuid(), r.id, 1, 'code', 'refuse', 'test cleanup', '{"type":"code"}'::jsonb FROM right_requests r WHERE NOT EXISTS (SELECT 1 FROM right_answers a WHERE a.request_id = r.id)`;
afterEach(async () => { await endGrants(); await closeWaiting(); adapter = new FakeEngineerAdapter(); });

/** The run's profile as the adapter builds it from the server's rights of the run (rights/run-profile.ts, adapters/claude/profile.ts). */
const profileNow = async (): Promise<ClaudeProfile> => {
	const rights = await runRights(control, { agentId: requesterAgent!, taskId: task!, participant: PARTICIPANT, projectId: project!, repository: null, machineId: null });
	return buildProfile({ role: "implement", rights, worktreePath: worktree, taskDir: files, protectedText: [path.join(scratch!.path, "executions")] }).profile;
};
const hookCall = (tool: string, input: Record<string, unknown>) => JSON.stringify({ tool_name: tool, tool_input: input, cwd: worktree });
const requestCount = async () => (await admin`SELECT count(*)::int AS n FROM right_requests`)[0]!.n as number;

type Outcome = { exitCode: number; decision: string; reason: string };
const read = (outcome: { exitCode: number | null; stdout: string }): Outcome => {
	const output = (JSON.parse(outcome.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput;
	return { exitCode: outcome.exitCode ?? -1, decision: output.permissionDecision, reason: output.permissionDecisionReason };
};

/** The hook in process, with real HTTP to the API and an injected clock: each sleep is one turn of the Control Worker's rights loop. */
const inProcess = async (tool: string, input: Record<string, unknown>, turn: (tick: number) => Promise<void> = async () => undefined, reg: RunRegistry = registry): Promise<Outcome> => {
	let now = 0, tick = 0;
	const profile = await profileNow();
	return read(await runHook(hookCall(tool, input), JSON.stringify(profile), JSON.stringify(reg), {
		transport: (url, init) => fetch(url, init), clock: { now: () => now }, sleep: async (ms) => { now += ms; tick += 1; await turn(tick); },
	}));
};

/** The hook program as Claude Code starts it: `node permission-hook.ts <profile.json> <registry.json>`, the call on stdin. */
const asProgram = async (tool: string, input: Record<string, unknown>, reg: RunRegistry = registry): Promise<Outcome> => {
	const profileFile = path.join(files, `profile-${randomUUID()}.json`);
	const registryFile = path.join(scratch!.path, `registry-${randomUUID()}.json`);
	await fs.writeFile(profileFile, JSON.stringify(await profileNow()));
	await fs.writeFile(registryFile, JSON.stringify(reg));
	const outcome = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
		const child = spawn(process.execPath, [HOOK_SCRIPT, profileFile, registryFile], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		let stdout = "", stderr = "";
		child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
		child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
		child.on("error", reject);
		child.on("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
		child.stdin.end(hookCall(tool, input));
	});
	// The two files are inside the scratch directory, which disposeScratch removes entry by entry at the end of the file.
	return read(outcome);
};

/** The engineer grants the waiting request with `scope` (none: exact), and the hook that asked is answered "allow". */
const granted = async (tool: string, input: Record<string, unknown>, scope?: string) => {
	const loop = loopOf();
	const outcome = await inProcess(tool, input, async (tick) => {
		if (tick === 2) adapter.say({ answer: "grant", reason: "an ordinary call, covered by the regulation", clause_id: clauseAnyTool, ...(scope ? { scope } : {}) });
		await loop.pressOnce();
	});
	assert.equal(outcome.decision, "allow", outcome.reason);
	assert.match(outcome.reason, /answer to the right request/u);
};
/** The real hook program allows the call at once by a live grant: no request, no engineer run. */
const coveredByGrant = async (tool: string, input: Record<string, unknown>) => {
	const requests = await requestCount(), starts = adapter.starts.length;
	const outcome = await asProgram(tool, input);
	assert.deepEqual([outcome.exitCode, outcome.decision], [0, "allow"], outcome.reason);
	assert.match(outcome.reason, /\(grant\)/u);
	assert.equal(await requestCount(), requests, "no new request");
	assert.equal(adapter.starts.length, starts, "no new engineer run");
};
/** The call is not covered: the hook asks (one new request) and, with nobody answering before its limit, denies "still waiting". */
const asked = async (tool: string, input: Record<string, unknown>) => {
	const requests = await requestCount();
	const outcome = await inProcess(tool, input);
	assert.equal(outcome.decision, "deny");
	assert.match(outcome.reason, /still waiting/u, `${tool} ${JSON.stringify(input)}`);
	assert.equal(await requestCount() - requests, 1, `${tool} ${JSON.stringify(input)}`);
	await closeWaiting();
};

describe("a factory run's hook asks the server for what its profile does not settle", () => {
	it("an exact grant: the repeated call is allowed by the run's real hook; another command asks", async () => {
		const call = { command: "npm run probe-exact -- --flag" };
		// Before any grant such a call asks (a refused request is refused again when repeated, so this is another call than the one granted next).
		await asked("Bash", { command: "npm run probe-exact -- --before" });
		await granted("Bash", call);
		assert.equal((await profileNow()).allowedTools.some((rule) => rule.startsWith("Bash")), false, "the grant never became a Bash rule of the profile");
		await coveredByGrant("Bash", call);
		await coveredByGrant("Bash", call);
		await asked("Bash", { command: "npm run probe-exact -- --flag2" });
	});

	it("a command width: the same program and subcommand with other arguments is allowed; another subcommand asks", async () => {
		await granted("Bash", { command: "git diff --stat" }, "command");
		await coveredByGrant("Bash", { command: "git diff HEAD~1 -- src/a.ts" });
		await coveredByGrant("Bash", { command: "git diff" });
		await asked("Bash", { command: "git log --oneline -2" });
	});

	it("a tool width of a file tool: inside the worktree allowed; .env and .vscode inside the worktree ask; never a bare rule in the profile", async () => {
		await granted("Edit", { file_path: path.join(worktree, "src", "first.ts"), old_string: "a", new_string: "b" }, "tool");
		const profile = await profileNow();
		assert.equal(profile.allowedTools.includes("Edit"), false, "the file tool width is not the bare tool in the profile");
		await coveredByGrant("Edit", { file_path: path.join(worktree, "src", "deep", "second.ts"), old_string: "x", new_string: "y" });
		await asked("Edit", { file_path: path.join(worktree, ".env"), old_string: "x", new_string: "probe-env" });
		await asked("Edit", { file_path: path.join(worktree, ".vscode", "settings.json"), old_string: "x", new_string: "probe-vscode" });
		const guarded = await asProgram("Edit", { file_path: path.join(worktree, ".git", "config"), old_string: "x", new_string: "y" });
		assert.deepEqual([guarded.exitCode, guarded.decision], [2, "deny"], "a guard of the profile is never lifted by a grant");
	});

	it("an unreachable factory denies, never allows", async () => {
		await granted("Bash", { command: "npm run probe-unreachable" });
		const closed = { ...registry, apiUrl: `http://127.0.0.1:${await claimPort()}` };
		const outcome = await asProgram("Bash", { command: "npm run probe-unreachable" }, closed);
		assert.deepEqual([outcome.exitCode, outcome.decision], [2, "deny"], outcome.reason);
		assert.match(outcome.reason, /unreachable/u);
		const wrongToken = await asProgram("Bash", { command: "npm run probe-unreachable" }, { ...registry, token: "afk_nothing_nothing" });
		assert.deepEqual([wrongToken.exitCode, wrongToken.decision], [2, "deny"], wrongToken.reason);
	});

	it("the token of another run is refused for this run, even for a call this run holds a grant for", async () => {
		const call = { command: "npm run probe-other-run" };
		await granted("Bash", call);
		// The token of the other run with this run's id, and this run's token with the other run's id: the server binds a token to one run.
		for (const stolen of [{ ...registry, token: otherRegistry.token }, { ...registry, runId: otherRegistry.runId }]) {
			const outcome = await asProgram("Bash", call, stolen);
			assert.deepEqual([outcome.exitCode, outcome.decision], [2, "deny"], outcome.reason);
			assert.doesNotMatch(outcome.reason, /Allowed/u);
		}
		await coveredByGrant("Bash", call);
	});
});
