// The input generators of the local-activity measurement (measure/local-cases.ts) against a real PostgreSQL: every case prepares its
// rows, then the real activity runs on its first, second and last input and must take the real path (a row written, a result that says
// created / reviewer / captured), not an "already done" shortcut. The cases are checked in catalog order, as the harness measures them.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { defaultPayloadConverter } from "@temporalio/common";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { precedentId, precedentKey } from "../control/activities/record-precedent.ts";
import { ACTIVITIES, type ActivityName } from "../control/activity-catalog.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo } from "../db/repo/index.ts";
import { activityFunction, capacityOf, localCases, type LocalCase, type LocalEnv } from "../measure/local-cases.ts";
import { connectBench, databaseBench } from "./database-bench.ts";

const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>;
let env: LocalEnv;
let cases: LocalCase[];

// The 18 names, written out by hand (plan section 3.1), in catalog order.
const EXPECTED_NAMES = [
	"PrepareTask", "ResolveDependencies", "SelectAgent", "ReadDecision", "RecordDecisionOutcome", "PersistTaskEvent", "NotifyUser", "CreateChildTasks",
	"RequestReview", "RecordRun", "RecordReview", "LoadSettings", "RecordPrecedent", "AskQuestionGate", "ReadBlockFacts", "ChooseBlockHandler", "CaptureRegulationVersion", "MachineLiveness",
] as const satisfies readonly ActivityName[];
type CaseName = (typeof EXPECTED_NAMES)[number];

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 4 });
	const db = drizzle(controlClient);
	env = { admin, repo: createRepo(db), db };
	cases = localCases(env);
});
after(async () => {
	await controlClient?.end();
	await admin?.end();
});

const caseOf = (name: CaseName): LocalCase => cases.find((candidate) => candidate.name === name)!;
const prepared = new Set<ActivityName>();
const prepare = async (kase: LocalCase): Promise<void> => {
	if (prepared.has(kase.name)) return;
	await kase.prepare();
	prepared.add(kase.name);
};

type Json = Record<string, any>;
interface Sample { readonly input: Json; readonly result: any }
/** What a call must have done, beyond not throwing: one check per sample, given its input and result and the call number `i` of the input. */
type Check = (sample: Sample, i: number) => Promise<void>;

const one = async (query: Promise<readonly Record<string, any>[]>): Promise<Record<string, any>> => {
	const rows = await query;
	assert.equal(rows.length, 1, "exactly one row expected");
	return rows[0]!;
};

const CHECKS: Record<CaseName, Check> = {
	PrepareTask: async ({ input, result }) => {
		assert.equal(result.taskId, input.taskId);
		assert.equal(result.revision, 1);
		assert.ok(result.title && result.requirements && result.repositoryUrl && result.defaultBranch);
		assert.equal(result.acceptanceCriteria.length, 3);
	},
	ResolveDependencies: async ({ result }, i) => {
		// The head's direct dependency is accepted on even chains and running on odd ones.
		assert.deepEqual([result.satisfied.length, result.open.length, result.failed.length], i % 2 === 0 ? [1, 0, 0] : [0, 1, 0]);
	},
	SelectAgent: async ({ input, result }) => {
		assert.ok(result.chosen, "an agent was chosen");
		assert.equal(result.inputs.agents, 20);
		assert.equal(result.inputs.workers >= 1, true);
		assert.equal(result.ranking[0].ruleRank, 0, "the routing rule applies");
		const event = await one(admin`SELECT payload FROM task_events WHERE task_id = ${input.taskId} AND dedupe_key = ${`select-agent:${input.taskId}:1`}`);
		assert.equal(event.payload.chosen.agentId, result.chosen.agentId);
	},
	ReadDecision: async ({ input, result }) => {
		assert.equal(result.decisionId, input.decisionId);
		assert.equal(result.refusal, null);
		assert.equal(result.applied, null);
		assert.equal(result.taskStatus, "CREATED");
		assert.equal(result.deliveryState, "recorded");
	},
	RecordDecisionOutcome: async ({ input, result }) => {
		assert.equal(result.replayed, false);
		assert.equal(result.deliveryState, input.outcome);
		const row = await one(admin`SELECT delivery_state, refusal_reason, resolved_at FROM task_decisions WHERE id = ${input.decisionId}`);
		assert.equal(row.delivery_state, input.outcome);
		assert.equal(row.refusal_reason, input.refusalReason ?? null);
		assert.ok(row.resolved_at);
	},
	PersistTaskEvent: async ({ input, result }) => {
		assert.equal(result.id, input.id, "a new event, not the stored one");
		const event = await one(admin`SELECT event_type FROM task_events WHERE id = ${input.id}`);
		assert.equal(event.event_type, "task_moved");
		const task = await one(admin`SELECT status, row_version FROM tasks WHERE id = ${input.taskId}`);
		assert.equal(task.status, "PLANNING", "the projection was written with the event");
		assert.equal(Number(task.row_version), 2);
	},
	NotifyUser: async ({ input, result }) => {
		assert.deepEqual(result, { id: input.id, created: true });
		const row = await one(admin`SELECT state, occurrences, event_type, dedup_key FROM notifications WHERE id = ${input.id}`);
		assert.deepEqual([row.state, Number(row.occurrences), row.event_type, row.dedup_key], ["open", 1, input.eventType, input.dedupKey]);
	},
	CreateChildTasks: async ({ input, result }) => {
		assert.equal(result.length, 5);
		for (const outcome of result) {
			assert.equal(outcome.state, "auto_created", `reason: ${outcome.reason}`);
			assert.equal(outcome.replayed, false);
			assert.ok(outcome.childTaskId);
		}
		const children = await admin`SELECT id FROM tasks WHERE parent_task_id = ${input.parentTaskId}`;
		assert.equal(children.length, 5);
		const edges = await admin`SELECT 1 FROM task_dependencies WHERE task_id IN ${admin(result.map((outcome: Json) => outcome.childTaskId))}`;
		assert.equal(edges.length, 4, "p1 and p2 wait for p0, p3 for p1 and p2");
		assert.equal((await admin`SELECT 1 FROM outbox_events WHERE kind = 'start_workflow' AND task_id IN ${admin(children.map((child) => child.id))}`).length, 5);
	},
	RequestReview: async ({ result }) => {
		assert.equal(result.kind, "reviewer");
		assert.equal(result.existingReviewId, null);
		assert.notEqual(result.provider, "claude", "another provider than the implementer's");
	},
	RecordRun: async ({ input, result }) => {
		const run = await one(admin`SELECT status, worker_id, workspace_id, started_at, finished_at, session_id FROM task_runs WHERE execution_id = ${input.executionId}`);
		assert.equal(run.status, input.status);
		if (input.workspace !== undefined) {
			assert.deepEqual(result, { recorded: true });
			assert.ok(run.workspace_id, "the worktree record was written");
			assert.equal(run.finished_at, null);
			assert.ok(run.session_id, "a Claude run carries its session");
		}
		if (input.status === "finished") assert.ok(run.finished_at);
	},
	RecordReview: async ({ input, result }) => {
		assert.deepEqual(result, { recorded: true });
		if (input.step === "answers") {
			assert.equal((await admin`SELECT 1 FROM review_finding_outcomes WHERE review_id = ${input.reviewId}`).length, 2);
			return;
		}
		const review = await one(admin`SELECT verdict, round FROM task_reviews WHERE id = ${input.reviewId}`);
		assert.deepEqual([review.verdict, review.round], input.step === "review" ? ["fail", 1] : ["fail", 2]);
		const proposals = (await admin`SELECT 1 FROM task_proposals WHERE task_id = ${input.taskId}`).length;
		assert.equal(proposals, input.step === "review" ? 2 : 0, "a requirement change and a suggestion become proposals");
	},
	LoadSettings: async ({ input, result }) => {
		assert.deepEqual(Object.keys(result).sort(), [...input.keys].sort());
		assert.ok(input.keys.length >= 70);
		assert.equal(result["act.PrepareTask.S"], 10);
		assert.equal(result["chiefEngineer.model"], "sonnet");
	},
	RecordPrecedent: async ({ input, result }) => {
		const key = precedentKey(input as Parameters<typeof precedentKey>[0]);
		assert.deepEqual([result.id, result.kind, result.status, typeof result.number], [precedentId(key), "precedent", "draft", "string"], "the bigint record number crossed the payload boundary as a string");
		const row = await one(admin`SELECT authority, source, source_ref FROM registry_records WHERE id = ${result.id}`);
		assert.deepEqual([row.authority, row.source, row.source_ref], ["agent", "agent_proposal", key]);
	},
	AskQuestionGate: async ({ input, result }, i) => {
		assert.equal(result.gated, true);
		// Every 5th question is the text of an active record: the gate holds it back and attaches the hit to the inquiry; the others pass without a fail-open.
		if (i % 5 === 0) {
			assert.equal(result.pass, false);
			assert.ok(result.records.length >= 1 && result.records.length <= 5, "up to the search limit of 5");
			const attached = await one(admin`SELECT count(*)::int AS n FROM registry_inquiry_results WHERE inquiry_id = ${input.inquiryId} AND found_by = 'gate'`);
			assert.equal(attached.n, result.records.length);
		} else {
			assert.deepEqual([result.pass, result.failedOpen], [true, false]);
		}
	},
	ReadBlockFacts: async ({ input, result }) => {
			assert.equal(result.engineerAvailable, true, "the chief engineer's agent can act");
			assert.equal(result.noEnabledAgentCanRun, input.kind === "usage_limit" ? false : undefined);
		},
		ChooseBlockHandler: async ({ input, result }) => {
		assert.equal(result.handler, "chief_engineer", `kind ${input.kind}`);
		assert.equal(result.notifyOwner, false);
		assert.equal(result.waiting, false, "the chief engineer is available, so the block is not waiting");
		assert.equal(result.viaGate, input.kind === "agent_question" || (input.kind === "scope" && input.raisedByQuestion === true));
	},
	CaptureRegulationVersion: async ({ input, result }) => {
		assert.equal(result.captured, true);
		assert.equal(result.alreadySet, false);
		const run = await one(admin`SELECT regulation_version_id FROM task_runs WHERE id = ${input.runId}`);
		assert.equal(run.regulation_version_id, result.regulationVersionId);
	},
	MachineLiveness: async ({ input, result }, i) => {
		assert.deepEqual(Object.keys(result).sort(), ["skipped", "wentOffline", "wentOnline"]);
		assert.equal(result.skipped.length, 0);
		const workers = Number((await one(admin`SELECT count(*)::int AS n FROM workers`)).n);
		assert.equal(workers, 50);
		// Ticks in sequence: 0 inside the silence limit (nothing changes), 1 past it (all 50 go offline).
		if (i === 0) assert.equal(result.wentOffline.length + result.wentOnline.length, 0);
		if (i === 1) {
			assert.equal(result.wentOffline.length, 50);
			assert.equal((await admin`SELECT 1 FROM notifications WHERE event_type = 'worker_offline' AND state = 'open'`).length, 50);
		}
		assert.ok(input.now);
	},
};

/** The input fields that must differ between calls (an idempotency key of the activity); null: the activity has none, calls may repeat. */
const FRESH_KEY: Record<CaseName, ((input: Json) => string) | null> = {
	PrepareTask: (input) => input.taskId,
	ResolveDependencies: (input) => input.taskId,
	SelectAgent: (input) => `${input.taskId}:${input.attempt}`,
	ReadDecision: (input) => input.decisionId,
	RecordDecisionOutcome: (input) => input.decisionId,
	PersistTaskEvent: (input) => `${input.id}|${input.taskId}|${input.dedupeKey}`,
	NotifyUser: (input) => `${input.id}|${input.dedupKey}`,
	CreateChildTasks: (input) => `${input.parentTaskId}|${input.executionId}|${input.proposals.map((proposal: Json) => proposal.id).join(",")}`,
	RequestReview: (input) => `${input.taskId}:${input.round}`,
	// A pair of calls shares one execution on purpose (create, then end); the status tells the two apart.
	RecordRun: (input) => `${input.executionId}:${input.status}`,
	RecordReview: (input) => input.reviewId,
	LoadSettings: null,
	RecordPrecedent: (input) => `${input.taskId}:${input.runId}:${input.case}`,
	AskQuestionGate: (input) => input.inquiryId,
	ReadBlockFacts: null,
	ChooseBlockHandler: null,
	CaptureRegulationVersion: (input) => input.runId,
	MachineLiveness: null,
};

describe("the set of cases", () => {
	test("it is exactly the 18 local activities, in catalog order", () => {
		assert.deepEqual(cases.map((kase) => kase.name), [...EXPECTED_NAMES]);
		assert.equal(new Set(EXPECTED_NAMES).size, 18);
		const catalogOrder = (Object.keys(ACTIVITIES) as ActivityName[]).filter((name) => (EXPECTED_NAMES as readonly ActivityName[]).includes(name));
		assert.deepEqual(catalogOrder, [...EXPECTED_NAMES]);
		for (const name of EXPECTED_NAMES) assert.equal(ACTIVITIES[name].place, "local");
	});

	test("sample counts: 100 for CreateChildTasks and RecordPrecedent, 200 for the rest", () => {
		for (const kase of cases) assert.equal(kase.samples, kase.name === "CreateChildTasks" || kase.name === "RecordPrecedent" ? 100 : 200, kase.name);
	});

	test("every case runs the entry of createControlActivities of its name", () => {
		for (const kase of cases) assert.equal(typeof activityFunction(env, kase), "function", kase.name);
	});

	test("an input is not handed out before prepare, nor beyond the capacity", async () => {
		const kase = caseOf("LoadSettings");
		assert.throws(() => kase.input(0), RangeError);
		await prepare(kase);
		assert.doesNotThrow(() => kase.input(capacityOf(kase.samples) - 1));
		assert.throws(() => kase.input(capacityOf(kase.samples)), RangeError);
		assert.throws(() => kase.input(-1), RangeError);
	});
});

// The routing activities hold a capacity claim for every task they route (nothing in a measurement releases it), so the fixture limits
// must cover every call of both regimes of both cases together, or the later samples fail with "no agent allowed by profile".
describe("the fixture limits cover every call of the claiming cases", () => {
	test("SelectAgent and RequestReview answer all calls of both regimes in one database", async () => {
		for (const name of ["SelectAgent", "RequestReview"] as const) {
			const kase = caseOf(name);
			await prepare(kase);
			const call = activityFunction(env, kase) as (input: Json) => Promise<Json>;
			for (let i = 0; i < 2 * kase.samples; i++) {
				const result = await call(kase.input(i) as Json);
				assert.ok(name === "SelectAgent" ? result.chosen : result.kind === "reviewer", `${name} call ${i} was refused`);
			}
		}
	});
});

describe("each case runs its real activity on a fresh input", () => {
	for (const name of EXPECTED_NAMES) {
		test(name, async () => {
			const kase = caseOf(name);
			await prepare(kase);
			const call = activityFunction(env, kase) as (input: Json) => Promise<unknown>;
			const last = 2 * kase.samples - 1;
			// The first, the second and the last call of the two regimes; MachineLiveness and RecordRun are sequences, so theirs run in order.
			for (const i of [0, 1, last]) {
				const input = kase.input(i) as Json;
				assert.deepEqual(JSON.parse(JSON.stringify(input)), input, "the input is JSON-plain (no Date, bigint or undefined)");
				assert.equal(kase.inputSize(i), Buffer.byteLength(JSON.stringify(input)));
				const result = await call(input);
				assert.doesNotThrow(() => defaultPayloadConverter.toPayload(result), "the result survives the Temporal payload converter");
				await CHECKS[name]({ input, result: JSON.parse(JSON.stringify(result)) }, i);
			}
		});
	}
});

describe("fresh inputs", () => {
	for (const name of EXPECTED_NAMES) {
		test(`${name}: every input has its own key`, async () => {
			const kase = caseOf(name);
			await prepare(kase);
			const key = FRESH_KEY[name];
			const count = capacityOf(kase.samples);
			const inputs = Array.from({ length: count }, (_, i) => kase.input(i) as Json);
			// LoadSettings, ChooseBlockHandler and MachineLiveness have no key to be fresh: their calls may repeat.
			if (key === null) return;
			assert.equal(new Set(inputs.map(key)).size, count, "a repeated key would hit the activity's idempotent shortcut");
		});
	}

	test("a second prepare seeds new keys, not the keys of the first", async () => {
		const kase = caseOf("PrepareTask");
		await prepare(kase);
		const first = new Set(Array.from({ length: 10 }, (_, i) => (kase.input(i) as Json).taskId));
		await kase.prepare();
		for (let i = 0; i < 10; i++) assert.ok(!first.has((kase.input(i) as Json).taskId));
		assert.equal(Number((await one(admin`SELECT count(*)::int AS n FROM tasks WHERE id = ${(kase.input(0) as Json).taskId}`)).n), 1);
	});
});
