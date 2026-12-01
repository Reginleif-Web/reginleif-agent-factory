// The class "a record that a later step relies on is never written in production" (the `workspaces` rows a cleanup order reads, the
// `task_runs.worker_id` the brief reads). Two guards:
//  1. a scan of the production source: every table that production code reads has a production writer (an `insert` of application
//     code, or an INSERT of a migration's function or trigger), unless it is a named gap below. A reader that is added with no
//     writer fails here, and so does a gap that gets a writer and is not removed from the list.
//  2. a table of the audited sites of the run path: the production writer (RecordRun, the activity the workflow calls) and then the
//     production reader (the repo method a later step calls), against a real database. The reader sees what the writer wrote.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { RecordRun, type RecordRunInput } from "../control/activities/record-run.ts";
import { sessionIdOf } from "../contracts/session-id.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, databaseBench } from "./database-bench.ts";

const FACTORY = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------------------------------------------------------------
// 1. Every table a production reader uses has a production writer.
// ---------------------------------------------------------------------------------------------------------------------------------

/** Tables that production code reads and nothing in the tree writes yet. Each is a finding with a reason; none may hide a new gap. */
const KNOWN_GAPS: Readonly<Record<string, string>> = {
	owners: "no code creates the first owner row (the actor of every decision, read by ReadDecision): provisioning is not built",
	workers: "no code creates a `workers` row: registration only updates the row a token was issued for, and `POST /tokens` needs it to exist",
	task_artifacts: "its writers are the artifact upload routes, which answer 501 (tests/handler-coverage.test.ts); the worker's upload fails loudly",
};

const walk = (directory: string, extensions: readonly string[], found: string[] = []): string[] => {
	for (const name of readdirSync(directory)) {
		if (name === "node_modules" || name === "tests" || name === ".tmp" || name === "meta") continue;
		const path = join(directory, name);
		if (statSync(path).isDirectory()) walk(path, extensions, found);
		else if (extensions.some((extension) => path.endsWith(extension))) found.push(path);
	}
	return found;
};
const textOf = (files: readonly string[]): string[] => files.map((file) => readFileSync(file, "utf8"));

describe("every table a production reader uses has a production writer", () => {
	const sources = walk(FACTORY, [".ts"]);
	const schema = sources.filter((file) => relative(FACTORY, file).replaceAll("\\", "/").startsWith("db/schema/"));
	const code = textOf(sources.filter((file) => !schema.includes(file)));
	// A migration's function or trigger writes rows too (right_grants on an answer, history_erase_list on an erasure).
	const sql = textOf(walk(join(FACTORY, "db", "migrations"), [".sql"]));
	const tables = schema.flatMap((file) => [...readFileSync(file, "utf8").matchAll(/export const (\w+) = pgTable\("(\w+)"/g)].map((match) => ({ variable: match[1]!, name: match[2]! })));

	const readersOf = (table: { variable: string; name: string }): number => {
		const reads = new RegExp(`\\.from\\(\\s*${table.variable}\\b|(?:innerJoin|leftJoin)\\(\\s*${table.variable}\\b|\\b(?:FROM|JOIN)\\s+(?:public\\.)?${table.name}\\b`);
		return code.filter((text) => reads.test(text)).length;
	};
	const writersOf = (table: { variable: string; name: string }): number => {
		const typed = new RegExp(`\\.insert\\(\\s*${table.variable}\\s*\\)`);
		const raw = new RegExp(`\\bINSERT\\s+INTO\\s+(?:public\\.)?${table.name}\\b`, "i");
		return code.filter((text) => typed.test(text) || raw.test(text)).length + sql.filter((text) => raw.test(text)).length;
	};

	it("finds the tables of the schema (the scan itself is not vacuous)", () => {
		assert.ok(tables.length >= 40, `only ${tables.length} tables found`);
		for (const name of ["workspaces", "task_runs", "task_events", "tasks"]) assert.ok(tables.some((table) => table.name === name), name);
	});

	it("each table that is read is written, or is a named gap", () => {
		const unwritten = tables.filter((table) => readersOf(table) > 0 && writersOf(table) === 0).map((table) => table.name);
		assert.deepEqual(unwritten.filter((name) => !(name in KNOWN_GAPS)), [], "a table that production code reads and nothing writes");
	});

	it("a named gap still has no writer (a gap that got one leaves the list)", () => {
		for (const name of Object.keys(KNOWN_GAPS)) {
			const table = tables.find((item) => item.name === name);
			assert.ok(table, `${name} is not a table`);
			assert.ok(readersOf(table) > 0, `${name} has no reader any more: remove it from the list`);
			assert.equal(writersOf(table), 0, `${name} now has a writer: remove it from the list`);
		}
	});

	it("the workspaces row has its writer in RecordRun, not only an update of an existing row", () => {
		const table = tables.find((item) => item.name === "workspaces")!;
		assert.ok(readersOf(table) > 0);
		assert.ok(writersOf(table) > 0, "workspaces is read by the cleanup order and written by nothing");
	});
});

// ---------------------------------------------------------------------------------------------------------------------------------
// 2. The audited sites of the run path: production writer, then production reader.
// ---------------------------------------------------------------------------------------------------------------------------------

const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle>;
let repo: Repo;
const [project, agent, machine, task] = Array.from({ length: 4 }, () => randomUUID());
const NOW = new Date("2031-02-03T04:05:06.000Z");
const LATER = new Date("2031-02-03T05:00:00.000Z");
const MACHINE_NAME = "record-writers-machine";
const REPO_URL = "https://example.invalid/record-writers.git";

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 2 });
	db = drizzle(controlClient);
	repo = createRepo(db);
	await admin`INSERT INTO projects(id,name) VALUES (${project!}, 'record writers')`;
	await admin`INSERT INTO agents(id,name,provider,enabled) VALUES (${agent!},'writer','claude',true)`;
	await admin`INSERT INTO workers(id,machine_id) VALUES (${machine!}, ${MACHINE_NAME})`;
	await admin`INSERT INTO tasks(id,project_id,title,status,origin_type,depth,workflow_id,current_revision) VALUES (${task!},${project!},'record writers','ASSIGNED','owner',0,${"task-" + task!},1)`;
});
after(async () => { await controlClient?.end(); await admin?.end(); });

const record = (executionId: string, over: Partial<RecordRunInput>, at = NOW) =>
	RecordRun(db, { taskId: task!, executionId, role: "implementer", agentId: agent!, workerId: machine!, attemptNumber: null, status: "starting", ...over }, at);
const runOf = async (executionId: string) => (await repo.taskReads.runByExecution(executionId))!;

interface Site {
	/** The record and the step that relies on it. */
	readonly site: string;
	/** The production reader this site is read by (file and function). */
	readonly reader: string;
	/** The production writer this site is written by (file and function). */
	readonly writer: string;
	/** Runs the writer, then the reader, and asserts the reader sees the record. */
	readonly check: () => Promise<void>;
}

const SITES: readonly Site[] = [
	{
		site: "task_runs.worker_id: the machine of a run",
		reader: "db/repo/workers.ts workerOfExecution (the stop order's queue), api/run-brief.ts runOfMachine (the brief)",
		writer: "control/activities/record-run.ts RecordRun (workerId)",
		check: async () => {
			const execution = randomUUID();
			await record(execution, {});
			assert.equal(await repo.workers.workerOfExecution(execution), machine, "the stop order goes to the queue of the worker row the run was given to");
			assert.equal((await runOf(execution)).workerId, machine);
		},
	},
	{
		site: "workspaces: the worktree of a run, by task, path and machine",
		reader: "db/repo/tasks.ts cleanupWorktrees (the cleanup order), cleanupItems (its dry run)",
		writer: "control/activities/record-run.ts RecordRun (workspace, from the PrepareWorkspace result)",
		check: async () => {
			const execution = randomUUID();
			const worktreePath = `/worktrees/${execution}`;
			await record(execution, { workspace: { repository: REPO_URL, baseCommit: "base-1", worktreePath } });
			const trees = (await repo.tasks.cleanupWorktrees(task!)).filter((tree) => tree.worktreePath === worktreePath);
			assert.equal(trees.length, 1, "the cleanup order finds the worktree");
			assert.equal(trees[0]!.workerId, machine, "and the worker row of the machine that holds it (the id its queue is named by)");
			assert.ok((await repo.tasks.cleanupItems(task!)).some((item) => item.kind === "worktree" && item.ref === trees[0]!.id), "the dry run lists it");
			const row = (await admin`SELECT repository, base_commit, branch, state FROM workspaces WHERE id = ${trees[0]!.id}`)[0]!;
			assert.deepEqual([row.repository, row.base_commit, row.branch, row.state], [REPO_URL, "base-1", `task/${task}`, "prepared"]);
		},
	},
	{
		site: "task_runs.workspace_id: the run names its worktree",
		reader: "GET /tasks/{id}/runs (db/repo/task-reads.ts runs)",
		writer: "control/activities/record-run.ts RecordRun (workspace)",
		check: async () => {
			const execution = randomUUID();
			await record(execution, { workspace: { repository: REPO_URL, baseCommit: "base-2", worktreePath: `/worktrees/${execution}` } });
			const id = (await runOf(execution)).workspaceId;
			assert.ok(id, "the run row has its worktree");
			assert.equal((await admin`SELECT worktree_path FROM workspaces WHERE id = ${id!}`)[0]!.worktree_path, `/worktrees/${execution}`);
		},
	},
	{
		site: "workspaces.state: done when the run ends, so a cleanup order meets no worktree an agent still writes in",
		reader: "db/repo/tasks.ts cleanupItems and cleanupWorktrees (rows not cleaned), markWorktree",
		writer: "control/activities/record-run.ts RecordRun (an ended status), db/repo/tasks.ts markWorktree (cleaned, kept)",
		check: async () => {
			const execution = randomUUID();
			await record(execution, { workspace: { repository: REPO_URL, baseCommit: "base-3", worktreePath: `/worktrees/${execution}` } });
			const id = (await runOf(execution)).workspaceId!;
			const state = async (): Promise<string> => (await admin`SELECT state FROM workspaces WHERE id = ${id}`)[0]!.state as string;
			assert.equal(await state(), "prepared");
			await record(execution, { status: "unclear" }, LATER);
			assert.equal(await state(), "prepared", "an unclear run is not over");
			await record(execution, { status: "finished" }, LATER);
			assert.equal(await state(), "done");
			await repo.tasks.markWorktree(id, "cleaned", LATER);
			assert.equal(await state(), "cleaned");
			assert.ok(!(await repo.tasks.cleanupWorktrees(task!)).some((tree) => tree.id === id), "a cleaned worktree is not asked again");
		},
	},
	{
		site: "task_runs.finished_at: an ended run is not live",
		reader: "db/repo/rights.ts stopTargets (a suspension stops the live runs), api/handlers/rights.ts (a revocation stops the live runs of a participant), db/repo/task-reads.ts engineerRun, runsForSession",
		writer: "control/activities/record-run.ts RecordRun (finished, failed, died, cancelled)",
		check: async () => {
			const execution = randomUUID();
			const liveAgent = randomUUID();
			await admin`INSERT INTO agents(id,name,provider,enabled) VALUES (${liveAgent},'stop target','claude',true)`;
			await record(execution, { agentId: liveAgent });
			assert.ok((await repo.rightsSuspensions.stopTargets()).live.some((row) => row.agentId === liveAgent), "a run in progress is a stop target");
			assert.equal((await runOf(execution)).finishedAt, null);
			await record(execution, { agentId: liveAgent, status: "finished" }, LATER);
			assert.equal((await runOf(execution)).finishedAt?.toISOString(), LATER.toISOString());
			assert.ok(!(await repo.rightsSuspensions.stopTargets()).live.some((row) => row.agentId === liveAgent), "an ended run is not");
			await record(execution, { agentId: liveAgent, status: "finished" }, new Date(LATER.getTime() + 60_000));
			assert.equal((await runOf(execution)).finishedAt?.toISOString(), LATER.toISOString(), "the first end stays");
		},
	},
	{
		site: "task_runs.participant, role_assignment_id, profile_rights, session_id: what a right that ends needs to find the run",
		reader: "db/repo/rights.ts and migration 0007 af_0007_enqueue_stops (a right that ends stops the live runs whose profile holds it), api/handlers/rights.ts (the owner's revocation), api/run-brief.ts (the brief), db/repo/task-reads.ts runsForSession",
		writer: "control/activities/record-run.ts RecordRun (profileOf, on the call that creates the row); tests/rights-run-profile.test.ts runs the whole chain with a real grant",
		check: async () => {
			const execution = randomUUID();
			await record(execution, {});
			const row = await runOf(execution);
			assert.equal(row.participant, "implementer");
			assert.ok(Array.isArray(row.profileRights), "the profile is a list, empty when the run holds no right (null means no profile)");
			assert.equal(row.sessionId, sessionIdOf(execution), "a Claude run's session is the one the adapter starts it with");
		},
	},
	{
		site: "task_runs.started_at: when the run began",
		reader: "GET /tasks/{id}/runs (the TaskRun resource, api.md)",
		writer: "control/activities/record-run.ts RecordRun (the first call that is not `created`)",
		check: async () => {
			const execution = randomUUID();
			await record(execution, {});
			assert.equal((await runOf(execution)).startedAt?.toISOString(), NOW.toISOString());
			await record(execution, { status: "finished" }, LATER);
			assert.equal((await runOf(execution)).startedAt?.toISOString(), NOW.toISOString(), "a later call does not move it");
		},
	},
];

describe("the audited sites of the run path: what the writer writes, the reader reads", () => {
	for (const site of SITES) it(`${site.site} (${site.writer})`, async () => { await site.check(); });
	it("every site names its reader and its writer", () => {
		for (const site of SITES) assert.ok(site.reader.length > 0 && site.writer.length > 0, site.site);
	});
});
