// The live driver's chief engineer port (runs C1 to C4) over the REAL control path, AskChiefEngineer and AnswerBlock, against a real
// disposable database and a FAKE adapter in place of Claude: no provider program is started. Time is virtual (the clock's sleep moves it).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { AdapterError } from "../adapters/api.ts";
import type { AskChiefEngineerWiring } from "../control/activities/engineer-run.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import type { LiveClock } from "../measure/live/clock.ts";
import { ADMIN_URL_ENV, checkEngineerEnv, CONTROL_URL_ENV, WORKING_DATABASE_PORT } from "../measure/live/engineer-compose.ts";
import { createEngineerFixtures, type EngineerFixtures } from "../measure/live/engineer-fixtures.ts";
import { createEngineerPort } from "../measure/live/engineer-port.ts";
import { connectBench, databaseBench } from "./database-bench.ts";
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";

const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>;
let repo: Repo;
let db: ReturnType<typeof drizzle>;
let fixtures: EngineerFixtures;

const MODEL = "engineer-test-model";
const MAX_SECONDS = 60;
const POLL_MS = 2000;

// A clock whose sleep moves time and runs a hook, so a run can end "while the port waits" without any real wait.
const makeClock = (onSleep: () => void = () => undefined): LiveClock & { slept: number[] } => {
	let ms = Date.UTC(2026, 0, 1);
	const slept: number[] = [];
	return {
		slept,
		nowMs: () => ms,
		sleep: async (wait) => { ms += wait; slept.push(wait); onSleep(); },
		after: () => () => undefined,
	};
};

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 4 });
	db = drizzle(controlClient);
	repo = createRepo(db);
	fixtures = createEngineerFixtures(admin);
	await fixtures.ensureWorld({ model: MODEL, maxSeconds: MAX_SECONDS });
});
after(async () => { await controlClient?.end(); await admin?.end(); });

const portOf = (adapter: FakeEngineerAdapter, clock: LiveClock) => {
	const wiring: AskChiefEngineerWiring = { adapter, model: "the-settings-model", maxSeconds: MAX_SECONDS, scratchDir: (id) => `scratch/${id}` };
	return createEngineerPort({ repo, db, wiring, fixtures, clock, pollMs: POLL_MS });
};
const clauseOf = async (): Promise<string> => (await admin`SELECT id FROM registry_records WHERE kind = 'rule' AND action = 'read' LIMIT 1`)[0]!.id as string;

describe("the live engineer port on the real control path", () => {
	it("the fixtures are written once: a second ensureWorld changes nothing", async () => {
		const count = async () => Number((await admin`SELECT (SELECT count(*) FROM agents) + (SELECT count(*) FROM regulation_versions) + (SELECT count(*) FROM settings) AS n`)[0]!.n);
		const before = await count();
		await fixtures.ensureWorld({ model: MODEL, maxSeconds: MAX_SECONDS });
		assert.equal(await count(), before);
	});

	it("a right request: AskChiefEngineer answers it with the model of the run, not the one of the settings", async () => {
		const adapter = new FakeEngineerAdapter();
		adapter.say({ answer: "grant", clause_id: await clauseOf(), reason: "reading project files is allowed" });
		const report = await portOf(adapter, makeClock()).askRightRequest(MODEL);
		assert.equal(report.failure, undefined);
		assert.equal(report.outcome, "answered");
		assert.deepEqual(report.steps.map((step) => [step.kind, step.ok]), [["collect", true]]);
		assert.deepEqual(adapter.starts.map((start) => start.model), [MODEL]);
		const answers = await admin`SELECT a.answer, a.step_kind FROM right_answers a JOIN right_requests r ON r.id = a.request_id JOIN task_runs t ON t.id = a.answer_run_id WHERE t.role = 'chief_engineer'`;
		assert.deepEqual(answers.map((row) => [row.answer, row.step_kind]), [["grant", "chief_engineer"]]);
	});

	it("a failed adapter call is named in the failure with its message, not only the activity's bare reason code", async () => {
		const adapter = new FakeEngineerAdapter();
		adapter.say({ answer: "grant", clause_id: await clauseOf(), reason: "reading project files is allowed" });
		(adapter as { collectResult: unknown }).collectResult = async () => { throw new AdapterError("Unclear", "the run record of the adapter is missing or unreadable"); };
		const report = await portOf(adapter, makeClock()).askRightRequest(MODEL);
		assert.equal(report.outcome, null);
		assert.match(report.failure ?? "", /^the engineer gave no answer: adapter_error \(collectResult threw AdapterError: the run record of the adapter is missing or unreadable\)$/u);
	});

	it("the usage the adapter reports on collect goes into the report, as for the other roles; a run with no collect has none", async () => {
		const adapter = new FakeEngineerAdapter();
		const plain = adapter.collectResult.bind(adapter);
		(adapter as { collectResult: unknown }).collectResult = async (executionId: string) => {
			const collected = await plain(executionId);
			return { ...collected, usage: { ...collected.usage, model: "fake-model", source: "reported" as const, wallSeconds: 3.5, tokensIn: 1200, tokensOut: 340, costEstimate: 0.02 } };
		};
		adapter.say({ answer: "grant", clause_id: await clauseOf(), reason: "reading project files is allowed" });
		const report = await portOf(adapter, makeClock()).askRightRequest(MODEL);
		assert.equal(report.failure, undefined);
		assert.deepEqual(report.usage, { provider: "fake", model: "fake-model", source: "reported", wallSeconds: 3.5, tokensIn: 1200, tokensOut: 340, costEstimate: 0.02 });
		const never = await portOf(new FakeEngineerAdapter(), makeClock()).answerBlock(MODEL);
		assert.equal(never.usage, null);
	});

	it("a block answer: AnswerBlock writes the ledger row and the engineer's decision", async () => {
		const adapter = new FakeEngineerAdapter();
		adapter.say({ answer: "Yes, accept strings that look like numbers.", reason: "the requirements allow it", clause_ids: [] });
		const report = await portOf(adapter, makeClock()).answerBlock(MODEL);
		assert.equal(report.failure, undefined);
		assert.deepEqual(report.steps.map((step) => [step.kind, step.ok]), [["collect", true]]);
		assert.equal(adapter.starts[0]?.model, MODEL);
		const rows = await admin`SELECT b.step_kind, b.block_kind, (SELECT count(*)::int FROM task_decisions d WHERE d.task_id = b.task_id AND d.kind = 'resolve_block' AND d.engineer_run_id IS NOT NULL) AS decisions FROM block_answers b`;
		assert.deepEqual(rows.map((row) => [row.step_kind, row.block_kind, row.decisions]), [["chief_engineer", "agent_question", 1]]);
	});

	it("a run that is still going is polled: the first call is `start`, the pending ones `status`, the last `collect`, with a pause between", async () => {
		const adapter = new FakeEngineerAdapter();
		let sleeps = 0;
		const clock = makeClock(() => { sleeps += 1; if (sleeps === 3) adapter.say({ answer: "Use the helper.", reason: "it exists", clause_ids: [] }); });
		const report = await portOf(adapter, clock).answerBlock(MODEL);
		assert.equal(report.failure, undefined);
		assert.deepEqual(report.steps.map((step) => step.kind), ["start", "status", "status", "collect"]);
		assert.deepEqual(clock.slept, [POLL_MS, POLL_MS, POLL_MS]);
		assert.equal(adapter.starts.length, 1, "a repeated call starts no second run");
	});

	it("an engineer that gives no usable answer is a failure with its steps kept, not a finished run", async () => {
		const adapter = new FakeEngineerAdapter();
		adapter.say("this is not json");
		const report = await portOf(adapter, makeClock()).answerBlock(MODEL);
		assert.match(report.failure ?? "", /unusable_answer/);
		assert.deepEqual(report.steps.map((step) => [step.kind, step.ok]), [["collect", false]]);
		assert.equal(report.outcome, null);
	});

	it("a run that never ends is stopped by the bound of its own time limit, not waited for", async () => {
		const adapter = new FakeEngineerAdapter();
		const clock = makeClock();
		const report = await portOf(adapter, clock).answerBlock(MODEL);
		assert.match(report.failure ?? "", /did not end within/);
		assert.ok(clock.slept.length >= Math.ceil((MAX_SECONDS * 1000) / POLL_MS));
		assert.ok(report.steps.every((step) => step.ok));
	});
});

describe("the real composition refuses before it connects", () => {
	it("without the two database URLs, naming them and the way out", () => {
		assert.throws(() => checkEngineerEnv({}), (error: unknown) => error instanceof Error && error.message.includes(ADMIN_URL_ENV) && error.message.includes(CONTROL_URL_ENV) && error.message.includes("--without-engineer"));
		assert.throws(() => checkEngineerEnv({ [ADMIN_URL_ENV]: "postgres://a@127.0.0.1:1/x" }), /AF_LIVE_CONTROL_URL/);
	});

	it("at the working database's port, whichever of the two URLs it is", () => {
		const ok = "postgres://u:p@127.0.0.1:60000/agent_factory";
		const working = `postgres://u:p@127.0.0.1:${WORKING_DATABASE_PORT}/agent_factory`;
		assert.throws(() => checkEngineerEnv({ [ADMIN_URL_ENV]: working, [CONTROL_URL_ENV]: ok }), /working database/);
		assert.throws(() => checkEngineerEnv({ [ADMIN_URL_ENV]: ok, [CONTROL_URL_ENV]: working }), /working database/);
		assert.deepEqual(checkEngineerEnv({ [ADMIN_URL_ENV]: ok, [CONTROL_URL_ENV]: ok }), { admin: ok, control: ok });
	});
});
