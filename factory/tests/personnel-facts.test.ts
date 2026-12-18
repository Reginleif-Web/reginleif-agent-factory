// The versions of an agent's configuration and the facts of its work (database.md "Personnel tables", personnel.md "Who is an agent", "Facts and score"; migration 0033).
// A change of the model, instructions or tools is a new version that starts with no facts; a fact is one per source row and is written only by the server's triggers,
// never by an agent or by a route. Probe category `personnel-facts`. Real database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, createDatabaseBench, jsonb } from "./database-bench.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let migrator: ReturnType<typeof connectBench>;
let repo: Repo;

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migrator = connectBench(bench.migratorUrl);
	repo = createRepo(drizzle(migrator));
});
after(async () => {
	await migrator?.end();
	await (await benchPromise)?.dispose();
});

const agentOf = async (over: { provider?: string; adapter?: string; capabilities?: unknown; configuration?: unknown } = {}): Promise<string> => {
	const id = randomUUID();
	await migrator`INSERT INTO agents (id, provider, adapter_type, capabilities, configuration) VALUES (${id}, ${over.provider ?? "claude"}, ${over.adapter ?? "claude"}, ${jsonb(over.capabilities ?? { roles: ["implementer"], tools: ["Read", "Bash"] })}::text::jsonb, ${jsonb(over.configuration ?? { model: "m1", instructions: "do it" })}::text::jsonb)`;
	return id;
};
const setConfiguration = async (agent: string, configuration: unknown): Promise<void> => { await migrator`UPDATE agents SET configuration = ${jsonb(configuration)}::text::jsonb WHERE id = ${agent}`; };
const setCapabilities = async (agent: string, capabilities: unknown): Promise<void> => { await migrator`UPDATE agents SET capabilities = ${jsonb(capabilities)}::text::jsonb WHERE id = ${agent}`; };
const versionsOf = async (agent: string) => (await repo.personnel.versionsOf(agent));
const taskOf = async (): Promise<string> => {
	const id = randomUUID();
	await migrator`INSERT INTO tasks (id, depth, status) VALUES (${id}, 0, 'RUNNING')`;
	return id;
};
const runOf = async (task: string, agent: string, role = "implementer", status = "running"): Promise<string> => {
	const id = randomUUID();
	await migrator`INSERT INTO task_runs (id, task_id, agent_id, role, status) VALUES (${id}, ${task}, ${agent}, ${role}, ${status})`;
	return id;
};
const factsOf = async (source: string) => (await migrator`SELECT * FROM personnel_facts WHERE source_id = ${source}`).map((row) => ({ ...row }));
const versionOfRun = async (run: string): Promise<string | null> => (await migrator`SELECT agent_version_id FROM task_runs WHERE id = ${run}`)[0]!.agent_version_id as string | null;

describe("the versions of an agent", () => {
	it("start with one when the agent is made, with the configuration's parts and a hash of them", async () => {
		const agent = await agentOf({ capabilities: { roles: ["implementer"], tools: ["Write", "Read", "Read"] }, configuration: { model: "m1", instructions: "do it" } });
		const [first, ...rest] = await versionsOf(agent);
		assert.equal(rest.length, 0);
		assert.equal(first!.version, 1);
		assert.equal(first!.model, "m1");
		assert.deepEqual(first!.tools, ["Read", "Write"], "the tools are sorted and counted once");
		assert.match(first!.configHash, /^[0-9a-f]{64}$/);
		assert.match(first!.instructionsHash ?? "", /^[0-9a-f]{64}$/);
		assert.equal((await repo.personnel.currentVersion(agent))!.id, first!.id);
	});

	it("do not change with what is not configuration: the name, the limit, what the adapter verified, the gate of a usage limit, the order of the tools", async () => {
		const agent = await agentOf();
		await migrator`UPDATE agents SET name = ${`n-${agent}`}, concurrency_limit = 3, enabled = false WHERE id = ${agent}`;
		await setCapabilities(agent, { roles: ["implementer"], tools: ["Bash", "Read"], verified: ["code"], cost: 2 });
		await setConfiguration(agent, { model: "m1", instructions: "do it", gateBlocked: true, gateResetAt: "2030-01-01T00:00:00Z" });
		assert.equal((await versionsOf(agent)).length, 1);
	});

	it("make a new version for a change of the model, the instructions, the tools, the provider or the adapter", async () => {
		const agent = await agentOf();
		await setConfiguration(agent, { model: "m2", instructions: "do it" });
		await setConfiguration(agent, { model: "m2", instructions: "do it better" });
		await setCapabilities(agent, { roles: ["implementer"], tools: ["Read", "Bash", "Edit"] });
		await migrator`UPDATE agents SET provider = 'codex' WHERE id = ${agent}`;
		await migrator`UPDATE agents SET adapter_type = 'codex' WHERE id = ${agent}`;
		const versions = await versionsOf(agent);
		assert.deepEqual(versions.map((v) => v.version), [1, 2, 3, 4, 5, 6], "contiguous from 1");
		assert.equal(new Set(versions.map((v) => v.configHash)).size, 6);
		assert.equal((await repo.personnel.currentVersion(agent))!.id, versions[5]!.id);
	});

	it("are the old version again when the agent returns to a configuration it had", async () => {
		const agent = await agentOf();
		const [first] = await versionsOf(agent);
		await setConfiguration(agent, { model: "m2", instructions: "do it" });
		await setConfiguration(agent, { model: "m1", instructions: "do it" });
		assert.equal((await versionsOf(agent)).length, 2);
		assert.equal((await repo.personnel.currentVersion(agent))!.id, first!.id);
	});

	it("are immutable, and nothing but the trigger writes them", async () => {
		const agent = await agentOf();
		await assert.rejects(migrator`UPDATE agent_versions SET model = 'x' WHERE agent_id = ${agent}`, /immutable/);
		await assert.rejects(migrator`DELETE FROM agent_versions WHERE agent_id = ${agent}`, /immutable/);
		await assert.rejects(migrator`INSERT INTO agent_versions (id, agent_id, version, config_hash) VALUES (${randomUUID()}, ${agent}, 1, 'x')`, /agent_versions_agent_version/);
	});
});

describe("the version of a run", () => {
	it("is the configuration the agent had when the run was made, and stays when the agent changes", async () => {
		const agent = await agentOf(), task = await taskOf();
		const before = await runOf(task, agent);
		await setConfiguration(agent, { model: "m2", instructions: "do it" });
		const after = await runOf(await taskOf(), agent);
		const [v1, v2] = await versionsOf(agent);
		assert.equal(await versionOfRun(before), v1!.id);
		assert.equal(await versionOfRun(after), v2!.id);
	});

	it("is never changed afterwards, never another agent's, and never named without an agent", async () => {
		const [agent, other] = [await agentOf(), await agentOf()];
		const run = await runOf(await taskOf(), agent);
		const [otherVersion] = await versionsOf(other);
		await assert.rejects(migrator`UPDATE task_runs SET agent_version_id = ${otherVersion!.id} WHERE id = ${run}`, /never changes/);
		await assert.rejects(migrator`UPDATE task_runs SET agent_id = ${other} WHERE id = ${run}`, /never changes/);
		await assert.rejects(migrator`INSERT INTO task_runs (id, task_id, agent_id, agent_version_id, role) VALUES (${randomUUID()}, ${await taskOf()}, ${agent}, ${otherVersion!.id}, 'reviewer')`, /is not a version of agent/);
		await assert.rejects(migrator`INSERT INTO task_runs (id, task_id, agent_version_id, role) VALUES (${randomUUID()}, ${await taskOf()}, ${otherVersion!.id}, 'reviewer')`, /only with the agent/);
		const noAgent = randomUUID();
		await migrator`INSERT INTO task_runs (id, task_id, role) VALUES (${noAgent}, ${await taskOf()}, 'reviewer')`;
		assert.equal(await versionOfRun(noAgent), null);
	});
});

describe("the facts", () => {
	it("make one fact when a run ends, about the version it ran under, and none for a run that has not ended or is unclear", async () => {
		const agent = await agentOf(), task = await taskOf();
		const run = await runOf(task, agent);
		assert.equal((await factsOf(run)).length, 0);
		await migrator`UPDATE task_runs SET status = 'unclear' WHERE id = ${run}`;
		assert.equal((await factsOf(run)).length, 0, "unclear is not an end");
		await setConfiguration(agent, { model: "m2", instructions: "do it" });
		await migrator`UPDATE task_runs SET status = 'died' WHERE id = ${run}`;
		const [fact] = await factsOf(run);
		assert.deepEqual({ kind: fact!.kind, source_type: fact!.source_type, agent_id: fact!.agent_id, run_id: fact!.run_id, task_id: fact!.task_id, version: fact!.agent_version_id },
			{ kind: "run_died", source_type: "task_run", agent_id: agent, run_id: run, task_id: task, version: (await versionsOf(agent))[0]!.id }, "the version of the run, not the agent's present one");
	});

	it("make a fact for a run that is recorded as ended at its insert", async () => {
		const agent = await agentOf();
		const run = await runOf(await taskOf(), agent, "reviewer", "finished");
		assert.deepEqual((await factsOf(run)).map((f) => f.kind), ["run_finished"]);
	});

	it("are one per source row: a repeat of the source, or a second write of it, makes no second", async () => {
		const agent = await agentOf();
		const run = await runOf(await taskOf(), agent, "implementer", "finished");
		await migrator`UPDATE task_runs SET status = 'finished', result_summary = 'again' WHERE id = ${run}`;
		assert.equal((await factsOf(run)).length, 1);
		await assert.rejects(migrator`INSERT INTO personnel_facts (id, agent_id, agent_version_id, task_id, source_type, source_id, kind)
			SELECT ${randomUUID()}, agent_id, agent_version_id, task_id, 'task_run', ${run}, 'run_finished' FROM task_runs WHERE id = ${run}`, /personnel_facts_source/);
	});

	it("come from a check that passed or failed, not from one that did not run", async () => {
		const agent = await agentOf(), run = await runOf(await taskOf(), agent);
		const [passed, failed, skipped] = [randomUUID(), randomUUID(), randomUUID()];
		await migrator`INSERT INTO run_checks (id, run_id, name, status) VALUES (${passed}, ${run}, 'a', 'passed'), (${failed}, ${run}, 'b', 'failed'), (${skipped}, ${run}, 'c', 'not_run')`;
		assert.deepEqual([(await factsOf(passed))[0]?.kind, (await factsOf(failed))[0]?.kind, (await factsOf(skipped)).length], ["check_passed", "check_failed", 0]);
		assert.equal((await factsOf(passed))[0]!.run_id, run);
	});

	it("come from a review, about the implementer's run it judged, and from the answer to its finding, about the run that answered", async () => {
		const [author, reviewer] = [await agentOf({ provider: "p-author" }), await agentOf({ provider: "p-reviewer", capabilities: { roles: ["reviewer"] } })];
		const task = await taskOf();
		const implement = await runOf(task, author), reviewRun = await runOf(task, reviewer, "reviewer");
		const review = randomUUID();
		await migrator`INSERT INTO task_reviews (id, task_id, run_id, reviewer_id, round, verdict) VALUES (${review}, ${task}, ${reviewRun}, ${reviewer}, 1, 'fail')`;
		const [reviewFact] = await factsOf(review);
		assert.deepEqual({ kind: reviewFact!.kind, agent: reviewFact!.agent_id, run: reviewFact!.run_id }, { kind: "review_fail", agent: author, run: implement }, "the reviewer's verdict is a fact about the author");
		const outcome = randomUUID();
		await migrator`INSERT INTO review_finding_outcomes (id, review_id, finding_key, outcome, run_id) VALUES (${outcome}, ${review}, 'f1', 'accepted', ${implement})`;
		const [outcomeFact] = await factsOf(outcome);
		assert.deepEqual({ kind: outcomeFact!.kind, agent: outcomeFact!.agent_id, run: outcomeFact!.run_id }, { kind: "finding_accepted", agent: author, run: implement });
		const settleRun = await runOf(task, reviewer, "reviewer");
		const settle = randomUUID();
		await migrator`INSERT INTO task_reviews (id, task_id, run_id, reviewer_id, round, disputes_review_id, verdict) VALUES (${settle}, ${task}, ${settleRun}, ${reviewer}, 1, ${review}, 'pass')`;
		assert.equal((await factsOf(settle))[0]!.kind, "settle_pass");
	});

	it("make none for a review of a task that has no implementer run, or a run whose version is not recorded", async () => {
		const reviewer = await agentOf({ provider: "p-lonely" });
		const task = await taskOf();
		const reviewRun = await runOf(task, reviewer, "reviewer");
		const review = randomUUID();
		await migrator`INSERT INTO task_reviews (id, task_id, run_id, reviewer_id, round, verdict) VALUES (${review}, ${task}, ${reviewRun}, ${reviewer}, 1, 'pass')`;
		assert.equal((await factsOf(review)).length, 0);
		const bare = randomUUID();
		await migrator`INSERT INTO task_runs (id, task_id, role, status) VALUES (${bare}, ${await taskOf()}, 'implementer', 'finished')`;
		assert.equal((await factsOf(bare)).length, 0, "a run with no agent has no facts");
	});

	it("are immutable", async () => {
		const run = await runOf(await taskOf(), await agentOf(), "implementer", "finished");
		await assert.rejects(migrator`UPDATE personnel_facts SET kind = 'run_ok' WHERE source_id = ${run}`, /immutable/);
		await assert.rejects(migrator`DELETE FROM personnel_facts WHERE source_id = ${run}`, /immutable/);
	});
});

describe("a change of configuration", () => {
	it("starts the new version with no facts, and the old one keeps what it earned", async () => {
		const agent = await agentOf();
		await runOf(await taskOf(), agent, "implementer", "finished");
		await runOf(await taskOf(), agent, "implementer", "failed");
		await setCapabilities(agent, { roles: ["implementer"], tools: ["Read", "Bash", "Edit"] });
		const [v1, v2] = await versionsOf(agent);
		assert.deepEqual({ count: (await repo.personnel.profile(v1!.id))!.factCount, kinds: (await repo.personnel.profile(v1!.id))!.byKind }, { count: 2, kinds: [{ kind: "run_failed", count: 1 }, { kind: "run_finished", count: 1 }] });
		const fresh = (await repo.personnel.profile(v2!.id))!;
		assert.deepEqual({ count: fresh.factCount, first: fresh.firstFactAt, last: fresh.lastFactAt, kinds: fresh.byKind }, { count: 0, first: null, last: null, kinds: [] });
		await runOf(await taskOf(), agent, "implementer", "finished");
		assert.equal((await repo.personnel.profile(v2!.id))!.factCount, 1);
		assert.equal((await repo.personnel.profile(v1!.id))!.factCount, 2);
		assert.equal(await repo.personnel.profile(randomUUID()), undefined);
		assert.equal((await repo.personnel.facts(v1!.id)).length, 2);
	});
});

describe("who may write", () => {
	it("is nobody the API or the control component run as: versions and facts are read only for both", async () => {
		const bench = await benchPromise;
		const agent = await agentOf();
		const run = await runOf(await taskOf(), agent, "implementer", "finished");
		for (const url of [bench.apiUrl, bench.controlUrl]) {
			const sql = connectBench(url);
			try {
				assert.equal((await sql`SELECT 1 FROM personnel_facts WHERE source_id = ${run}`).length, 1);
				assert.equal((await sql`SELECT 1 FROM agent_versions WHERE agent_id = ${agent}`).length, 1);
				await assert.rejects(sql`INSERT INTO personnel_facts (id, agent_id, agent_version_id, task_id, source_type, source_id, kind) SELECT ${randomUUID()}, agent_id, agent_version_id, task_id, 'task_run', ${randomUUID()}, 'run_finished' FROM task_runs WHERE id = ${run}`, /permission denied/);
				await assert.rejects(sql`UPDATE personnel_facts SET kind = 'x'`, /permission denied/);
				await assert.rejects(sql`DELETE FROM personnel_facts`, /permission denied/);
				await assert.rejects(sql`INSERT INTO agent_versions (id, agent_id, version, config_hash) VALUES (${randomUUID()}, ${agent}, 9, 'x')`, /permission denied/);
				await assert.rejects(sql`UPDATE agent_versions SET model = 'x'`, /permission denied/);
			} finally {
				await sql.end();
			}
		}
	});

	it("still gets its facts and versions through the triggers when the control role does the writing", async () => {
		const bench = await benchPromise;
		const control = connectBench(bench.controlUrl);
		try {
			const agent = randomUUID(), task = await taskOf(), run = randomUUID();
			await control`INSERT INTO agents (id, provider, adapter_type, capabilities, configuration) VALUES (${agent}, 'claude', 'claude', '{}'::jsonb, '{"model":"m1"}'::jsonb)`;
			await control`INSERT INTO task_runs (id, task_id, agent_id, role, status) VALUES (${run}, ${task}, ${agent}, 'implementer', 'running')`;
			await control`UPDATE task_runs SET status = 'finished' WHERE id = ${run}`;
			assert.equal((await factsOf(run))[0]!.kind, "run_finished");
			assert.equal((await versionsOf(agent)).length, 1);
		} finally {
			await control.end();
		}
	});
});
