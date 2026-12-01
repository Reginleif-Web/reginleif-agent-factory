// The Control Worker's activities against the catalog and the payload converter, with no database: every local activity of the
// catalog is registered by createControlActivities (a workflow calling an unregistered one fails in production), and every
// activity's result and input survives the Temporal JSON payload converter. The converter cannot carry a bigint; the one mapping at
// the boundary (control/activities/json-plain.ts) turns a bigint and a Date into strings.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultPayloadConverter } from "@temporalio/common";
import { createControlActivities } from "../control/activities/index.ts";
import { isBoundaryWrapped, jsonPlainActivities, toJsonPlain } from "../control/activities/json-plain.ts";
import { precedentId, precedentKey } from "../control/activities/record-precedent.ts";
import { ACTIVITIES, type ActivityName, createActivityCatalog, allTimeoutKeys } from "../control/activity-catalog.ts";
import { MACHINE_ACTIVITY_NAMES, SAMPLE_INPUTS, SAMPLE_OUTPUTS } from "../contracts/machine-activities.ts";

type LocalName = { [K in ActivityName]: (typeof ACTIVITIES)[K]["place"] extends "local" ? K : never }[ActivityName];

const roundTrip = (value: unknown): unknown => defaultPayloadConverter.fromPayload(defaultPayloadConverter.toPayload(value));

const catalogLocal = (): ActivityName[] => createActivityCatalog(Object.fromEntries(allTimeoutKeys().map((key) => [key, 1]))).localNames();

// A registry row as the repo hands it out: a bigint record number and Dates.
const registryRow = { id: "row-1", kind: "precedent", status: "draft", number: 7n, createdAt: new Date("2031-01-02T03:04:05.000Z"), embedding: null };
const stubRepo = { registry: { records: { get: async () => registryRow }, regulations: { active: async () => undefined } } } as never;
const stubDb = {} as never;

// One raw (not yet mapped) result per local activity, as its code returns it. The ones that return a stored row carry the bigint and
// the Date such a row holds. A new local activity without an entry here fails the first test below and the type check (Record<LocalName>).
const RAW_RESULTS: Record<LocalName, unknown> = {
	PrepareTask: { taskId: "t", revision: 1, title: "x", requirements: "y", repositoryUrl: "u", defaultBranch: "main", acceptanceCriteria: [{ id: "c", text: "t" }] },
	ResolveDependencies: { satisfied: [], open: ["t2"], failed: [] },
	SelectAgent: { chosen: { agentId: "a" }, inputs: { agents: 20, workers: 1 }, ranking: [{ agentId: "a", ruleRank: 0 }] },
	ReadDecision: { decisionId: "d", taskId: "t", kind: "pause", deliveryState: "recorded", taskStatus: "RUNNING", currentRevision: 1, refusal: null, applied: null },
	RecordDecisionOutcome: { decisionId: "d", deliveryState: "applied", refusalReason: null, replayed: false },
	PersistTaskEvent: { id: "e", seq: 12n, createdAt: new Date("2031-01-02T03:04:05.000Z"), version: 2n },
	NotifyUser: { id: "n", created: true },
	CreateChildTasks: [{ proposalId: "p", state: "auto_created", childTaskId: "c", reason: null, replayed: false }],
	RequestReview: { kind: "reviewer", agentId: "a", provider: "codex", existingReviewId: null },
	RecordRun: { recorded: true },
	RecordReview: { recorded: true },
	LoadSettings: { "act.PrepareTask.S": 3, "chiefEngineer.model": "sonnet", "x.updatedAt": new Date("2031-01-02T03:04:05.000Z") },
	RecordPrecedent: registryRow,
	AskQuestionGate: { gated: true, pass: false, records: [registryRow] },
	ReadBlockFacts: { engineerAvailable: true, noEnabledAgentCanRun: false },
	ChooseBlockHandler: { handler: "chief_engineer", notifyOwner: false, waiting: false, viaGate: false },
	CaptureRegulationVersion: { captured: true, regulationVersionId: "r", alreadySet: false },
	AskChiefEngineer: { outcome: "answered", state: "granted", step: 2, stepKind: "chief_engineer", answerId: "a", clauseId: null, reason: null },
	AnswerBlock: { outcome: "answered", answerId: "a", step: 1, stepKind: "code", choice: null, ownerCalled: false },
	MachineLiveness: { wentOffline: ["w"], wentOnline: [], skipped: [] },
};

describe("createControlActivities registers the catalog", () => {
	it("registers every local activity of the catalog, and nothing else", () => {
		const registered = Object.keys(createControlActivities(stubRepo, stubDb)).sort();
		assert.deepEqual(registered, [...catalogLocal()].sort());
	});

	it("has a sample result for every local activity of the catalog", () => {
		assert.deepEqual(Object.keys(RAW_RESULTS).sort(), [...catalogLocal()].sort());
	});

	it("ChooseBlockHandler is pure (temporal.md): it reads nothing, and the same input gives the same answer", async () => {
		let armed = false;
		const trap: unknown = new Proxy({}, { get: (_target, key) => { if (armed) throw new Error(`ChooseBlockHandler touched ${String(key)}`); return {}; } });
		const { ChooseBlockHandler } = createControlActivities(trap as never, trap as never);
		armed = true;
		const input = { kind: "scope", engineerAvailable: false, cause: { needsOwner: false } } as const;
		const first = await ChooseBlockHandler(input);
		assert.deepEqual(first, { handler: "chief_engineer", notifyOwner: false, waiting: true, viaGate: false });
		assert.deepEqual(await ChooseBlockHandler(input), first);
	});

	it("passes the result of every registered activity through the one boundary mapping", () => {
		for (const [name, activity] of Object.entries(createControlActivities(stubRepo, stubDb))) assert.ok(isBoundaryWrapped(activity), `${name} is not wrapped by jsonPlainActivities`);
	});
});

describe("results cross the payload converter", () => {
	it("premise: the converter itself cannot carry a bigint", () => {
		assert.throws(() => defaultPayloadConverter.toPayload({ number: 7n }));
	});

	it("RecordPrecedent returns a stored row with a bigint record number and a Date, and the converter carries it", async () => {
		const input = { taskId: "t", runId: "r", case: "dispute", scope: { type: "global" }, problem: "p", decision: "d" } as const;
		// The row is found by the id derived from the key, so the call is the idempotent repeat of an earlier write.
		const row = { ...registryRow, id: precedentId(precedentKey(input)) };
		const { RecordPrecedent } = createControlActivities({ registry: { records: { get: async () => row } } } as never, stubDb);
		assert.deepEqual(roundTrip(await RecordPrecedent(input)), { ...row, number: "7", createdAt: "2031-01-02T03:04:05.000Z" });
	});

	for (const name of Object.keys(RAW_RESULTS) as LocalName[]) {
		it(`${name}: its sample result survives the converter after the mapping`, async () => {
			const wrapped = jsonPlainActivities({ [name]: async () => RAW_RESULTS[name] } as Record<string, () => Promise<unknown>>);
			const mapped = await wrapped[name]!(undefined as never);
			assert.deepEqual(roundTrip(mapped), mapped);
			assert.deepEqual(mapped, toJsonPlain(RAW_RESULTS[name]));
		});
	}

	it("a value JSON has no honest form for is a defect named with its path, not silently changed", () => {
		for (const bad of [new Map(), new Set(), () => 1, Symbol("s"), Number.NaN, Number.POSITIVE_INFINITY, new Date(Number.NaN), new Uint8Array(2)]) {
			assert.throws(() => toJsonPlain({ nested: [bad] }), /result\.nested\[0\]/);
		}
	});

	it("the mapping: bigint and Date become strings, undefined fields are dropped, plain data is unchanged", () => {
		assert.deepEqual(toJsonPlain({ a: 1n, d: new Date("2031-01-02T03:04:05.000Z"), u: undefined, n: null, list: [1n, { z: 2n }], s: "x", t: true }),
			{ a: "1", d: "2031-01-02T03:04:05.000Z", n: null, list: ["1", { z: "2" }], s: "x", t: true });
	});
});

describe("machine activities cross the payload converter", () => {
	for (const name of MACHINE_ACTIVITY_NAMES) {
		it(`${name}: its sample input and sample output are carried unchanged`, () => {
			assert.deepEqual(roundTrip(SAMPLE_INPUTS[name]), JSON.parse(JSON.stringify(SAMPLE_INPUTS[name])));
			assert.deepEqual(roundTrip(SAMPLE_OUTPUTS[name]), JSON.parse(JSON.stringify(SAMPLE_OUTPUTS[name])));
			assert.deepEqual(toJsonPlain(SAMPLE_OUTPUTS[name]), JSON.parse(JSON.stringify(SAMPLE_OUTPUTS[name])), "the output holds nothing the mapping would change");
		});
	}
});
