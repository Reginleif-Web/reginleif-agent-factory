// collectResult of the Claude adapter: every way a run can end maps to one typed outcome of the machine contract, and
// malformed or truncated stream-json output maps to a defined outcome instead of an exception.
import assert from "node:assert/strict";
import { test } from "node:test";

import { AdapterError } from "../adapters/api.ts";
import { redact } from "../adapters/claude/outcome.ts";
import { detectLimit, extractJsonObject, parseStream } from "../adapters/claude/stream.ts";
import { CollectOutcome } from "../contracts/machine-activities.ts";
import { assistantEvent, event, fenced, goodReport, initEvent, makeWorld, resultEvent, startInput, type World } from "./adapters-claude-helpers.ts";

type StartPatch = Parameters<typeof startInput>[1];

/** Starts a run in a fresh world and lets `run` write its output and end it. */
const collecting = async (patch: StartPatch, setup: (world: World, write: (text: string) => void) => void, exitCode: number | null = 0): Promise<{ outcome: Awaited<ReturnType<World["adapter"]["collectResult"]>>["outcome"]; usage: Awaited<ReturnType<World["adapter"]["collectResult"]>>["usage"]; world: World }> => {
	const world = await makeWorld();
	try {
		await world.adapter.start(startInput(world, patch));
		const store = world.store("exec-1");
		store.startRunner();
		setup(world, (text) => store.write(text));
		if (store.exit === null) store.finish(exitCode);
		const collected = await world.adapter.collectResult("exec-1");
		// every outcome the adapter returns satisfies the machine contract
		assert.deepEqual(CollectOutcome.parse(collected.outcome), collected.outcome);
		return { ...collected, world };
	} finally {
		await world.dispose();
	}
};

const okStream = (text: string): string => initEvent + assistantEvent("m1", 1000, 100) + resultEvent(text);

test("collectResult: a valid report is collected, unknown fields in the stream are tolerated, usage is estimated", async () => {
	const { outcome, usage } = await collecting({}, (_world, write) => write(okStream(fenced(goodReport))));
	assert.equal(outcome.status, "collected");
	assert.equal(usage.source, "estimated");
	assert.equal(usage.tokensIn, 1000);
	assert.equal(usage.tokensOut, 200);
	assert.equal(usage.provider, "anthropic");
	assert.equal(usage.wallSeconds, 540);
});

test("collectResult: a report with a missing field or an unknown finalStatus is a schema finding, not a result", async () => {
	const { finalStatus: _dropped, ...missing } = goodReport;
	const a = await collecting({}, (_world, write) => write(okStream(fenced(missing))));
	assert.equal(a.outcome.status, "schemaFinding");
	assert.ok(a.outcome.status === "schemaFinding" && a.outcome.findings.some((finding) => finding.startsWith("finalStatus")));
	const b = await collecting({}, (_world, write) => write(okStream(fenced({ ...goodReport, finalStatus: "great" }))));
	assert.equal(b.outcome.status, "schemaFinding");
	const c = await collecting({}, (_world, write) => write(okStream("I finished, no JSON here.")));
	assert.equal(c.outcome.status, "schemaFinding");
	const d = await collecting({}, (_world, write) => write(okStream("")));
	assert.equal(d.outcome.status, "schemaFinding");
});

test("collectResult: a planner report needs proposals", async () => {
	const without = await collecting({ role: "plan" }, (_world, write) => write(okStream(fenced(goodReport))));
	assert.equal(without.outcome.status, "schemaFinding");
	const proposals = [{ id: "c1", title: "Child", requirements: "Do a thing", covers: ["r1"] }];
	const withProposals = await collecting({ role: "plan" }, (_world, write) => write(okStream(fenced({ ...goodReport, proposals }))));
	assert.equal(withProposals.outcome.status, "collected");
});

test("collectResult: a reviewer run returns a verdict with findings, a settling run one outcome per finding", async () => {
	const review = await collecting({ role: "review" }, (_world, write) => write(okStream(fenced({ verdict: "fail", findings: [{ key: "f1", kind: "defect", text: "Off by one." }] }))));
	assert.deepEqual(review.outcome, { status: "review", verdict: "fail", findings: [{ key: "f1", kind: "defect", text: "Off by one." }] });
	const badVerdict = await collecting({ role: "review" }, (_world, write) => write(okStream(fenced({ verdict: "maybe", findings: [] }))));
	assert.equal(badVerdict.outcome.status, "schemaFinding");
	const settled = await collecting({ role: "settle" }, (_world, write) => write(okStream(fenced({ outcomes: [{ key: "f1", outcome: "confirmed", reason: "reproduced" }] }))));
	assert.deepEqual(settled.outcome, { status: "settled", outcomes: [{ key: "f1", outcome: "confirmed", reason: "reproduced" }] });
});

test("collectResult: a question carries the inquiry and the session to resume", async () => {
	const { outcome } = await collecting({}, (_world, write) => write(okStream(fenced({ status: "question", question: "Which database?", inquiryId: "inq-1", tokenId: "tok-1" }))));
	assert.deepEqual(outcome, { status: "question", question: "Which database?", inquiryId: "inq-1", tokenId: "tok-1", sessionRef: "11111111-2222-4333-8444-555555555555" });
	const incomplete = await collecting({}, (_world, write) => write(okStream(fenced({ status: "question", question: "Which database?" }))));
	assert.equal(incomplete.outcome.status, "schemaFinding");
});

test("collectResult: a usage limit is `limit` with the seconds until the reset, or null when the output does not say", async () => {
	const resetAt = Math.floor(new Date("2026-01-10T12:00:00.000Z").getTime() / 1000) + 5400;
	const timed = await collecting({}, (_world, write) => write(initEvent + resultEvent(`Claude AI usage limit reached|${resetAt}`, { is_error: true, subtype: "error_during_execution" })));
	assert.deepEqual(timed.outcome, { status: "limit", waitSeconds: 5400 });
	const untimed = await collecting({}, (_world, write) => write(initEvent + resultEvent("You've hit your limit", { is_error: true })));
	assert.deepEqual(untimed.outcome, { status: "limit", waitSeconds: null });
	const viaEvent = await collecting({}, (_world, write) => write(initEvent + event({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: resetAt } }) + resultEvent("blocked", { is_error: true })));
	assert.deepEqual(viaEvent.outcome, { status: "limit", waitSeconds: 5400 });
	const past = await collecting({}, (_world, write) => write(initEvent + resultEvent(`usage limit reached|${resetAt - 99999}`, { is_error: true })));
	assert.deepEqual(past.outcome, { status: "limit", waitSeconds: 0 }, "a reset time in the past is zero, never negative");
});

test("collectResult: an error result, a runner timeout and a stop are `died`", async () => {
	const failed = await collecting({}, (_world, write) => write(initEvent + resultEvent("tool crashed", { is_error: true, subtype: "error_max_turns" })));
	assert.equal(failed.outcome.status, "died");
	assert.ok(failed.outcome.status === "died" && failed.outcome.reason.includes("error_max_turns"));
	const timeout = await collecting({}, (world) => world.store("exec-1").finish(null, "timeout"));
	assert.equal(timeout.outcome.status, "died");
	assert.ok(timeout.outcome.status === "died" && timeout.outcome.reason.includes("timeout"));
	const stopped = await collecting({}, (world) => world.store("exec-1").finish(null, "stopped"));
	assert.equal(stopped.outcome.status, "died");
});

test("collectResult: no exit file after the runner is gone is `died`; an unreadable folder is `unclear`", async () => {
	const world = await makeWorld();
	try {
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		store.startRunner();
		store.gone = true;
		assert.equal((await world.adapter.collectResult("exec-1")).outcome.status, "died");
		store.unclear = "folder unreadable";
		const unclear = (await world.adapter.collectResult("exec-1")).outcome;
		assert.equal(unclear.status, "unclear");
		CollectOutcome.parse(unclear);
	} finally {
		await world.dispose();
	}
});

test("collectResult refuses to collect a run that has not ended or never started, and a run with no adapter record", async () => {
	const world = await makeWorld();
	try {
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		const rejects = (code: string) => assert.rejects(world.adapter.collectResult("exec-1"), (error: unknown) => error instanceof AdapterError && error.code === code);
		await rejects("BadInput");
		store.startRunner();
		await rejects("BadInput");
		await world.adapter.cleanup("exec-1").catch(() => undefined);
		store.finish(0);
		await world.adapter.cleanup("exec-1");
		await rejects("Unclear");
	} finally {
		await world.dispose();
	}
});

test("malformed output: garbage lines and a BOM are counted, never thrown, and a valid result after them is still read", async () => {
	const stream = `﻿${initEvent}not json at all\n[1,2,3]\n\r\n${assistantEvent("m1", 1, 1)}{"type":"future_event","payload":{"deep":[1]}}\n${resultEvent(fenced(goodReport))}`.replace(/\n/gu, "\r\n");
	const summary = parseStream(stream);
	assert.equal(summary.malformedLines, 2);
	assert.equal(summary.truncatedTail, false);
	assert.ok(summary.result !== null && summary.events >= 4);
	const { outcome } = await collecting({}, (_world, write) => write(stream));
	assert.equal(outcome.status, "collected");
});

test("truncated output: a cut last line with exit code zero is a schema finding that says so; with a nonzero exit it is `died`", async () => {
	const cut = initEvent + assistantEvent("m1", 5, 5) + resultEvent(fenced(goodReport)).slice(0, 60);
	assert.equal(parseStream(cut).truncatedTail, true);
	assert.equal(parseStream(cut, false).truncatedTail, false, "a run still writing is not damaged");
	const zero = await collecting({}, (_world, write) => write(cut));
	assert.equal(zero.outcome.status, "schemaFinding");
	assert.ok(zero.outcome.status === "schemaFinding" && /no result event/u.test(zero.outcome.findings[0] ?? "") && /cut/u.test(zero.outcome.findings[0] ?? ""));
	const nonzero = await collecting({}, (world, write) => {
		write(cut);
		world.store("exec-1").write("claude: crashed with token=sk-ant-SECRETSECRET1234 in env\n", "stderr");
		world.store("exec-1").finish(3);
	});
	assert.equal(nonzero.outcome.status, "died");
	const reason = nonzero.outcome.status === "died" ? nonzero.outcome.reason : "";
	assert.ok(reason.includes("code 3"));
	assert.ok(!reason.includes("SECRETSECRET"), "a secret in stderr never goes into an outcome");
});

test("empty and garbage-only output are defined outcomes", async () => {
	const empty = await collecting({}, () => undefined);
	assert.equal(empty.outcome.status, "schemaFinding");
	const garbage = await collecting({}, (_world, write) => write("\u0000\u0001garbage\nmore garbage\n"));
	assert.equal(garbage.outcome.status, "schemaFinding");
	assert.ok(garbage.outcome.status === "schemaFinding" && /2 lines are not JSON objects/u.test(garbage.outcome.findings[0] ?? ""));
});

test("extractJsonObject takes the last fenced block, the whole text, or the widest braces", () => {
	assert.deepEqual(extractJsonObject('```json\n{"a":1}\n```\ntext\n```json\n{"a":2}\n```'), { a: 2 });
	assert.deepEqual(extractJsonObject('{"a":3}'), { a: 3 });
	assert.deepEqual(extractJsonObject('Here: {"a":4} bye'), { a: 4 });
	assert.equal(extractJsonObject("[1,2]"), null);
	assert.equal(extractJsonObject("nothing"), null);
});

test("detectLimit needs an error result: ordinary text that mentions a limit is not one", () => {
	const fine = parseStream(resultEvent("The usage limit reached by the loop was handled."));
	assert.equal(detectLimit(fine), null);
});

test("redact removes recognisable secrets and shortens", () => {
	const text = redact("Authorization: Bearer abcdefghijklmnop and ghp_ABCDEFGHIJKLMNOPQRSTUV and password=hunter2 sk-ant-xyz-123");
	assert.ok(!/abcdefghijklmnop|ghp_|hunter2|sk-ant/u.test(text), text);
	assert.ok(redact("x".repeat(1000)).length <= 403);
});
