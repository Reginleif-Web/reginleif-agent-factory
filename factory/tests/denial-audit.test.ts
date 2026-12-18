// api.md "Audit": every denied request writes an audit_log row. The class is "a route refuses authority (401 or 403) and leaves no row",
// so the check goes through the real server wiring of every handler group (registerAllHandlers) and over several families of routes:
// the rights routes (a registry token of another run, a request in another run's name, a revoked token), an owner route met by an
// agent's token, a missing and an unknown credential, a worker's route that audits its own refusal (one row, not two), and an allowed call.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { registerAllHandlers } from "../api/handlers/register-all.ts";
import { createApiServer } from "../api/server.ts";
import { CONTRACT_VERSION } from "../contracts/contract-version.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo } from "../db/repo/index.ts";
import { connectBench, databaseBench } from "./database-bench.ts";
import { TEST_CALL_KEY } from "./test-call-key.ts";

const bench = databaseBench(import.meta.url);
const [project, task, agent, worker, runA, runB, executionA, executionB, workspace, workerToken, owner, ownerToken] = Array.from({ length: 12 }, () => randomUUID());
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const workerSecret = randomUUID(), ownerSecret = randomUUID();
const workerPrefix = `denw-${randomUUID().slice(0, 8)}`, ownerPrefix = `deno-${randomUUID().slice(0, 8)}`;

let admin: ReturnType<typeof connectBench>;
let client: ReturnType<typeof postgres>;
let server: ReturnType<typeof createApiServer>;
let base = "";
let tokenA = "", tokenB = "";

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	client = postgres(handle.apiUrl, { max: 4 });
	const repo = createRepo(drizzle(client));
	await admin`INSERT INTO owners(id) VALUES (${owner!})`;
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'denial audit')`;
	await admin`INSERT INTO execution_policies (id, project_id, version, allowed_commands, allowed_directories, allowed_repositories, network, git_operations, confirmation_required, allowed_tools, max_run_seconds, created_by)
		VALUES (${randomUUID()}, ${project!}, 1, '{}', '{}', '{}', '{}', '{}', '{}', '{Write}', 600, ${owner!})`;
	await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES (${agent!},'a','claude','claude','{}'::jsonb,true,1,'{}'::jsonb)`;
	await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${worker!},'denial-machine','online','{}'::jsonb)`;
	await admin`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id) VALUES (${task!},${project!},'RUNNING','owner',0,${"task-" + task})`;
	await admin`INSERT INTO workspaces(id,task_id,worker_id,worktree_path,state) VALUES (${workspace!},${task!},${worker!},'wt','in_use')`;
	for (const [run, execution, attempt] of [[runA, executionA, 1], [runB, executionB, 2]] as const) {
		await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id,attempt_number,workspace_id,worker_id) VALUES (${run!},${task!},'implementer',${agent!},'builder','running',${execution!},${attempt},${workspace!},${worker!})`;
	}
	await admin`INSERT INTO api_tokens (id, role, worker_id, prefix, token_hash) VALUES (${workerToken!}, 'worker', ${worker!}, ${workerPrefix}, ${sha(workerSecret)})`;
	await admin`INSERT INTO api_tokens (id, role, owner_id, prefix, token_hash) VALUES (${ownerToken!}, 'owner', ${owner!}, ${ownerPrefix}, ${sha(ownerSecret)})`;
	server = createApiServer({ tokens: repo.tokens });
	registerAllHandlers(server, repo, { callKey: TEST_CALL_KEY });
	base = `http://127.0.0.1:${(await server.listen(0)).port}`;
	const mint = async (execution: string): Promise<string> => {
		const answer = await fetch(`${base}/runs/${execution}/registry-token`, { method: "POST", headers: { authorization: `Bearer afk_${workerPrefix}_${workerSecret}`, "x-factory-contract": String(CONTRACT_VERSION) } });
		const body = await answer.json() as { secret: string };
		assert.equal(answer.status, 201, JSON.stringify(body));
		return body.secret;
	};
	tokenA = await mint(executionA!);
	tokenB = await mint(executionB!);
});

after(async () => {
	await server?.close();
	await client?.end();
	await admin?.end();
});

type Row = { action: string; outcome: string; actor_id: string | null; token_id: string | null; target_id: string | null; target_type: string | null; request_hash: string | null; details: Record<string, unknown> };
const rowsOf = async (requestId: string) => await admin`SELECT action, outcome, actor_id, token_id, target_id, target_type, request_hash, details FROM audit_log WHERE request_id = ${requestId}` as unknown as Row[];
/** One call with its own request id; the answer's status and the audit rows that carry that id. */
const call = async (token: string | undefined, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
	const requestId = randomUUID();
	const answer = await fetch(`${base}${path}`, {
		method, headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), "content-type": "application/json", "x-request-id": requestId, ...headers },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	await answer.arrayBuffer();
	return { status: answer.status, rows: await rowsOf(requestId), requestId };
};
const checkBody = (runId: string) => ({ run_id: runId, action: "tool", target: { target: "Write", conditions: { tool_input: { file_path: "x.js" } } } });
const denied = (answer: Awaited<ReturnType<typeof call>>, status: number, expect: { reason: string; credential: string; principal: boolean; target?: string; action?: string }) => {
	assert.equal(answer.status, status);
	assert.equal(answer.rows.length, 1, `exactly one audit row: ${JSON.stringify(answer.rows)}`);
	const row = answer.rows[0]!;
	assert.equal(row.outcome, "denied");
	if (expect.action) assert.equal(row.action, expect.action);
	assert.equal(row.details.status, status);
	assert.equal(row.details.reason, expect.reason);
	assert.equal(row.details.credential, expect.credential);
	assert.equal(typeof row.details.route, "string");
	assert.equal(row.token_id !== null, expect.principal, "the row names the token that was presented, when it is a known one");
	if (expect.target) assert.equal(row.target_id, expect.target);
	const text = JSON.stringify(row);
	for (const secret of [tokenA, tokenB, workerSecret, ownerSecret, "afk_"]) assert.equal(text.includes(secret), false, "no token text in the audit row");
};

describe("every refusal of authority writes one denied audit row", () => {
	it("a registry token of one run checks another run's rights: 403, one row naming the token and the target run", async () => {
		const answer = await call(tokenA, "POST", "/rights/check", checkBody(runB!));
		denied(answer, 403, { reason: "forbidden", credential: "registry", principal: true, target: runB, action: "POST /rights/check" });
	});

	it("a request of a right in another run's name: 403, one row, no right_request", async () => {
		const answer = await call(tokenA, "POST", "/rights/requests", { run_id: runB, action: "tool", target: "Write", reason: "I want to write there", tried: "nothing" });
		denied(answer, 403, { reason: "forbidden", credential: "registry", principal: true, target: runB, action: "POST /rights/requests" });
		assert.equal((await admin`SELECT 1 FROM right_requests WHERE run_id = ${runB!}`).length, 0);
	});

	it("an agent's token on an owner route: 403 role_not_allowed, one row", async () => {
		denied(await call(tokenA, "GET", "/system/audit"), 403, { reason: "role_not_allowed", credential: "registry", principal: true, action: "GET /system/audit" });
	});

	it("a revoked token (the end of its run): 401, one row naming the token", async () => {
		await admin`UPDATE api_tokens SET revoked_at = now() WHERE id = (SELECT id FROM api_tokens WHERE role = 'registry' AND run_id = ${runB!} AND revoked_at IS NULL LIMIT 1)`;
		denied(await call(tokenB, "POST", "/rights/check", checkBody(runB!)), 401, { reason: "credential_revoked", credential: "registry", principal: true });
	});

	it("an unknown credential and a missing one: 401, one row each, no actor, the kind of the credential and no text", async () => {
		denied(await call("not-a-token", "POST", "/rights/check", checkBody(runA!)), 401, { reason: "malformed_credential", credential: "malformed", principal: false });
		denied(await call(`afk_${ownerPrefix}_wrongsecret`, "POST", "/rights/check", checkBody(runA!)), 401, { reason: "unknown_credential", credential: "unknown", principal: false });
		denied(await call(undefined, "POST", "/rights/check", checkBody(runA!)), 401, { reason: "no_credential", credential: "none", principal: false });
	});

	it("the owner's token on a route of workers: one row with the owner as actor", async () => {
		const answer = await call(`afk_${ownerPrefix}_${ownerSecret}`, "GET", `/runs/${executionA}/brief`, undefined, { "x-factory-contract": String(CONTRACT_VERSION) });
		denied(answer, 403, { reason: "role_not_allowed", credential: "owner", principal: true });
		assert.equal(answer.rows[0]!.actor_id, owner);
	});

	it("a worker's own refusal (the brief of a run that is not its own) is one row, not two", async () => {
		const answer = await call(`afk_${workerPrefix}_${workerSecret}`, "GET", `/runs/${randomUUID()}/brief`, undefined, { "x-factory-contract": String(CONTRACT_VERSION) });
		assert.equal(answer.status, 403);
		assert.equal(answer.rows.length, 1);
		assert.equal(answer.rows[0]!.action, "run.brief");
	});

	// Whether a row is written never depends on the client's X-Request-Id: a fixed id repeated in a loop (inside the old 2 s window) is one row per denial.
	it("one fixed X-Request-Id over many denied calls: one row per call, for the server's own refusals (403 and 401)", async () => {
		const fixed = randomUUID();
		const total = 5;
		for (let i = 0; i < total; i++) {
			assert.equal((await call(tokenA, "GET", "/system/audit", undefined, { "x-request-id": fixed })).status, 403);
			assert.equal((await call(undefined, "GET", "/system/audit", undefined, { "x-request-id": fixed })).status, 401);
		}
		const rows = await rowsOf(fixed);
		assert.equal(rows.length, total * 2);
		assert.equal(rows.filter((row) => row.outcome === "denied").length, total * 2);
	});

	it("one fixed X-Request-Id over many refusals a route audits itself: still exactly one row per call", async () => {
		const fixed = randomUUID();
		const headers = { "x-factory-contract": String(CONTRACT_VERSION), "x-request-id": fixed };
		const total = 4;
		for (let i = 0; i < total; i++) {
			assert.equal((await call(`afk_${workerPrefix}_${workerSecret}`, "GET", `/runs/${randomUUID()}/brief`, undefined, headers)).status, 403);
		}
		const rows = await rowsOf(fixed);
		assert.equal(rows.length, total);
		assert.deepEqual([...new Set(rows.map((row) => row.action))], ["run.brief"]);
	});

	it("an allowed call writes no denied row", async () => {
		const answer = await call(tokenA, "POST", "/rights/check", checkBody(runA!));
		assert.equal(answer.status, 200);
		assert.deepEqual(answer.rows.filter((row) => row.outcome === "denied"), []);
	});
});
