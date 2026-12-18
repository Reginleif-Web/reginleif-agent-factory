import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CALL_TIMEOUT_MS, POLL_INTERVAL_MS, WAIT_MARGIN_MS, askFactory, type RegistryCheckDeps } from "../adapters/claude/registry-check.ts";
import { RUN_HOOK_TIMEOUT_SECONDS } from "../contracts/run-hook.ts";

// The factory-run hook is killed by Claude Code at its `timeout` (RUN_HOOK_TIMEOUT_SECONDS); a killed hook leaves the decision to Claude Code's own rules,
// which can open the call. So the check must answer by itself before that: its deadline runs from the start of the process, and no call may end after it.
// Unit test with an injected clock and a slow fake server: a call that needs `latency` ms takes min(latency, the time limit it was given), and a call cut
// off by its limit is an unreachable factory.
const HOOK_LIMIT_MS = RUN_HOOK_TIMEOUT_SECONDS * 1000;
const registry = { apiUrl: "https://factory.invalid/api", token: "token", runId: "run" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

interface Rig { readonly deps: RegistryCheckDeps; readonly clock: { now: number }; readonly limits: number[]; readonly paths: string[] }
/** `startedAt`: when the process began, relative to the check's first moment; `latency`: how long the fake server takes for every call. */
const rig = (options: { processStartedAt?: number; clockStart: number; latency: number; answer: (path: string) => Response }): Rig => {
	const clock = { now: options.clockStart };
	const limits: number[] = [], paths: string[] = [];
	let nextLimit = 0;
	const deps: RegistryCheckDeps = {
		clock: { now: () => clock.now },
		sleep: async (ms) => { clock.now += ms; },
		...(options.processStartedAt === undefined ? {} : { processStartedAt: options.processStartedAt }),
		// The signal carries the limit the call was given; the transport reads it back and spends the time accordingly.
		timeoutSignal: (ms) => { limits.push(ms); nextLimit = ms; return new AbortController().signal; },
		transport: async (url) => {
			paths.push(url.replace(`${registry.apiUrl}/`, ""));
			if (options.latency > nextLimit) { clock.now += nextLimit; throw new Error("aborted by its time limit"); }
			clock.now += options.latency;
			return options.answer(paths.at(-1)!);
		},
	};
	return { deps, clock, limits, paths };
};

describe("the factory-run hook answers before Claude Code kills it", () => {
	it("the margin is derived from the hook's own timeout", () => {
		assert.equal(WAIT_MARGIN_MS, HOOK_LIMIT_MS / 6);
		assert.ok(WAIT_MARGIN_MS > CALL_TIMEOUT_MS, "a whole call fits in the margin only if the deadline caps it, never by luck");
	});

	it("the deadline runs from the start of the process: a slow start leaves less time, and no call ends after it", async () => {
		// The process began 40 s before the check starts (a slow start of node and the loading of the code): 10 s are left to the deadline at 50 s.
		const slow = rig({ processStartedAt: 0, clockStart: 40_000, latency: 8_000, answer: () => json(200, { allowed: false, source: "none" }) });
		const decision = await askFactory(registry, { tool: "Bash", toolInput: { command: "x" } }, "unsettled", slow.deps);
		assert.equal(decision.decision, "deny");
		assert.ok(slow.clock.now <= HOOK_LIMIT_MS - WAIT_MARGIN_MS, `the check ended at ${slow.clock.now} ms, after its deadline`);
		assert.ok(slow.limits.every((ms) => ms <= CALL_TIMEOUT_MS), "no call is given more than the call limit");
		assert.ok(slow.paths.length >= 1);
		assert.equal(slow.limits.length, slow.paths.length, "every call got a time limit");
	});

	it("each call is capped at what is left to the deadline, so the last poll cannot end after it", async () => {
		// Each call takes 3 s; the request is filed and then polled "open" until the deadline.
		const polling = rig({
			clockStart: 0, latency: 3_000,
			answer: (path) => path === "rights/check" ? json(200, { allowed: false, source: "none" }) : path === "rights/requests" ? json(202, { id: "r1", state: "open" }) : json(200, { id: "r1", state: "open" }),
		});
		const deadline = HOOK_LIMIT_MS - WAIT_MARGIN_MS;
		const decision = await askFactory(registry, { tool: "Bash", toolInput: { command: "x" } }, "unsettled", polling.deps);
		assert.equal(decision.decision, "deny");
		assert.ok(polling.clock.now <= deadline, `the check ended at ${polling.clock.now} ms, after its deadline ${deadline}`);
		for (const [index, ms] of polling.limits.entries()) assert.ok(ms <= CALL_TIMEOUT_MS, `call ${index} got ${ms} ms`);
		// Every call that started got no more than the time left at its start.
		assert.ok(polling.limits.at(-1)! <= deadline, "the last call was capped");
	});

	it("a slow server that holds every call as long as it may ends the check by the deadline with a denial", async () => {
		const stuck = rig({ clockStart: 0, latency: Number.POSITIVE_INFINITY, answer: () => json(200, {}) });
		const decision = await askFactory(registry, { tool: "Bash", toolInput: { command: "x" } }, "unsettled", stuck.deps);
		assert.equal(decision.decision, "deny");
		assert.match(decision.reason, /unreachable/u);
		assert.ok(stuck.clock.now <= HOOK_LIMIT_MS - WAIT_MARGIN_MS);
		assert.equal(stuck.limits.length, stuck.paths.length, "every call got a time limit");
	});

	it("with the budget gone before the first call nothing is sent and the call is denied", async () => {
		const late = rig({ processStartedAt: 0, clockStart: HOOK_LIMIT_MS - WAIT_MARGIN_MS, latency: 1, answer: () => json(200, { allowed: true, source: "grant" }) });
		const decision = await askFactory(registry, { tool: "Bash", toolInput: { command: "x" } }, "unsettled", late.deps);
		assert.equal(decision.decision, "deny");
		assert.deepEqual(late.paths, []);
	});

	it("a call near the deadline is capped to the time left, even when the call limit is larger", async () => {
		const near = rig({ processStartedAt: 0, clockStart: HOOK_LIMIT_MS - WAIT_MARGIN_MS - 2_500, latency: 1, answer: () => json(200, { allowed: true, source: "grant" }) });
		const decision = await askFactory(registry, { tool: "Bash", toolInput: { command: "x" } }, "unsettled", near.deps);
		assert.equal(decision.decision, "allow");
		assert.deepEqual(near.limits, [2_500]);
		assert.ok(POLL_INTERVAL_MS < 2_500);
	});
});
