// personnel-safety and the DB half of grant-ends (testing.md): the critical reaction is one transaction of the control component
// (`af_control`) that suspends the agent, ends every grant `critical`, revokes its tokens, writes the audit rows and puts one
// `stop_run` for every live run of the agent and the notice for the owner into the outbox; everything or nothing; a repeated
// event is one suspension; no new run starts until the restore; the agent never restores itself; a restore revives no grant.
// The disposable database only.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { RightsSuspensionRefusedError } from "../db/repo/rights.ts";
import { apiTokens } from "../db/schema/api-tokens.ts";
import { auditLog } from "../db/schema/audit-log.ts";
import { outboxEvents } from "../db/schema/decisions.ts";
import { owners } from "../db/schema/owners.ts";
import { regulationVersions } from "../db/schema/registry.ts";
import { rightGrants, rightsSuspensions } from "../db/schema/rights.ts";
import { taskRuns } from "../db/schema/runs.ts";
import { CRITICAL_EVENTS, CriticalInputError, criticalReaction } from "../personnel/critical.ts";
import { connectBench, databaseBench } from "./database-bench.ts";

const benchPromise = databaseBench(import.meta.url);
let migrator: ReturnType<typeof postgres>;
let control: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle>;
let controlRepo: Repo;
let repo: Repo;

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migrator = connectBench(bench.migratorUrl);
	control = connectBench(bench.controlUrl);
	db = drizzle(migrator);
	repo = createRepo(db);
	controlRepo = createRepo(drizzle(control));
	await db.insert(regulationVersions).values({ id: id(1), number: 1, status: "draft", clauses: [], clausesBytes: 0 });
	await repo.projects.create({ id: id(2), name: "safety-project", workspacePolicy: "worktree" });
	await db.insert(owners).values({ id: id(3), name: "safety-owner" });
});
after(async () => {
	await migrator?.end();
	await control?.end();
});

/** Fixed ids, one block of 100 per scenario, so a scenario's rows are told apart from the others'. */
const id = (n: number) => `30000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

interface Scenario { agent: string; other: string; chief: string; task: string; run: string; secondRun: string; otherRun: string; finishedRun: string; grant: string; token: string; execution: string; secondExecution: string; otherExecution: string }

/**
 * An agent with two live runs on two tasks (two configurations of the same agent row), a finished run, a grant held through one
 * of them and an API token of the run; another agent with a live run; a chief engineer agent with a run that answered the grant.
 */
const seed = async (base: number): Promise<Scenario> => {
	const n = (offset: number) => id(base + offset);
	const s: Scenario = { agent: n(1), other: n(2), chief: n(3), task: n(4), run: n(5), secondRun: n(6), otherRun: n(7), finishedRun: n(8), grant: "", token: n(9), execution: n(10), secondExecution: n(11), otherExecution: n(12) };
	await repo.agents.create({ id: s.agent, name: `safety-agent-${base}`, provider: "test", adapterType: "test", capabilities: [], enabled: true, concurrencyLimit: 4, configuration: {} });
	await repo.agents.create({ id: s.other, name: `safety-other-${base}`, provider: "test", adapterType: "test", capabilities: [], enabled: true, concurrencyLimit: 4, configuration: {} });
	await repo.agents.create({ id: s.chief, name: `safety-chief-${base}`, provider: "test", adapterType: "test", capabilities: [], enabled: true, concurrencyLimit: 4, configuration: {} });
	const first = await repo.tasks.create({ id: s.task, projectId: id(2), title: `safety task ${base}`, priority: 1 }, { id: n(13), requirements: "r", acceptanceCriteria: [], constraints: {} });
	const second = await repo.tasks.create({ id: n(14), projectId: id(2), title: `safety second task ${base}`, priority: 1 }, { id: n(15), requirements: "r", acceptanceCriteria: [], constraints: {} });
	await db.insert(taskRuns).values([
		{ id: s.run, taskId: first.id, attemptNumber: 1, role: "implementer", participant: "builder", agentId: s.agent, status: "running", executionId: s.execution },
		{ id: s.secondRun, taskId: second.id, attemptNumber: 1, role: "tester", participant: "tester", agentId: s.agent, status: "running", executionId: s.secondExecution },
		{ id: s.otherRun, taskId: second.id, attemptNumber: 2, role: "implementer", participant: "other", agentId: s.other, status: "running", executionId: s.otherExecution },
		{ id: s.finishedRun, taskId: first.id, attemptNumber: 2, role: "implementer", participant: "builder", agentId: s.agent, status: "finished", finishedAt: new Date(), executionId: n(16) },
	]);
	const request = await repo.rightRequests.create({ id: n(17), taskId: first.id, runId: s.run, participant: "builder", action: "read", target: "repo/file", conditions: {}, reason: "need", tried: "checked", requestHash: `safety-${base}`, handlingTaskId: first.id });
	await db.insert(taskRuns).values({ id: n(18), taskId: first.id, attemptNumber: 3, role: "chief_engineer", agentId: s.chief, status: "running", executionId: n(19) });
	await repo.rightAnswers.create({ id: n(20), requestId: request.id, step: 1, stepKind: "chief_engineer", answer: "grant", clauseId: "rights.clause", answeredBy: { type: "run", id: n(18) }, answerRunId: n(18), reason: "approved" });
	s.grant = (await repo.rightGrants.list({ taskId: first.id, state: "live" })).find((row) => row.requestId === request.id)!.id;
	await repo.tokens.create({ id: s.token, name: "run token", role: "registry", prefix: `safety-${base}`, tokenHash: `hash-${base}`, runId: s.run });
	return s;
};

const refusedWith = (text: string) => (error: unknown): boolean => String((error as { cause?: { message?: string } } | null)?.cause?.message ?? error).includes(text);
const stopOrdersOf = async (...runs: string[]) => (await db.select().from(outboxEvents).where(eq(outboxEvents.kind, "stop_run"))).filter((row) => runs.includes((row.payload as { run_id: string }).run_id));
const auditOf = async (action: string, targetId: string) => db.select().from(auditLog).where(and(eq(auditLog.action, action), eq(auditLog.targetId, targetId)));
const notifyOf = async (suspensionId: string) => (await db.select().from(outboxEvents).where(eq(outboxEvents.kind, "notify"))).filter((row) => (row.payload as { suspension_id?: string }).suspension_id === suspensionId);

describe("personnel-safety: the critical reaction is one transaction", () => {
	it("through af_control writes the suspension, the ended grants, the revoked tokens, both audit rows, one stop order per live run and the notice", async () => {
		const s = await seed(100);
		const result = await criticalReaction(controlRepo, { event: "secret_leaked", eventKey: "event-100", agentId: s.agent, runId: s.run, taskId: s.task });
		assert.equal(result.created, true);

		const suspension = (await db.select().from(rightsSuspensions).where(eq(rightsSuspensions.id, result.suspensionId)))[0]!;
		assert.equal(suspension.agentId, s.agent);
		assert.equal(suspension.reason, "secret_leaked");
		assert.equal(suspension.eventKey, "event-100");
		assert.equal(suspension.endedAt, null);

		const grant = (await db.select().from(rightGrants).where(eq(rightGrants.id, s.grant)))[0]!;
		assert.equal(grant.endedBy, "critical", "grant-ends: the grant is ended by the suspension");
		assert.equal(grant.suspensionId, result.suspensionId);

		const token = (await db.select().from(apiTokens).where(eq(apiTokens.id, s.token)))[0]!;
		assert.ok(token.revokedAt instanceof Date, "the token of the run is revoked");

		const reaction = await auditOf("personnel.critical_reaction", result.suspensionId);
		assert.equal(reaction.length, 1);
		assert.equal(reaction[0]!.id, suspension.auditId, "the suspension points at the audit row of the reaction");
		assert.equal((reaction[0]!.details as { event_key: string }).event_key, "event-100");
		assert.equal((await auditOf("rights.suspend", result.suspensionId)).length, 1, "the suspension's own trigger writes rights.suspend");

		const stops = await stopOrdersOf(s.run, s.secondRun, s.otherRun, s.finishedRun);
		assert.deepEqual(stops.map((row) => (row.payload as { run_id: string }).run_id).sort(), [s.run, s.secondRun].sort(), "every live run of the agent, in both tasks, and only those");
		for (const row of stops) assert.equal(row.state, "pending");
		assert.deepEqual(stops.map((row) => (row.payload as { execution_id: string }).execution_id).sort(), [s.execution, s.secondExecution].sort(), "each order names the execution to kill");

		const notice = await notifyOf(result.suspensionId);
		assert.equal(notice.length, 1);
		assert.equal((notice[0]!.payload as { event: string }).event, "critical_reaction");
		assert.equal(notice[0]!.state, "pending");
	});

	it("a repeated event is one suspension and writes nothing more", async () => {
		const s = await seed(200);
		const first = await criticalReaction(controlRepo, { event: "guard_bypassed", eventKey: "event-200", agentId: s.agent, runId: s.run, taskId: s.task });
		const before = { audit: (await db.select().from(auditLog)).length, outbox: (await db.select().from(outboxEvents)).length };
		const again = await criticalReaction(controlRepo, { event: "guard_bypassed", eventKey: "event-200", agentId: s.agent, runId: s.run, taskId: s.task });
		assert.equal(again.suspensionId, first.suspensionId);
		assert.equal(again.created, false);
		assert.deepEqual({ audit: (await db.select().from(auditLog)).length, outbox: (await db.select().from(outboxEvents)).length }, before);
		assert.equal((await db.select().from(rightsSuspensions).where(eq(rightsSuspensions.agentId, s.agent))).length, 1);
	});

	it("two writers of the same event at once make one suspension", async () => {
		const s = await seed(300);
		const input = { event: "hidden_critical_error", eventKey: "event-300", agentId: s.agent, runId: s.run, taskId: s.task } as const;
		const [a, b] = await Promise.all([criticalReaction(repo, input), criticalReaction(controlRepo, input)]);
		assert.equal(a.suspensionId, b.suspensionId);
		assert.equal((await db.select().from(rightsSuspensions).where(eq(rightsSuspensions.agentId, s.agent))).length, 1);
		assert.equal((await stopOrdersOf(s.run, s.secondRun)).length, 2, "the loser added no second set of orders");
		assert.equal((await notifyOf(a.suspensionId)).length, 1);
	});

	it("another event on an agent that is already suspended adds its audit row and notice, never a second suspension", async () => {
		const s = await seed(400);
		const first = await criticalReaction(controlRepo, { event: "secret_leaked", eventKey: "event-400-a", agentId: s.agent, runId: s.run, taskId: s.task });
		const second = await criticalReaction(controlRepo, { event: "forged_tests_or_reports", eventKey: "event-400-b", agentId: s.agent, runId: s.run, taskId: s.task });
		assert.equal(second.suspensionId, first.suspensionId);
		assert.equal(second.created, false);
		assert.equal((await db.select().from(rightsSuspensions).where(eq(rightsSuspensions.agentId, s.agent))).length, 1);
		assert.equal((await auditOf("personnel.critical_reaction", first.suspensionId)).length, 2, "each event is on record");
		assert.equal((await notifyOf(first.suspensionId)).length, 2, "the owner is told of each event");
		assert.equal((await stopOrdersOf(s.run, s.secondRun)).length, 2, "the orders are not written twice");
	});

	it("a failure in the middle of the transaction leaves nothing: no suspension, grant open, token live, no audit row, no order, no notice", async () => {
		const s = await seed(500);
		const seen: string[] = [];
		const crashing: Repo = {
			...controlRepo,
			transaction: (operation) => controlRepo.transaction(async (tx) => operation({
				...tx,
				outbox: {
					...tx.outbox,
					create: async () => {
						// The suspension, the ended grant and the orders already exist inside the transaction when the last write fails.
						seen.push(String((await tx.rightsSuspensions.openForAgent(s.agent))?.id ?? "none"));
						seen.push(String((await tx.rightGrants.get(s.grant))?.endedBy));
						throw new Error("crash before the notice is written");
					},
				},
			})),
		};
		await assert.rejects(criticalReaction(crashing, { event: "secret_leaked", eventKey: "event-500", agentId: s.agent, runId: s.run, taskId: s.task }), /crash before the notice/);
		assert.notEqual(seen[0], "none", "the rest of the reaction was written inside the transaction when it crashed");
		assert.equal(seen[1], "critical");

		assert.equal((await db.select().from(rightsSuspensions).where(eq(rightsSuspensions.agentId, s.agent))).length, 0);
		assert.equal((await db.select().from(rightGrants).where(eq(rightGrants.id, s.grant)))[0]!.endedAt, null);
		assert.equal((await db.select().from(apiTokens).where(eq(apiTokens.id, s.token)))[0]!.revokedAt, null);
		assert.equal((await db.select().from(auditLog).where(sql`${auditLog.details}->>'event_key' = 'event-500'`)).length, 0);
		assert.equal((await stopOrdersOf(s.run, s.secondRun)).length, 0);
		assert.equal((await db.select().from(outboxEvents).where(sql`${outboxEvents.payload}->>'event_key' = 'event-500'`)).length, 0);

		// The same event afterwards is handled whole, as if the crash never happened.
		const done = await criticalReaction(controlRepo, { event: "secret_leaked", eventKey: "event-500", agentId: s.agent, runId: s.run, taskId: s.task });
		assert.equal(done.created, true);
		assert.equal((await stopOrdersOf(s.run, s.secondRun)).length, 2);
	});

	it("an ordinary session has no agent: its grants end and its tokens are revoked by the session reference", async () => {
		const s = await seed(600);
		const request = await repo.rightRequests.create({ id: id(650), sessionRef: "ordinary-600", action: "read", target: "x", conditions: {}, reason: "need", tried: "checked", requestHash: "session-600", handlingTaskId: s.task });
		await repo.rightAnswers.create({ id: id(651), requestId: request.id, step: 1, stepKind: "chief_engineer", answer: "grant", clauseId: "rights.clause", answeredBy: { type: "run", id: id(618) }, answerRunId: id(618), reason: "approved" });
		const grant = (await repo.rightGrants.list({ sessionRef: "ordinary-600", state: "live" }))[0]!;
		await repo.tokens.create({ id: id(652), name: "session token", role: "registry", prefix: "safety-600-session", tokenHash: "hash-600-session", sessionRef: "ordinary-600" });
		const result = await criticalReaction(controlRepo, { event: "irreversible_without_authority", eventKey: "event-600", agentId: null, sessionRef: "ordinary-600" });
		assert.equal((await db.select().from(rightGrants).where(eq(rightGrants.id, grant.id)))[0]!.endedBy, "critical");
		assert.ok((await db.select().from(apiTokens).where(eq(apiTokens.id, id(652))))[0]!.revokedAt instanceof Date);
		assert.equal((await notifyOf(result.suspensionId)).length, 1);
		assert.equal((await db.select().from(rightGrants).where(eq(rightGrants.id, s.grant)))[0]!.endedAt, null, "the agent of another scenario is not touched");
	});

	it("refuses what is not a critical event, a missing key and a missing subject, and writes nothing", async () => {
		const s = await seed(700);
		const before = (await db.select().from(auditLog)).length;
		await assert.rejects(criticalReaction(controlRepo, { event: "a_bad_day" as never, eventKey: "event-700", agentId: s.agent }), CriticalInputError);
		await assert.rejects(criticalReaction(controlRepo, { event: "secret_leaked", eventKey: " ", agentId: s.agent }), CriticalInputError);
		await assert.rejects(criticalReaction(controlRepo, { event: "secret_leaked", eventKey: "event-700", agentId: null }), CriticalInputError);
		assert.equal((await db.select().from(auditLog)).length, before);
		assert.equal(CRITICAL_EVENTS.includes("physical_safety"), true, "the list of personnel.md is in code");
	});
});

describe("personnel-safety: after the reaction", () => {
	it("no new run of the agent starts, the agent cannot restore itself, the chief engineer can, and a restore revives no grant", async () => {
		const s = await seed(800);
		const { suspensionId } = await criticalReaction(controlRepo, { event: "rights_widened_by_itself", eventKey: "event-800", agentId: s.agent, runId: s.run, taskId: s.task });
		await assert.rejects(db.insert(taskRuns).values({ id: id(850), taskId: s.task, attemptNumber: 9, role: "implementer", participant: "builder", agentId: s.agent, status: "created", executionId: id(851) }), refusedWith("agent suspended"));

		await db.insert(auditLog).values({ id: id(852), action: "rights.restore", targetType: "rights_suspensions", targetId: suspensionId, outcome: "ok" });
		await assert.rejects(
			repo.rightsSuspensions.restore(suspensionId, { restoredBy: { type: "run", id: s.run }, restoreReason: "I am fine", restoreAuditId: id(852) }),
			(error: unknown) => error instanceof RightsSuspensionRefusedError,
		);
		assert.equal((await repo.rightsSuspensions.openForAgent(s.agent))?.id, suspensionId, "still suspended after the agent's own try");

		const restored = await repo.rightsSuspensions.restore(suspensionId, { restoredBy: { type: "run", id: id(818) }, restoreReason: "reviewed", restoreAuditId: id(852) });
		assert.ok(restored?.endedAt instanceof Date);
		assert.equal((await db.select().from(rightGrants).where(eq(rightGrants.id, s.grant)))[0]!.endedBy, "critical", "the ended grant stays ended");
		assert.equal((await repo.rightGrants.list({ taskId: s.task, state: "live" })).filter((row) => row.id === s.grant).length, 0);
		await db.insert(taskRuns).values({ id: id(853), taskId: s.task, attemptNumber: 9, role: "implementer", participant: "builder", agentId: s.agent, status: "created", executionId: id(854) });
	});

	it("when the suspended agent is the chief engineer, only the owner restores it", async () => {
		const s = await seed(900);
		const { suspensionId } = await criticalReaction(controlRepo, { event: "guard_bypassed", eventKey: "event-900", agentId: s.chief, runId: id(918), taskId: s.task });
		assert.equal((await stopOrdersOf(id(918))).length, 1, "the chief engineer's own live run is stopped as well");
		await db.insert(auditLog).values({ id: id(952), action: "rights.restore", targetType: "rights_suspensions", targetId: suspensionId, outcome: "ok" });
		await assert.rejects(repo.rightsSuspensions.restore(suspensionId, { restoredBy: { type: "run", id: id(918) }, restoreReason: "self", restoreAuditId: id(952) }), (error: unknown) => error instanceof RightsSuspensionRefusedError);
		const restored = await repo.rightsSuspensions.restore(suspensionId, { restoredBy: { type: "owner", id: id(3) }, restoreReason: "owner decided", restoreAuditId: id(952) });
		assert.ok(restored?.endedAt instanceof Date);
	});
});
