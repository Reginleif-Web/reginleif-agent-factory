import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AskChiefEngineerResult } from "../control/activities/chief-engineer.ts";
import { createEngineerSteps, type EngineerStepGuard } from "../control/activities/index.ts";
import { DEFAULT_RIGHTS_BATCH, DEFAULT_RIGHTS_IDLE_MS, createRightsRequestLoop } from "../control/rights-request-loop.ts";
import type { DeadlineTimer } from "../control/step-deadline.ts";

// The Control Worker's loop over the right requests that wait for the chief engineer (temporal.md, the `AskChiefEngineer` row), without a database:
// a fake list of waiting requests, a fake step and a fake clock. The real database, the real step and the real hook are rights-request-loop.test.ts.
const waiting = (ids: readonly string[]) => {
	const answered = new Set<string>();
	const lists: { after: string | null; limit: number }[] = [];
	return {
		answered, lists,
		repo: {
			rightRequests: {
				waitingForEngineer: async (after: string | null, limit: number) => {
					lists.push({ after, limit });
					return ids.filter((id) => !answered.has(id) && (after === null || id > after)).slice(0, limit).map((id) => ({ id }));
				},
			},
		},
	};
};
const granted = (requestId: string): AskChiefEngineerResult => ({ outcome: "answered", state: "granted", step: 1, stepKind: "chief_engineer", answerId: `answer-${requestId}`, clauseId: "clause", reason: "covered", ownerCall: false, written: true });
const quiet = () => undefined;

describe("one round", () => {
	it("asks every waiting request once, in id order, with its own id, and a request that is answered is not listed again", async () => {
		const store = waiting(["a", "b", "c"]);
		const asked: string[] = [];
		const loop = createRightsRequestLoop({ repo: store.repo, log: quiet, ask: async ({ requestId }) => { asked.push(requestId); store.answered.add(requestId); return granted(requestId); } });
		const first = await loop.pressOnce();
		assert.deepEqual(asked, ["a", "b", "c"]);
		assert.deepEqual(first.asked.map((entry) => [entry.requestId, entry.result.outcome]), [["a", "answered"], ["b", "answered"], ["c", "answered"]]);
		assert.equal(first.more, false);
		await loop.pressOnce();
		assert.deepEqual(asked, ["a", "b", "c"], "nothing is asked twice once the row is written");
	});

	it("a request whose step says waiting or pending is asked again in the next round, with the same id", async () => {
		const store = waiting(["a"]);
		const results: AskChiefEngineerResult[] = [{ outcome: "waiting", reason: "engineer_unavailable" }, { outcome: "pending", executionId: "run-1" }, { outcome: "waiting", reason: "step_timeout" }];
		const asked: string[] = [];
		const loop = createRightsRequestLoop({ repo: store.repo, log: quiet, ask: async ({ requestId }) => { asked.push(requestId); return results[asked.length - 1] ?? granted(requestId); } });
		for (let round = 0; round < 3; round++) await loop.pressOnce();
		assert.deepEqual(asked, ["a", "a", "a"]);
	});

	it("a full batch continues after its last id in the next round, so no request is starved, and starts over when the list ends", async () => {
		const ids = ["a", "b", "c", "d", "e"];
		const store = waiting(ids);
		const loop = createRightsRequestLoop({ repo: store.repo, batch: 2, log: quiet, ask: async () => ({ outcome: "waiting", reason: "engineer_unavailable" }) });
		const rounds: string[][] = [];
		const more: boolean[] = [];
		for (let i = 0; i < 4; i++) { const round = await loop.pressOnce(); rounds.push(round.asked.map((entry) => entry.requestId)); more.push(round.more); }
		assert.deepEqual(rounds, [["a", "b"], ["c", "d"], ["e"], ["a", "b"]]);
		assert.deepEqual(more, [true, true, false, true]);
		assert.deepEqual(store.lists.map((list) => list.after), [null, "b", "d", null]);
	});

	it("a request whose step throws is reported and the rest of the round is still asked; the failed one is asked again next round", async () => {
		const store = waiting(["a", "b", "c"]);
		const logged: string[] = [];
		const asked: string[] = [];
		const loop = createRightsRequestLoop({
			repo: store.repo, log: (message) => logged.push(message),
			ask: async ({ requestId }) => { asked.push(requestId); if (requestId === "b") throw new Error("the database blinked"); return { outcome: "pending", executionId: requestId }; },
		});
		const round = await loop.pressOnce();
		assert.deepEqual(asked, ["a", "b", "c"]);
		assert.deepEqual(round.asked.map((entry) => entry.result.outcome), ["pending", "failed", "pending"]);
		assert.equal(logged.length, 1);
		assert.match(logged[0]!, /request b/);
		await loop.pressOnce();
		assert.equal(asked.filter((id) => id === "b").length, 2);
	});

	it("the defaults: a batch of 20 and an idle wait that does not outlast one poll of the permission hook (1 s)", () => {
		assert.equal(DEFAULT_RIGHTS_BATCH, 20);
		assert.equal(DEFAULT_RIGHTS_IDLE_MS, 1000);
	});
});

describe("run", () => {
	it("goes round after round until it is aborted, waiting between rounds and not after a full batch, and asks again after a step that threw", async () => {
		const store = waiting(["a", "b", "c"]);
		const controller = new AbortController();
		const sleeps: number[] = [];
		let aCalls = 0;
		const loop = createRightsRequestLoop({
			repo: store.repo, batch: 2, log: quiet,
			timers: { every: () => () => undefined, sleep: async (ms) => { sleeps.push(ms); if (sleeps.length === 3) controller.abort(); } },
			ask: async ({ requestId }) => { if (requestId === "a") { aCalls += 1; if (aCalls === 1) throw new Error("first round fails"); } return { outcome: "pending", executionId: requestId }; },
		});
		await loop.run(controller.signal, 7);
		// Rounds: [a b] full (no wait), [c] (wait), [a b] full, [c] (wait), [a b] full, [c] (wait, abort).
		assert.deepEqual(sleeps, [7, 7, 7]);
		assert.equal(aCalls, 3, "a was asked in every pass, also after the pass in which it threw");
	});

	it("an abort during the idle wait ends the run at once", async () => {
		const store = waiting([]);
		const controller = new AbortController();
		let slept = 0;
		const loop = createRightsRequestLoop({ repo: store.repo, log: quiet, ask: async () => { throw new Error("never"); }, timers: { every: () => () => undefined, sleep: async () => { slept += 1; controller.abort(); } } });
		await loop.run(controller.signal);
		assert.equal(slept, 1);
	});

	it("a round that cannot list the requests (the database is away) is reported once per message and tried again, the recovery once", async () => {
		const controller = new AbortController();
		let lists = 0, sleeps = 0;
		const logged: string[] = [];
		const loop = createRightsRequestLoop({
			repo: { rightRequests: { waitingForEngineer: async () => { lists += 1; if (lists <= 2) throw new Error("connection refused"); return []; } } },
			log: (message) => logged.push(message), ask: async () => ({ outcome: "waiting", reason: "engineer_unavailable" }),
			timers: { every: () => () => undefined, sleep: async () => { sleeps += 1; if (sleeps === 3) controller.abort(); } },
		});
		await loop.run(controller.signal, 1);
		assert.equal(lists, 3);
		assert.equal(logged.filter((message) => message.includes("a round failed")).length, 1, "the same problem is reported once");
		assert.equal(logged.filter((message) => message.includes("asking again")).length, 1, "and the recovery once");
	});
});

describe("the step it is given is bounded by its deadline (temporal.md Loop steps)", () => {
	// The real wrapper of the step (createEngineerSteps) over a call that never returns, with a fake timer and clock: the loop is held for the S of the call and not longer,
	// the request answers `waiting` with `step_timeout`, and the requests after it are asked in the same round.
	it("a request whose call hangs times out at its S, and the next request is still asked in the same round", async () => {
		const store = waiting(["a", "b"]);
		let fire: (() => void) | null = null;
		const timer: DeadlineTimer = { after: (_ms, signal) => new Promise<void>((resolve) => { fire = resolve; signal.addEventListener("abort", () => resolve(), { once: true }); }) };
		const calls: string[] = [];
		const bounds = { AskChiefEngineer: { seconds: 30, windowSeconds: 90 }, AnswerBlock: { seconds: 30, windowSeconds: 90 } };
		const guard: EngineerStepGuard = { bounds, timer, now: () => 0, log: quiet };
		// A repo that makes the first request's step hang: the real `AskChiefEngineer` reads the request first.
		const hanging = new Promise<never>(() => undefined);
		const steps = createEngineerSteps({ rightRequests: { get: async (id: string) => { calls.push(id); if (id === "a") return hanging; throw new RangeError(`no right request ${id}`); } } } as never, {} as never, undefined, guard);
		const loop = createRightsRequestLoop({ repo: store.repo, log: quiet, ask: (input) => steps.AskChiefEngineer(input) });
		const round = loop.pressOnce();
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(calls, ["a"], "the loop is held by the first call");
		(fire as (() => void) | null)?.();
		const result = await round;
		assert.deepEqual(calls, ["a", "b"]);
		assert.deepEqual(result.asked[0]!.result, { outcome: "waiting", reason: "step_timeout" });
		assert.equal(result.asked[1]!.result.outcome, "failed", "b's own failure is its own");
	});
});
