// A right that ends stops the run that holds it (database.md "Where a right can live", governance.md "snapshot rule"). That needs the run
// row to say what the run holds: `participant`, `role_assignment_id`, `profile_rights` and, for a Claude run, `session_id`. The one
// production writer is RecordRun (control/activities/record-run.ts), called where the workflow assigns a run; every test here goes
// through it, as the Control Worker's own database role, and then ends the right the way production does (the database trigger of
// migration 0007, which the owner's revocation, a task end, a suspension and a role change all fire).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { RecordRun, type RecordRunInput } from "../control/activities/record-run.ts";
import { sessionIdOf } from "../contracts/session-id.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { briefRights } from "../rights/run-profile.ts";
import { connectBench, databaseBench } from "./database-bench.ts";

const bench = databaseBench(import.meta.url);
let admin: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle>;
let repo: Repo;

const [project, claude, codex, machine] = Array.from({ length: 4 }, () => randomUUID());
const NOW = new Date("2031-04-05T06:07:08.000Z");
const REPO_URL = "https://example.invalid/rights-run-profile.git";
const jsonb = (value: unknown): string => JSON.stringify(value);

before(async () => {
	const handle = await bench;
	await migrate({ url: handle.migratorUrl });
	admin = connectBench(handle.migratorUrl);
	controlClient = postgres(handle.controlUrl, { max: 2 });
	db = drizzle(controlClient);
	repo = createRepo(db);
	await admin`INSERT INTO projects(id,name,repository_url) VALUES (${project!}, 'rights run profile', ${REPO_URL})`;
	await admin`INSERT INTO agents(id,name,provider,enabled) VALUES (${claude!},'profile claude','claude',true), (${codex!},'profile codex','codex',true)`;
	await admin`INSERT INTO workers(id,machine_id) VALUES (${machine!}, 'rights-run-profile-machine')`;
});
after(async () => { await controlClient?.end(); await admin?.end(); });

const newTask = async (): Promise<string> => {
	const task = randomUUID();
	await admin`INSERT INTO tasks(id,project_id,title,status,origin_type,depth,workflow_id,current_revision) VALUES (${task},${project!},'profile task','ASSIGNED','owner',0,${"task-" + task},1)`;
	return task;
};

const record = (taskId: string, over: Partial<RecordRunInput> = {}, at = NOW) => {
	const executionId = over.executionId ?? randomUUID();
	return RecordRun(db, { taskId, executionId, role: "implementer", agentId: claude!, workerId: machine!, attemptNumber: 1, status: "starting", ...over }, at).then(() => executionId);
};
const runOf = async (executionId: string) => (await repo.taskReads.runByExecution(executionId))!;

/** An owner's grant of `tool:Edit` to `participant` of `task`: the request, the code step, the owner's press, and the grant the trigger writes. */
const grantTo = async (task: string, participant: string, target = "Edit"): Promise<string> => {
	const request = randomUUID(), owner = randomUUID(), confirmation = randomUUID(), answer = randomUUID();
	await admin`INSERT INTO owners (id) VALUES (${owner})`;
	await admin`INSERT INTO right_requests (id, task_id, handling_task_id, participant, action, target, conditions, request_hash)
		VALUES (${request}, ${task}, ${task}, ${participant}, 'tool', ${target}, '{}'::jsonb, ${request})`;
	await admin`INSERT INTO right_answers (id, request_id, step, step_kind, answer) VALUES (${randomUUID()}, ${request}, 1, 'code', 'call_owner')`;
	await admin`INSERT INTO confirmations (id, actor_id, target_id, request_hash, expires_at) VALUES (${confirmation}, ${owner}, ${request}, ${request}, 'infinity'::timestamptz)`;
	await admin`INSERT INTO right_answers (id, request_id, step, step_kind, answer, owner_act_ref) VALUES (${answer}, ${request}, 2, 'owner', 'grant', ${confirmation})`;
	return (await admin`SELECT id FROM right_grants WHERE answer_id = ${answer}`)[0]!.id as string;
};
const revoke = async (grant: string): Promise<void> => { await admin`UPDATE right_grants SET ended_at = now(), ended_by = 'revocation' WHERE id = ${grant}`; };
const stopsOf = async (task: string): Promise<string[]> =>
	(await admin`SELECT payload->>'run_id' AS run_id FROM outbox_events WHERE kind = 'stop_run' AND task_id = ${task} ORDER BY payload->>'run_id'`).map((row) => row.run_id as string);

describe("a run is recorded with what a right that ends needs to find it", () => {
	it("revoking a grant that a live run holds stops that run, and only the runs that hold it", async () => {
		const task = await newTask();
		const otherTask = await newTask();
		const grant = await grantTo(task, "implementer");
		const holder = await record(task);
		const otherParticipant = await record(task, { role: "reviewer", attemptNumber: null });
		const otherTasksRun = await record(otherTask);
		const held = await runOf(holder);
		assert.equal(held.participant, "implementer", "the run works as the participant of its role");
		assert.deepEqual(held.profileRights, [{ source: grant, action: "tool", target: "Edit", conditions: {} }]);
		assert.deepEqual((await runOf(otherParticipant)).profileRights, [], "a grant belongs to one participant: another participant's run holds none");
		assert.deepEqual((await runOf(otherTasksRun)).profileRights, [], "and to one task");

		await revoke(grant);
		assert.deepEqual(await stopsOf(task), [held.id], "the stop order of the run that holds the grant, and of no other");
		assert.deepEqual(await stopsOf(otherTask), []);
	});

	it("the next attempt of the same participant holds the grant again, a run that ended is not stopped", async () => {
		const task = await newTask();
		const grant = await grantTo(task, "implementer");
		const first = await record(task, { attemptNumber: 1 });
		await record(task, { executionId: first, status: "finished" }, new Date(NOW.getTime() + 1000));
		const second = await record(task, { attemptNumber: 2 });
		assert.deepEqual(((await runOf(second)).profileRights as { source: string }[]).map((right) => right.source), [grant], "the grant passes to the next attempt (G17)");
		await revoke(grant);
		assert.deepEqual(await stopsOf(task), [(await runOf(second)).id], "the finished attempt has nothing to stop");
	});

	it("a role right is held through the participant's assignment; ending the assignment stops the run", async () => {
		const task = await newTask();
		const regulation = randomUUID(), role = randomUUID(), assignment = randomUUID();
		await admin`INSERT INTO regulation_versions (id, status) VALUES (${regulation}, 'draft')`;
		await admin`INSERT INTO roles (id, name, version, status, regulation_version_id, rights)
			VALUES (${role}, ${role}, 1, 'draft', ${regulation}, ${jsonb([{ action: "tool", target: "Grep", conditions: {} }])}::text::jsonb)`;
		await admin`UPDATE regulation_versions SET status = 'active' WHERE id = ${regulation}`;
		await admin`INSERT INTO role_assignments (id, task_id, participant, role_id) VALUES (${assignment}, ${task}, 'implementer', ${role})`;
		const execution = await record(task);
		const run = await runOf(execution);
		assert.equal(run.roleAssignmentId, assignment, "a run takes the row of its participant when it starts");
		assert.deepEqual(run.profileRights, [{ source: "role", action: "tool", target: "Grep", conditions: {} }]);
		await admin`UPDATE role_assignments SET superseded_at = now() WHERE id = ${assignment}`;
		assert.deepEqual(await stopsOf(task), [run.id]);
	});

	it("a Claude run records its session, a Codex job's session is not known before it ran", async () => {
		const task = await newTask();
		const claudeRun = await record(task, { agentId: claude! });
		const codexRun = await record(task, { agentId: codex!, role: "reviewer", attemptNumber: null });
		assert.equal((await runOf(claudeRun)).sessionId, sessionIdOf(claudeRun));
		assert.equal((await runOf(codexRun)).sessionId, null);
		assert.deepEqual((await repo.taskReads.runsForSession(sessionIdOf(claudeRun))).map((row) => row.executionId), [claudeRun], "the reader of a session finds the run");
	});

	it("the profile is written once with the row: a later call changes none of it, and the chief engineer's run holds none", async () => {
		const task = await newTask();
		await grantTo(task, "implementer");
		const execution = await record(task);
		const before = await runOf(execution);
		await grantTo(task, "implementer", "Write");
		await record(task, { executionId: execution, status: "running" }, new Date(NOW.getTime() + 2000));
		await record(task, { executionId: execution, status: "finished" }, new Date(NOW.getTime() + 3000));
		const after = await runOf(execution);
		assert.deepEqual([after.participant, after.roleAssignmentId, after.profileRights, after.sessionId], [before.participant, before.roleAssignmentId, before.profileRights, before.sessionId]);
		assert.equal((before.profileRights as unknown[]).length, 1, "the grant made after the run began is not in its profile");

		const engineer = await record(task, { role: "chief_engineer", participant: "chief_engineer", attemptNumber: null });
		const engineerRow = await runOf(engineer);
		assert.deepEqual([engineerRow.participant, engineerRow.profileRights, engineerRow.roleAssignmentId, engineerRow.sessionId], ["chief_engineer", null, null, null]);
	});

	it("the brief hands the machine the stored profile, so the run holds what its row says; a suspended agent holds nothing", async () => {
		const task = await newTask();
		await grantTo(task, "implementer");
		const run = await runOf(await record(task));
		await grantTo(task, "implementer", "Write");
		const subject = { agentId: run.agentId, taskId: task, participant: run.participant, projectId: project!, repository: REPO_URL, machineId: "rights-run-profile-machine" };
		assert.deepEqual(await briefRights(repo, run.profileRights, subject), [{ action: "tool", target: "Edit", conditions: {} }], "the grant given after the run began is not handed to it");
		assert.deepEqual((await briefRights(repo, null, subject)).map((right) => right.target).sort(), ["Edit", "Write"], "a row with no stored profile gets the rights as they are");
		await admin`INSERT INTO rights_suspensions(id,agent_id,event_key,reason) VALUES (${randomUUID()},${claude!},${randomUUID()},'owner_stop')`;
		assert.deepEqual(await briefRights(repo, run.profileRights, subject), []);
	});
});
