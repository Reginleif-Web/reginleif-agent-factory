// The retention sweep (control/retention.ts, database.md "Retention", D24): an expired log, artifact and execution folder is removed, a
// fresh one is kept, the folder of an execution that is not ended is kept whichever way it looks live, an unset period skips its kind and
// names the key, and the dry run is the same plan the sweep carries out. Real PostgreSQL (one disposable database per file, the
// control role that the Control Worker uses); the files live in a scratch directory removed through deploy/owned.ts.
//
// Execution folders lie on the machines: two machines (two `workers` rows, each with its own executions folder) are reached through a
// fake order transport that runs the real activity SweepExecutionFolders over that machine's folder, so the Control Worker's side
// (which runs it asks about, which row it marks) and the machine's side (which folder it removes) are both the production code.
//
// The periods below are test values (a day, a week, three days), chosen so that "expired" and "fresh" sit well apart; the sweep has no
// default of its own.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { CONTRACT_VERSION } from "../contracts/machine-activities.ts";
import type { MachineOrders } from "../control/machine-orders.ts";
import { loadSweepSeconds, planRetention, runRetention, type RetentionDeps } from "../control/retention.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { ExecutionFolder, writeFileExclusive } from "../runner/execution-folder.ts";
import { workspaceActivities } from "../worker/activities/workspace.ts";
import type { MachineDeps } from "../worker/activities/deps.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import type { OwnedDir } from "../deploy/owned.ts";

const bench = databaseBench(import.meta.url);
const NOW = new Date("2026-12-01T00:00:00.000Z");
const DAY = 86_400;
const ago = (seconds: number): string => new Date(NOW.getTime() - seconds * 1000).toISOString();
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

describe("the retention sweep", () => {
	let admin: ReturnType<typeof connectBench>;
	let controlSql: ReturnType<typeof postgres>;
	let control: Repo;
	let scratch: OwnedDir;
	let artifactsRoot: string;
	/** The executions folder of each machine, by the id of its `workers` row. */
	const roots = new Map<string, string>();

	const ids = {
		finalTask: randomUUID(), runningTask: randomUUID(), approvalTask: randomUUID(), approvalRun: randomUUID(), approvalLog: randomUUID(), approvalExec: randomUUID(),
		oldLog: randomUUID(), freshLog: randomUUID(), oldResult: randomUUID(), midResult: randomUUID(), runningTaskLog: randomUUID(), escaping: randomUUID(),
		oldRun: randomUUID(), freshRun: randomUUID(), liveRun: randomUUID(), diedRun: randomUUID(), goneRun: randomUUID(), oldRunB: randomUUID(),
		oldExec: randomUUID(), freshExec: randomUUID(), liveExec: randomUUID(), diedExec: randomUUID(), goneExec: randomUUID(), oldExecB: randomUUID(),
		machineA: randomUUID(), machineB: randomUUID(),
	};

	// The fake order transport: what a machine does with an order is the real activity over that machine's folder.
	const asked: { workerId: string; executionIds: string[] }[] = [];
	const unreachable = new Set<string>();
	const orders: Pick<MachineOrders, "sweepExecutionFolders"> = {
		sweepExecutionFolders: async (workerId, _sweepId, executionIds, endedBefore) => {
			asked.push({ workerId, executionIds: [...executionIds] });
			if (unreachable.has(workerId)) throw new Error("the machine did not answer");
			const machine = workspaceActivities({ layout: { executions: roots.get(workerId)! } } as unknown as MachineDeps);
			return machine.SweepExecutionFolders({ contractVersion: CONTRACT_VERSION, executionIds: [...executionIds], endedBefore: endedBefore.toISOString() });
		},
	};
	const deps = (overrides: Partial<RetentionDeps> = {}): RetentionDeps => ({ repo: control, orders, now: () => NOW, ...overrides });

	const setting = async (key: string, value: unknown): Promise<void> => {
		await admin`INSERT INTO settings(key,value) VALUES (${key}, ${jsonb(value)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
	};
	const artifact = async (id: string, task: string, run: string | null, type: string, key: string, confirmedAgo: number): Promise<void> => {
		await admin`INSERT INTO task_artifacts (id, task_id, run_id, artifact_type, storage_backend, storage_key, size, upload_state, created_at, confirmed_at)
			VALUES (${id}, ${task}, ${run}, ${type}, 'fs', ${key}, 10, 'confirmed', ${ago(confirmedAgo)}::timestamptz, ${ago(confirmedAgo)}::timestamptz)`;
		if (!key.startsWith("..")) {
			await mkdir(join(artifactsRoot, key, ".."), { recursive: true });
			await writeFile(join(artifactsRoot, key), "content");
		}
	};
	const run = async (id: string, task: string, attempt: number, status: string, execution: string, finishedAgo: number | null, worker: string = ids.machineA): Promise<void> => {
		await admin`INSERT INTO task_runs (id, task_id, attempt_number, role, status, execution_id, worker_id, finished_at)
			VALUES (${id}, ${task}, ${attempt}, 'implementer', ${status}, ${execution}, ${worker}, ${finishedAgo === null ? null : ago(finishedAgo)}::timestamptz)`;
	};
	const folderPath = (execution: string, worker: string = ids.machineA): string => join(roots.get(worker)!, execution);
	const gone = async (runId: string): Promise<boolean> => (await admin`SELECT execution_folder_gone_at FROM task_runs WHERE id = ${runId}`)[0]!.execution_folder_gone_at !== null;
	/** An execution folder on a machine; `endedAgo` writes its exit record, null leaves it without one (no end known). */
	const folder = async (execution: string, endedAgo: number | null, worker: string = ids.machineA): Promise<string> => {
		const f = new ExecutionFolder(roots.get(worker)!, execution);
		await f.ensureDir();
		await writeFile(f.specPath, "{}");
		await writeFile(f.markerPath, "{}");
		if (endedAgo !== null) await writeFileExclusive(f.exitPath, JSON.stringify({ executionId: execution, reason: "exited", exitCode: 0, signal: null, endedAt: ago(endedAgo) }));
		return f.dir;
	};

	before(async () => {
		const handle = await bench;
		await migrate({ url: handle.migratorUrl });
		admin = connectBench(handle.migratorUrl);
		controlSql = postgres(handle.controlUrl, { max: 2 });
		control = createRepo(drizzle(controlSql));
		scratch = await makeScratch("af-test-retention-");
		artifactsRoot = join(scratch.path, "artifacts");
		await mkdir(artifactsRoot);
		for (const [name, id] of [["machine-a", ids.machineA], ["machine-b", ids.machineB]] as const) {
			roots.set(id, join(scratch.path, name, "executions"));
			await mkdir(roots.get(id)!, { recursive: true });
			await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${id},${name},'online',${jsonb({ adapters: ["claude"] })}::text::jsonb)`;
		}

		await admin`INSERT INTO tasks (id, depth, status) VALUES (${ids.finalTask}, 0, 'ACCEPTED')`;
		await admin`INSERT INTO tasks (id, depth, status) VALUES (${ids.runningTask}, 0, 'RUNNING')`;
		// Runs of the final task: three ended well past or short of the period, one that died without an exit record, one the database
		// says is running although its folder has an old exit record. Runs of the running task: one live.
		await run(ids.oldRun, ids.finalTask, 1, "finished", ids.oldExec, 4 * DAY);
		// No finished_at on the row: only the exit record of the folder says the execution ended a day ago.
		await run(ids.freshRun, ids.finalTask, 2, "finished", ids.freshExec, null);
		await run(ids.diedRun, ids.finalTask, 3, "died", ids.diedExec, null);
		await run(ids.liveRun, ids.runningTask, 1, "running", ids.liveExec, null, ids.machineB);
		// The other machine: an expired folder of the same final task, and a run whose folder is not there at all (removed by hand).
		await run(ids.oldRunB, ids.finalTask, 4, "finished", ids.oldExecB, 5 * DAY, ids.machineB);
		await run(ids.goneRun, ids.finalTask, 5, "finished", ids.goneExec, 6 * DAY, ids.machineB);
		// A task that is not final (awaiting the owner's approval) keeps everything, however old and however ended its runs.
		await admin`INSERT INTO tasks (id, depth, status) VALUES (${ids.approvalTask}, 0, 'AWAITING_APPROVAL')`;
		await run(ids.approvalRun, ids.approvalTask, 1, "finished", ids.approvalExec, 30 * DAY, ids.machineB);
		await folder(ids.approvalExec, 30 * DAY, ids.machineB);
		await folder(ids.oldExec, 4 * DAY);
		await folder(ids.oldExecB, 5 * DAY, ids.machineB);
		await folder(ids.freshExec, 1 * DAY);
		await folder(ids.diedExec, null);
		await folder(ids.liveExec, null, ids.machineB);

		await artifact(ids.oldLog, ids.finalTask, ids.oldRun, "log", "logs/old.log", 2 * DAY);
		await artifact(ids.freshLog, ids.finalTask, ids.oldRun, "log", "logs/fresh.log", 3600);
		await artifact(ids.oldResult, ids.finalTask, ids.oldRun, "result", "results/old.txt", 8 * DAY);
		await artifact(ids.midResult, ids.finalTask, ids.oldRun, "result", "results/mid.txt", 3 * DAY);
		await artifact(ids.runningTaskLog, ids.runningTask, ids.liveRun, "log", "logs/running.log", 30 * DAY);
		await artifact(ids.approvalLog, ids.approvalTask, ids.approvalRun, "log", "logs/approval.log", 30 * DAY);
		await artifact(ids.escaping, ids.finalTask, ids.oldRun, "file", "../escape.txt", 30 * DAY);
		await writeFile(join(scratch.path, "escape.txt"), "outside the artifact root");

		await setting("retention.logSeconds", DAY);
		await setting("retention.artifactSeconds", 7 * DAY);
		await setting("retention.executionSeconds", 3 * DAY);
		await setting("artifacts.root", artifactsRoot);
	});
	after(async () => {
		await controlSql?.end();
		await admin?.end();
		await disposeScratch(scratch);
	});

	const refs = (items: readonly { kind: string; ref: string }[]): string[] => items.map((item) => `${item.kind}:${item.ref}`).sort();
	// The database names the candidates (ended runs of a final task, finished before the cut or with no end time on the row); the
	// machine decides each folder by its own exit record, so a fresh or died run's folder is asked about and kept.
	const candidates = (): string[] => [`log:${ids.oldLog}`, `artifact:${ids.oldResult}`, ...[ids.oldExec, ids.oldExecB, ids.goneExec, ids.freshExec, ids.diedExec].map((id) => `execution_folder:${id}`)].sort();

	it("a dry run lists the candidates and removes nothing, and asks no machine", { timeout: 60_000 }, async () => {
		asked.length = 0;
		const result = await runRetention(deps(), { dryRun: true });
		assert.deepEqual(result.plan.unset, []);
		assert.deepEqual(refs(result.plan.items), candidates(), "not a fresh log, a result inside its period, a running task, a task awaiting approval");
		assert.deepEqual(result.removed, []);
		assert.deepEqual(asked, [], "a dry run sent no order");
		assert.equal(await exists(join(artifactsRoot, "logs/old.log")), true, "a dry run removed a file");
		assert.equal(await exists(folderPath(ids.oldExec)), true, "a dry run removed a folder");
		assert.equal((await admin`SELECT upload_state FROM task_artifacts WHERE id = ${ids.oldLog}`)[0]!.upload_state, "confirmed");
		assert.equal(result.plan.refused.length, 1, "the key that leads out of the root is named and refused");
		assert.match(result.plan.refused[0]!, new RegExp(ids.escaping));
	});

	it("the sweep removes the expired folders on both machines and keeps everything else", { timeout: 60_000 }, async () => {
		asked.length = 0;
		const dry = await runRetention(deps(), { dryRun: true });
		const real = await runRetention(deps(), { dryRun: false });
		assert.deepEqual(real.problems, []);
		assert.deepEqual(refs(real.removed), [`log:${ids.oldLog}`, `artifact:${ids.oldResult}`, `execution_folder:${ids.oldExec}`, `execution_folder:${ids.oldExecB}`].sort(), "of the candidates, the expired ones go");
		assert.ok(refs(real.removed).every((ref) => refs(dry.plan.items).includes(ref)), "nothing outside the dry run's plan is removed");
		assert.deepEqual(asked.map((order) => order.workerId).sort(), [ids.machineA, ids.machineB].sort(), "one order per machine");
		assert.deepEqual(asked.find((order) => order.workerId === ids.machineB)!.executionIds.sort(), [ids.oldExecB, ids.goneExec].sort(), "a machine is asked about its own runs only");

		assert.equal(await exists(join(artifactsRoot, "logs/old.log")), false, "an expired log is removed");
		assert.equal(await exists(join(artifactsRoot, "results/old.txt")), false, "an expired artifact is removed");
		assert.equal(await exists(folderPath(ids.oldExec)), false, "an expired execution folder of machine A is removed");
		assert.equal(await exists(folderPath(ids.oldExecB, ids.machineB)), false, "an expired execution folder of machine B is removed");
		assert.equal(await exists(join(artifactsRoot, "logs/fresh.log")), true, "a fresh log is kept");
		assert.equal(await exists(join(artifactsRoot, "results/mid.txt")), true, "an artifact inside its period is kept");
		assert.equal(await exists(folderPath(ids.freshExec)), true, "a fresh execution folder is kept");
		assert.equal(await exists(folderPath(ids.liveExec, ids.machineB)), true, "the folder of a running execution is kept");
		assert.equal(await exists(folderPath(ids.diedExec)), true, "a folder with no exit record is kept");
		assert.equal(await exists(join(artifactsRoot, "logs/running.log")), true, "an artifact of a running task is kept");
		assert.equal(await exists(join(artifactsRoot, "logs/approval.log")), true, "an artifact of a task awaiting approval is kept");
		assert.equal(await exists(folderPath(ids.approvalExec, ids.machineB)), true, "a folder of a task that is not final is kept");
		assert.equal(await gone(ids.oldRun) && await gone(ids.oldRunB), true, "a removed folder's run is marked");
		assert.equal(await gone(ids.goneRun), true, "a folder that is not there is marked too");
		assert.equal(await gone(ids.freshRun) || await gone(ids.diedRun) || await gone(ids.approvalRun) || await gone(ids.liveRun), false, "a kept folder is not marked");
		assert.equal(await exists(join(scratch.path, "escape.txt")), true, "a key that leads out of the root removes nothing");

		const rows = await admin`SELECT id, upload_state, removed_at FROM task_artifacts WHERE task_id = ${ids.finalTask} ORDER BY id`;
		const stateOf = (id: string): string => rows.find((row) => row.id === id)!.upload_state as string;
		assert.equal(stateOf(ids.oldLog), "removed");
		assert.equal(stateOf(ids.oldResult), "removed");
		assert.equal(stateOf(ids.freshLog), "confirmed");
		assert.notEqual(rows.find((row) => row.id === ids.oldLog)!.removed_at, null);
		assert.equal((await admin`SELECT count(*)::int AS n FROM task_artifacts`)[0]!.n, 7, "no row was deleted");

		// A second sweep finds nothing more to do, and does not ask again about a folder that is gone.
		asked.length = 0;
		const second = await runRetention(deps(), { dryRun: false });
		assert.deepEqual(second.removed, []);
		assert.deepEqual(second.problems, [], "a folder kept by the rule is not a problem");
		assert.deepEqual(asked.flatMap((order) => order.executionIds).sort(), [ids.freshExec, ids.diedExec].sort(), "only the folders that were kept are asked again");
	});

	it("a machine that does not answer fails alone: the other machine is still swept and the folder is asked again later", { timeout: 60_000 }, async () => {
		const onA = randomUUID();
		const onB = randomUUID();
		const runA = randomUUID();
		const runB = randomUUID();
		await run(runA, ids.finalTask, 20, "finished", onA, 20 * DAY, ids.machineA);
		await run(runB, ids.finalTask, 21, "finished", onB, 20 * DAY, ids.machineB);
		await folder(onA, 20 * DAY, ids.machineA);
		await folder(onB, 20 * DAY, ids.machineB);
		unreachable.add(ids.machineB);
		try {
			const result = await runRetention(deps(), { dryRun: false });
			assert.equal(await exists(folderPath(onA)), false, "the machine that answered was swept");
			assert.equal(await exists(folderPath(onB, ids.machineB)), true, "the silent machine's folder stays");
			assert.equal(result.problems.length, 1);
			assert.match(result.problems[0]!, new RegExp(`machine ${ids.machineB}.*did not answer`));
			assert.equal(await gone(runB), false, "its run is not marked, so it is asked again");
		} finally {
			unreachable.delete(ids.machineB);
		}
		assert.deepEqual(refs((await runRetention(deps(), { dryRun: false })).removed), [`execution_folder:${onB}`], "once the machine answers, the folder goes");
		assert.equal(await exists(folderPath(onB, ids.machineB)), false);
	});

	it("the folder of a run the database calls live is kept even when its exit record is old", { timeout: 60_000 }, async () => {
		const execution = randomUUID();
		const runId = randomUUID();
		await run(runId, ids.finalTask, 9, "running", execution, null);
		const path = await folder(execution, 10 * DAY);
		// The same final task now has a run that may still be live: its expired log is kept too.
		const heldLog = randomUUID();
		await artifact(heldLog, ids.finalTask, ids.oldRun, "log", "logs/held.log", 20 * DAY);
		const result = await runRetention(deps(), { dryRun: false });
		assert.equal(await exists(join(artifactsRoot, "logs/held.log")), true, "a task with a live run loses nothing");
		assert.equal(refs(result.removed).includes(`execution_folder:${execution}`), false);
		assert.equal(await exists(path), true);
		await admin`UPDATE task_runs SET status = 'finished', finished_at = ${ago(10 * DAY)}::timestamptz WHERE id = ${runId}`;
		assert.deepEqual(refs((await runRetention(deps(), { dryRun: false })).removed), [`log:${heldLog}`, `execution_folder:${execution}`].sort(), "once the run is ended they go");
		assert.equal(await exists(path), false);
	});

	it("an unset or invalid period skips its kind, names the key, and removes nothing of that kind", { timeout: 60_000 }, async () => {
		const execution = randomUUID();
		await run(randomUUID(), ids.finalTask, 10, "finished", execution, 20 * DAY);
		const path = await folder(execution, 20 * DAY);
		const logKey = "logs/due.log";
		const logId = randomUUID();
		await artifact(logId, ids.finalTask, ids.oldRun, "log", logKey, 20 * DAY);
		const given: Record<string, unknown> = { "artifacts.root": artifactsRoot };
		const only = (keys: Record<string, unknown>): RetentionDeps => deps({ repo: { settings: { snapshot: async (wanted) => Object.fromEntries(wanted.filter((key) => key in keys).map((key) => [key, keys[key]])) }, tasks: control.tasks } });

		asked.length = 0;
		const none = await runRetention(only(given), { dryRun: false });
		assert.deepEqual(none.removed, []);
		assert.deepEqual(asked, [], "no period set: no machine is asked");
		assert.deepEqual(none.plan.unset.map((entry) => entry.split(":")[0]), ["retention.logSeconds", "retention.artifactSeconds", "retention.executionSeconds"]);
		assert.equal(await exists(join(artifactsRoot, logKey)), true);
		assert.equal(await exists(path), true);

		const invalid = await planRetention(only({ ...given, "retention.logSeconds": 0, "retention.executionSeconds": "3 days" }));
		assert.deepEqual(invalid.items, [], "zero and text are not periods");
		assert.match(invalid.unset.join("|"), /retention\.logSeconds: must be a positive number/);
		assert.match(invalid.unset.join("|"), /retention\.executionSeconds: must be a positive number/);

		const noRoot = await planRetention(only({ "retention.logSeconds": DAY }));
		assert.match(noRoot.unset.join("|"), /artifacts\.root: not set/);
		assert.deepEqual(noRoot.items, []);

		const noExecutions = await planRetention(deps({ orders: undefined }));
		assert.match(noExecutions.unset.join("|"), /machine orders/);
		assert.equal(refs(noExecutions.items).some((item) => item.startsWith("execution_folder:")), false);

		// Only the log period given: the log goes, the folder and the other artifacts stay.
		const logsOnly = await runRetention(only({ ...given, "retention.logSeconds": DAY }), { dryRun: false });
		assert.deepEqual(refs(logsOnly.removed), [`log:${logId}`]);
		assert.equal(await exists(path), true);
	});

	it("the sweep interval has no default", async () => {
		assert.deepEqual(await loadSweepSeconds({ snapshot: async () => ({}) }), { reason: "retention.sweepSeconds is not set" });
		assert.deepEqual(await loadSweepSeconds({ snapshot: async () => ({ "retention.sweepSeconds": -5 }) }), { reason: "retention.sweepSeconds must be a positive number of seconds" });
		assert.deepEqual(await loadSweepSeconds({ snapshot: async () => ({ "retention.sweepSeconds": 600 }) }), { seconds: 600 });
	});
});
