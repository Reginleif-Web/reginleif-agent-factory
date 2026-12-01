// The liveness pass on a fake store, no database: what a pass costs is the number of database calls it makes, and that number must not
// grow with the workers that change (the pass is a local activity inside a 10 s workflow task). Time is virtual: each call of the fake
// advances a clock by its cost, so nothing waits.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WORKFLOW_TASK_TIMEOUT_SECONDS } from "../control/activity-catalog.ts";
import { LIVENESS_PAGE, livenessPass, type LivenessChange, type LivenessStore } from "../control/activities/machine-liveness.ts";
import { LIVENESS_SILENCE_KEY } from "../control/liveness-settings.ts";

const NOW = "2031-01-01T01:00:00.000Z";
const SILENCE_SECONDS = 60;
// Cost of one database statement under load, from the trial of the measurement harness: 2.9 s p99 for the pass over 50 workers that all
// change, which took about 250 statements (a transaction of five per worker), so 2.9 s / 250 = 12 ms. A page of the new pass is a fixed
// number of statements (at most 3 status updates, 1 notice insert, 1 notice resolve, plus begin and commit).
const STATEMENT_SECONDS = 0.012;
const PAGE_STATEMENTS = 7;

type Row = Awaited<ReturnType<LivenessStore["workers"]>>[number];
const worker = (n: number, over: Partial<Row> = {}): Row => ({
	id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name: `w${n}`, status: "online", contractVersion: 4,
	lastSeenAt: new Date("2031-01-01T00:00:00.000Z"), rowVersion: 1n, ...over,
} as Row);

const fakeStore = (rows: readonly Row[], stale: ReadonlySet<string> = new Set()) => {
	const calls = { settings: 0, workers: 0, pages: [] as number[] };
	let seconds = 0;
	const store: LivenessStore = {
		settings: async () => { calls.settings += 1; seconds += STATEMENT_SECONDS; return { [LIVENESS_SILENCE_KEY]: SILENCE_SECONDS, "liveness.intervalSeconds": 15 }; },
		workers: async () => { calls.workers += 1; seconds += STATEMENT_SECONDS; return rows; },
		applyPage: async (page: readonly LivenessChange[]) => {
			calls.pages.push(page.length);
			seconds += PAGE_STATEMENTS * STATEMENT_SECONDS;
			return new Set(page.filter((change) => !stale.has(change.worker.id)).map((change) => change.worker.id));
		},
	};
	return { store, calls, seconds: () => seconds };
};

const silentWorkers = (n: number): Row[] => Array.from({ length: n }, (_, i) => worker(i + 1));

describe("MachineLiveness pass cost", () => {
	it("50 workers that all go offline are one page: a handful of calls, far below the workflow task bound", async () => {
		const fake = fakeStore(silentWorkers(50));
		const result = await livenessPass(fake.store, { now: NOW, contractVersion: 4 });
		assert.equal(result.wentOffline.length, 50);
		assert.deepEqual(fake.calls, { settings: 1, workers: 1, pages: [50] });
		// 5 times a p99 that is 5x the pass itself still sits inside the bound; the old pass (250 statements) did not.
		assert.ok(fake.seconds() * 5 < WORKFLOW_TASK_TIMEOUT_SECONDS / 2, `${fake.seconds()} s`);
	});

	it("the number of calls does not grow with the workers: 1000 changed workers are pages of LIVENESS_PAGE", async () => {
		const fake = fakeStore(silentWorkers(1000));
		await livenessPass(fake.store, { now: NOW, contractVersion: 4 });
		assert.equal(fake.calls.pages.length, Math.ceil(1000 / LIVENESS_PAGE));
		assert.ok(fake.calls.pages.every((size) => size <= LIVENESS_PAGE));
		assert.equal(fake.calls.pages.reduce((a, b) => a + b, 0), 1000);
	});

	it("a pass with nothing to change touches no page", async () => {
		const fresh = silentWorkers(50).map((row) => ({ ...row, lastSeenAt: new Date("2031-01-01T00:59:50.000Z") }) as Row);
		const fake = fakeStore(fresh);
		assert.deepEqual(await livenessPass(fake.store, { now: NOW, contractVersion: 4 }), { wentOffline: [], wentOnline: [], skipped: [] });
		assert.deepEqual(fake.calls.pages, []);
	});
});

describe("MachineLiveness pass decisions", () => {
	it("a row the page did not write (changed or vanished since it was read) is skipped, the others are reported", async () => {
		const rows = silentWorkers(3);
		const fake = fakeStore(rows, new Set([rows[1]!.id]));
		assert.deepEqual(await livenessPass(fake.store, { now: NOW, contractVersion: 4 }), { wentOffline: [rows[0]!.id, rows[2]!.id], wentOnline: [], skipped: [rows[1]!.id] });
	});

	it("recovery: an offline worker that heartbeats is online, or outdated on an unsupported contract; disabled and offline-silent are left alone", async () => {
		const fresh = new Date("2031-01-01T00:59:50.000Z");
		const rows = [
			worker(1, { status: "offline", lastSeenAt: fresh }),
			worker(2, { status: "offline", lastSeenAt: fresh, contractVersion: 99 }),
			worker(3, { status: "disabled" }),
			worker(4, { status: "offline" }),
			worker(5, { status: "offline", lastSeenAt: null }),
		];
		const seen: LivenessChange[] = [];
		const store: LivenessStore = { ...fakeStore(rows).store, applyPage: async (page) => { seen.push(...page); return new Set(page.map((change) => change.worker.id)); } };
		const result = await livenessPass(store, { now: NOW, contractVersion: 4 });
		assert.deepEqual(seen.map((change) => [change.worker.name, change.to]), [["w1", "online"], ["w2", "outdated"]]);
		assert.deepEqual(result.wentOnline, [rows[0]!.id, rows[1]!.id]);
		assert.deepEqual(result.wentOffline, []);
	});

	it("a worker that never sent a heartbeat is silent; an invalid tick time or a missing setting is refused before any write", async () => {
		const never = fakeStore([worker(1, { lastSeenAt: null })]);
		assert.deepEqual((await livenessPass(never.store, { now: NOW, contractVersion: 4 })).wentOffline.length, 1);
		await assert.rejects(livenessPass(fakeStore([]).store, { now: "nope", contractVersion: 4 }), /not a timestamp/);
		const refusing: LivenessStore = { ...fakeStore([worker(1)]).store, settings: async () => ({}) };
		await assert.rejects(livenessPass(refusing, { now: NOW, contractVersion: 4 }), /MachineLiveness refused/);
	});
});
