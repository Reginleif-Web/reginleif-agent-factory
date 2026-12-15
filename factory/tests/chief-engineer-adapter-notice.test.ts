import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { AdapterError } from "../adapters/api.ts";
import { AnswerBlock, type AnswerBlockResult } from "../control/activities/answer-block.ts";
import { ENGINEER_ADAPTER_NOTICE_KEY } from "../control/activities/engineer-notice.ts";
import type { AskChiefEngineerWiring } from "../control/activities/engineer-run.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";

// The owner's decision: if no adapter can run for the chief engineer, the owner is told, not left waiting silently. An engineer that is
// merely away (not configured, a limit, suspended) stays quiet (G13); an adapter that refuses to start for a reason repeating will not
// change raises ONE open `infrastructure_unavailable` notice for the whole outage, keeps ONE run row however many rounds ask, and the first
// start that works resolves the notice. The real database and the real activity, a fake that implements the AgentAdapter interface.
const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>;
let control: Repo, db: ReturnType<typeof drizzle>;
const [project, engineerAgent, worker] = Array.from({ length: 3 }, () => randomUUID());
const clause = randomUUID();
const adapter = new FakeEngineerAdapter();
const wiring = (): AskChiefEngineerWiring => ({ adapter, model: "fake-model", maxSeconds: 60, scratchDir: (id) => `scratch/${id}` });
const answer = (taskId: string, withWiring = true): Promise<AnswerBlockResult> => AnswerBlock(control, db, withWiring ? wiring() : undefined, { taskId }, new Date());
const environmentFailed = (): AdapterError => new AdapterError("EnvironmentFailed", "environment checks not passed: claude.executable (fail: missing)");

const makeBlocked = async (): Promise<string> => {
	const id = randomUUID();
	await admin`INSERT INTO tasks(id,project_id,title,status,origin_type,depth,workflow_id,block_kind,block_handler,block_reason,current_revision)
		VALUES (${id},${project!},'blocked task','BLOCKED','owner',0,${"task-" + id},'scope','chief_engineer','the reason of the block',1)`;
	return id;
};
const notices = async () => [...await admin`SELECT state, occurrences, task_id FROM notifications WHERE dedup_key = ${ENGINEER_ADAPTER_NOTICE_KEY} ORDER BY first_raised_at`];
const runsOf = async (taskId: string) => [...await admin`SELECT status, error_code FROM task_runs WHERE task_id = ${taskId} AND role = 'chief_engineer' ORDER BY created_at`];

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 4 });
	db = drizzle(controlClient);
	control = createRepo(db);
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'engineer adapter notice')`;
	await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES (${engineerAgent!},'engineer','fake','claude','{}'::jsonb,true,1,'{}'::jsonb)`;
	await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${worker!},'notice-machine','online',${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
	await admin`INSERT INTO settings(key,value) VALUES ('registry.clauseMaxBytes','100000'::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	await admin`INSERT INTO settings(key,value) VALUES ('chiefEngineer.agentId', ${jsonb(engineerAgent)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	await admin`INSERT INTO registry_records(id,kind,status,scope_type,action,target,reuse,problem,decision) VALUES (${clause},'rule','draft','global','read',null,'standing','reading project files','Reading a project file is allowed.')`;
	const version = randomUUID();
	await admin`INSERT INTO regulation_versions(id,status,clauses,clauses_bytes) VALUES (${version},'draft',${jsonb([clause])}::text::jsonb,100)`;
	await admin`UPDATE regulation_versions SET status = 'active' WHERE id = ${version}`;
});
after(async () => { await controlClient?.end(); await admin?.end(); });

describe("an adapter that cannot run is the owner's to know", () => {

	it("a refused start raises one notice, however many rounds ask, and keeps one run row that is started again, not one row per round", async () => {
		const task = await makeBlocked();
		adapter.startError = environmentFailed();
		for (let round = 0; round < 3; round += 1) assert.deepEqual(await answer(task), { outcome: "waiting", reason: "adapter_error" });
		assert.deepEqual((await notices()).map((row) => [row.state, row.occurrences, row.task_id]), [["open", 1, null]]);
		assert.deepEqual(await runsOf(task), [{ status: "starting", error_code: null }]);
	});

	it("the first start that works resolves the notice and the same run goes on", async () => {
		const task = await makeBlocked();
		adapter.startError = environmentFailed();
		await answer(task);
		assert.equal((await notices()).filter((row) => row.state === "open").length, 1);
		adapter.startError = null;
		adapter.say({ answer: "Keep to the approved scope.", reason: "the requirements name no other module", clause_ids: [clause] });
		const result = await answer(task);
		assert.equal(result.outcome, "answered", JSON.stringify(result));
		assert.equal((await notices()).filter((row) => row.state === "open").length, 0);
		assert.equal((await runsOf(task)).length, 1);
	});

	it("a read that failed (Unclear) is asked again and tells nobody: it is not a reason repeating cannot fix", async () => {
		const before = (await notices()).length;
		const task = await makeBlocked();
		adapter.startError = new AdapterError("Unclear", "the execution folder cannot be read");
		assert.deepEqual(await answer(task), { outcome: "waiting", reason: "adapter_error" });
		adapter.startError = null;
		assert.equal((await notices()).length, before);
		assert.deepEqual((await runsOf(task)).map((row) => row.error_code), ["Unclear"]);
	});

	it("an engineer that is not configured at all stays quiet like an engineer that is away (G13); this process never runs that way, it refuses to start", async () => {
		const before = (await notices()).length;
		const task = await makeBlocked();
		assert.deepEqual(await answer(task, false), { outcome: "waiting", reason: "engineer_not_configured" });
		assert.equal((await notices()).length, before);
	});
});


describe("provider binding outage", () => {
	it("a switched Codex provider missing machine configuration raises an outage notice before the model is called", async () => {
		await admin`UPDATE notifications SET state='resolved', resolved_at=now() WHERE dedup_key=${ENGINEER_ADAPTER_NOTICE_KEY} AND state='open'`;
		const codexAgent = randomUUID();
		await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES (${codexAgent},'explicit codex engineer','openai','codex','{}'::jsonb,true,1,'{}'::jsonb)`;
		await admin`INSERT INTO settings(key,value) VALUES ('chiefEngineer.codexAgentId',${jsonb(codexAgent)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value=excluded.value`;
		await admin`UPDATE workers SET capabilities=${jsonb({ adapters: ["claude", "codex"] })}::text::jsonb WHERE id=${worker!}`;
		const task = await makeBlocked();
		const native = new FakeEngineerAdapter();
		const selected: AskChiefEngineerWiring = { ...wiring(), adapter: native, providerForExecution: async () => "codex", pinProviderForExecution: async () => { throw new AdapterError("EnvironmentFailed", "worker.json has no chiefEngineerCodex block"); } };
		assert.deepEqual(await AnswerBlock(control, db, selected, { taskId: task }, new Date()), { outcome: "waiting", reason: "adapter_error" });
		assert.equal(native.starts.length, 0);
		assert.equal((await notices()).filter((row) => row.state === "open").length, 1);
		assert.deepEqual(await runsOf(task), [{ status: "starting", error_code: null }]);
	});
});
