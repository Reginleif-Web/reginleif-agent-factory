// The mapping of the seven statuses of `codex-run.py` (done, question, blocked, malformed, cancelled, orphaned, limit) to the
// typed outcomes of the machine contract, each once through `collectResult` of the adapter, and the cases a status can hide
// (a dead supervisor, the role of the run, a report that contradicts its status, secrets in a reason).
import assert from "node:assert/strict";
import { test } from "node:test";

import { CollectOutcome } from "../contracts/machine-activities.ts";
import { mapJobOutcome, blockedCause } from "../adapters/codex/outcome.ts";
import type { RunRole } from "../adapters/api.ts";
import { NOW, finalMessage, goodReport, makeWorld, startInput, turnEvent, viewOf, type CodexWorld, type Finish } from "./adapters-codex-helpers.ts";

/** Starts a run of `role`, lets it end as `how`, and collects. */
const collect = async (world: CodexWorld, how: Finish, role: RunRole = "implement") => {
	const { launchId } = await world.adapter.start(startInput(world, { role, model: "terra:high" }));
	await world.jobs.finish(launchId, { events: turnEvent(10, 5), ...how });
	return world.adapter.collectResult("exec-1");
};

const withWorld = async (run: (world: CodexWorld) => Promise<void>): Promise<void> => {
	const world = await makeWorld();
	try {
		await run(world);
	} finally {
		await world.dispose();
	}
};

const QUESTION = { status: "question", question: "Which of the two option sets?", inquiryId: "inq-1", tokenId: "tok-1" };

test("done: the JSON report of the final message is the outcome of the role", async () => {
	await withWorld(async (world) => {
		const run = await collect(world, { status: "done", report: finalMessage(goodReport) });
		assert.equal(run.outcome.status, "collected");
		if (run.outcome.status === "collected") assert.equal(run.outcome.report.finalStatus, "done");
		assert.equal(run.usage.tokensIn, 10);
	});
});

test("done by role: a reviewer's verdict, a settling run's outcomes, a planner's proposals", async () => {
	await withWorld(async (world) => {
		const verdict = { verdict: "fail", findings: [{ key: "f1", kind: "defect", text: "off by one" }] };
		const review = await collect(world, { status: "done", report: finalMessage(verdict) }, "review");
		assert.deepEqual(review.outcome, { status: "review", verdict: "fail", findings: verdict.findings });
	});
	await withWorld(async (world) => {
		const settled = await collect(world, { status: "done", report: finalMessage({ outcomes: [{ key: "f1", outcome: "dismissed", reason: "not a defect" }] }) }, "settle");
		assert.equal(settled.outcome.status, "settled");
	});
	await withWorld(async (world) => {
		const noProposals = await collect(world, { status: "done", report: finalMessage(goodReport) }, "plan");
		assert.equal(noProposals.outcome.status, "schemaFinding", "a planner run must propose child tasks");
	});
});

test("done with no JSON report, an empty message or an invalid report is a schema finding", async () => {
	for (const report of ["I did the work.\nSTATUS: done\nDone: - everything\n", "", finalMessage({ ...goodReport, finalStatus: "great" })]) {
		await withWorld(async (world) => {
			const run = await collect(world, { status: "done", report });
			assert.equal(run.outcome.status, "schemaFinding", report);
		});
	}
	await withWorld(async (world) => {
		const run = await collect(world, { status: "done" });
		assert.equal(run.outcome.status, "schemaFinding", "no last.md at all");
	});
});

test("question: the question object of the final message, with the job as the session to resume", async () => {
	await withWorld(async (world) => {
		const run = await collect(world, { status: "question", report: finalMessage(QUESTION, "question", "Questions: which option set?\n") });
		assert.deepEqual(run.outcome, { status: "question", question: QUESTION.question, inquiryId: "inq-1", tokenId: "tok-1", sessionRef: "20260110-120000-0001" });
	});
});

test("question without a question object, or a status that contradicts its report, is a schema finding", async () => {
	await withWorld(async (world) => {
		const run = await collect(world, { status: "question", report: "STATUS: question\nQuestions: which?\n" });
		assert.equal(run.outcome.status, "schemaFinding");
	});
	await withWorld(async (world) => {
		const run = await collect(world, { status: "question", report: finalMessage(goodReport, "question", "Questions: x\n") });
		assert.equal(run.outcome.status, "schemaFinding", "a normal report is not a question");
	});
	await withWorld(async (world) => {
		const run = await collect(world, { status: "question", report: finalMessage({ status: "question", question: "q" }, "question", "Questions: x\n") });
		assert.equal(run.outcome.status, "schemaFinding", "a question without its inquiry and token ids");
	});
	await withWorld(async (world) => {
		const run = await collect(world, { status: "done", report: finalMessage(QUESTION, "done") });
		assert.equal(run.outcome.status, "schemaFinding", "STATUS: done that also asks a question");
	});
});

test("blocked: died, with the cause the agent gave, or the launcher's own error", async () => {
	await withWorld(async (world) => {
		const agent = await collect(world, { status: "blocked", report: "Stopped.\nSTATUS: blocked\nBlocked by: access: the registry token is rejected\nRisks: none\n" });
		assert.deepEqual(agent.outcome, { status: "died", reason: "blocked: access: the registry token is rejected" });
	});
	await withWorld(async (world) => {
		const launcher = await collect(world, { status: "blocked", error: "process exited with code 1 without a final report", report: "STATUS: blocked\nBlocked by: access: should not be preferred\n" });
		assert.deepEqual(launcher.outcome, { status: "died", reason: "blocked: process exited with code 1 without a final report" });
	});
	await withWorld(async (world) => {
		const none = await collect(world, { status: "blocked" });
		assert.deepEqual(none.outcome, { status: "died", reason: "blocked: no cause given" });
	});
});

test("blocked: a secret in the cause never reaches the reason", async () => {
	await withWorld(async (world) => {
		const run = await collect(world, { status: "blocked", report: "STATUS: blocked\nBlocked by: access: token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 was refused\n" });
		assert.equal(run.outcome.status, "died");
		assert.ok(run.outcome.status === "died" && !run.outcome.reason.includes("ghp_") && run.outcome.reason.includes("[redacted]"));
	});
});

test("malformed: a schema finding that names why the report form was wrong", async () => {
	await withWorld(async (world) => {
		const run = await collect(world, { status: "malformed", reportError: "missing STATUS line", report: "no form" });
		assert.deepEqual(run.outcome, { status: "schemaFinding", findings: ["the final report does not follow the report form: missing STATUS line"] });
	});
});

test("cancelled and orphaned: died, never a result, whatever the job left behind", async () => {
	await withWorld(async (world) => {
		const cancelled = await collect(world, { status: "cancelled", report: finalMessage(goodReport) });
		assert.deepEqual(cancelled.outcome, { status: "died", reason: "the job was cancelled before it ended" });
	});
	await withWorld(async (world) => {
		const orphaned = await collect(world, { status: "orphaned", report: finalMessage(goodReport) });
		assert.deepEqual(orphaned.outcome, { status: "died", reason: "the job was stopped at its run time limit" });
	});
});

test("limit: the wait until the reset, or null when the reset time is unknown", async () => {
	await withWorld(async (world) => {
		const reset = NOW.getTime() / 1000 + 5400;
		const known = await collect(world, { status: "limit", limitReset: "1:30 PM", limitResetEpoch: reset, error: "usage limit reached; try again at 1:30 PM." });
		assert.deepEqual(known.outcome, { status: "limit", waitSeconds: 5400 });
	});
	await withWorld(async (world) => {
		const unknown = await collect(world, { status: "limit", error: "usage limit reached." });
		assert.deepEqual(unknown.outcome, { status: "limit", waitSeconds: null });
	});
	await withWorld(async (world) => {
		const past = await collect(world, { status: "limit", limitResetEpoch: NOW.getTime() / 1000 - 60 });
		assert.deepEqual(past.outcome, { status: "limit", waitSeconds: 0 }, "a reset that already passed is a wait of zero, not a negative one");
	});
});

test("a job whose supervisor died: no valid report is a death, a valid report is read as its own status", async () => {
	await withWorld(async (world) => {
		const dead = await collect(world, { status: "blocked", error: "supervisor process died", lost: true });
		assert.deepEqual(dead.outcome, { status: "died", reason: "blocked: supervisor process died" });
	});
	await withWorld(async (world) => {
		const left = await collect(world, { status: "done", report: finalMessage(goodReport), lost: true });
		assert.equal(left.outcome.status, "collected");
	});
});

test("every status maps to an outcome the machine contract accepts, and an unfinished state is unclear", () => {
	const statuses = ["done", "question", "blocked", "malformed", "cancelled", "orphaned", "limit"];
	for (const status of statuses) {
		const outcome = mapJobOutcome({ role: "implement", view: viewOf("/jobs", "job-1", { status, terminal: true }), report: finalMessage(goodReport), now: NOW });
		assert.ok(CollectOutcome.safeParse(outcome).success, status);
	}
	const unfinished = mapJobOutcome({ role: "implement", view: viewOf("/jobs", "job-1", { status: "running" }), report: null, now: NOW });
	assert.equal(unfinished.status, "unclear");
});

test("blockedCause reads the section up to the next heading", () => {
	assert.equal(blockedCause("STATUS: blocked\nBlocked by: environment: node is missing\nRisks: none"), "environment: node is missing");
	assert.equal(blockedCause("STATUS: blocked\nBlocked by:\n- access: no key\n- see below\nRisks: none"), "- access: no key\n- see below");
	assert.equal(blockedCause("STATUS: done"), null);
	assert.equal(blockedCause(null), null);
});
