// The retention sweep (control/retention.ts, database.md "Retention", D24): an expired log, artifact and execution folder is removed, a
// fresh one is kept, the folder of an execution that is not ended is kept whichever way it looks live, an unset period skips its kind and
// names the key, and the dry run is the same plan the sweep carries out. Real PostgreSQL (one disposable database per file, the
// control role that the Control Worker uses); the files live in a scratch directory removed through deploy/owned.ts.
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

import { loadSweepSeconds, planRetention, runRetention, type RetentionDeps } from "../control/retention.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { ExecutionFolder, writeFileExclusive } from "../runner/execution-folder.ts";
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
	let executionsRoot: string;

	const ids = {
		finalTask: randomUUID(), runningTask: randomUUID(), approvalTask: randomUUID(), approvalRun: randomUUID(), approvalLog: randomUUID(), approvalExec: randomUUID(),
		oldLog: randomUUID(), freshLog: randomUUID(), oldResult: randomUUID(), midResult: randomUUID(), runningTaskLog: randomUUID(), escaping: randomUUID(),
		oldRun: randomUUID(), freshRun: randomUUID(), liveRun: randomUUID(), diedRun: randomUUID(), mismatchRun: randomUUID(),
		oldExec: randomUUID(), freshExec: randomUUID(), liveExec: randomUUID(), diedExec: randomUUID(), mismatchExec: randomUUID(),
	};
	const deps = (overrides: Partial<RetentionDeps> = {}): RetentionDeps => ({ repo: control, executionsRoot, now: () => NOW, ...overrides });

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
	const run = async (id: string, task: string, attempt: number, status: string, execution: string, finishedAgo: number | null): Promise<void> => {
		await admin`INSERT INTO task_runs (id, task_id, attempt_number, role, status, execution_id, finished_at)
			VALUES (${id}, ${task}, ${attempt}, 'implementer', ${status}, ${execution}, ${finishedAgo === null ? null : ago(finishedAgo)}::timestamptz)`;
	};
	/** An execution folder; `endedAgo` writes its exit record, null leaves it without one (no end known). */
	const folder = async (execution: string, endedAgo: number | null): Promise<string> => {
		const f = new ExecutionFolder(executionsRoot, execution);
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
		executionsRoot = join(scratch.path, "executions");
		await mkdir(artifactsRoot);
		await mkdir(executionsRoot);

		await admin`INSERT INTO tasks (id, depth, status) VALUES (${ids.finalTask}, 0, 'ACCEPTED')`;
		await admin`INSERT INTO tasks (id, depth, status) VALUES (${ids.runningTask}, 0, 'RUNNING')`;
		// Runs of the final task: three ended well past or short of the period, one that died without an exit record, one the database
		// says is running although its folder has an old exit record. Runs of the running task: one live.
		await run(ids.oldRun, ids.finalTask, 1, "finished", ids.oldExec, 4 * DAY);
		// No finished_at on the row: only the exit record of the folder says the execution ended a day ago.
		await run(ids.freshRun, ids.finalTask, 2, "finished", ids.freshExec, null);
		await run(ids.diedRun, ids.finalTask, 3, "died", ids.diedExec, null);
		await run(ids.liveRun, ids.runningTask, 1, "running", ids.liveExec, null);
		// A task that is not final (awaiting the owner's approval) keeps everything, however old and however ended its runs.
		await admin`INSERT INTO tasks (id, depth, status) VALUES (${ids.approvalTask}, 0, 'AWAITING_APPROVAL')`;
		await run(ids.approvalRun, ids.approvalTask, 1, "finished", ids.approvalExec, 30 * DAY);
		await folder(ids.approvalExec, 30 * DAY);
		await folder(ids.oldExec, 4 * DAY);
		await folder(ids.freshExec, 1 * DAY);
		await folder(ids.diedExec, null);
		await folder(ids.liveExec, null);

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
	const expected = (): string[] => [`log:${ids.oldLog}`, `artifact:${ids.oldResult}`, `execution_folder:${ids.oldExec}`].sort();

	it("a dry run lists the expired items and removes nothing", { timeout: 60_000 }, async () => {
		const result = await runRetention(deps(), { dryRun: true });
		assert.deepEqual(result.plan.unset, []);
		assert.deepEqual(refs(result.plan.items), expected(), "expired items only: not a fresh log, a result inside its period, a live or died run, a running task");
		assert.deepEqual(result.removed, []);
		assert.equal(await exists(join(artifactsRoot, "logs/old.log")), true, "a dry run removed a file");
		assert.equal(await exists(join(executionsRoot, ids.oldExec)), true, "a dry run removed a folder");
		assert.equal((await admin`SELECT upload_state FROM task_artifacts WHERE id = ${ids.oldLog}`)[0]!.upload_state, "confirmed");
		assert.equal(result.plan.refused.length, 1, "the key that leads out of the root is named and refused");
		assert.match(result.plan.refused[0]!, new RegExp(ids.escaping));
	});

	it("the sweep removes exactly what the dry run listed, and keeps everything else", { timeout: 60_000 }, async () => {
		const dry = await runRetention(deps(), { dryRun: true });
		const real = await runRetention(deps(), { dryRun: false });
		assert.deepEqual(real.problems, []);
		assert.deepEqual(refs(real.removed), refs(dry.plan.items), "the sweep and its dry run are one plan");

		assert.equal(await exists(join(artifactsRoot, "logs/old.log")), false, "an expired log is removed");
		assert.equal(await exists(join(artifactsRoot, "results/old.txt")), false, "an expired artifact is removed");
		assert.equal(await exists(join(executionsRoot, ids.oldExec)), false, "an expired execution folder is removed");
		assert.equal(await exists(join(artifactsRoot, "logs/fresh.log")), true, "a fresh log is kept");
		assert.equal(await exists(join(artifactsRoot, "results/mid.txt")), true, "an artifact inside its period is kept");
		assert.equal(await exists(join(executionsRoot, ids.freshExec)), true, "a fresh execution folder is kept");
		assert.equal(await exists(join(executionsRoot, ids.liveExec)), true, "the folder of a running execution is kept");
		assert.equal(await exists(join(executionsRoot, ids.diedExec)), true, "a folder with no exit record is kept");
		assert.equal(await exists(join(artifactsRoot, "logs/running.log")), true, "an artifact of a running task is kept");
		assert.equal(await exists(join(artifactsRoot, "logs/approval.log")), true, "an artifact of a task awaiting approval is kept");
		assert.equal(await exists(join(executionsRoot, ids.approvalExec)), true, "a folder of a task awaiting approval is kept");
		assert.equal(await exists(join(scratch.path, "escape.txt")), true, "a key that leads out of the root removes nothing");

		const rows = await admin`SELECT id, upload_state, removed_at FROM task_artifacts WHERE task_id = ${ids.finalTask} ORDER BY id`;
		const stateOf = (id: string): string => rows.find((row) => row.id === id)!.upload_state as string;
		assert.equal(stateOf(ids.oldLog), "removed");
		assert.equal(stateOf(ids.oldResult), "removed");
		assert.equal(stateOf(ids.freshLog), "confirmed");
		assert.notEqual(rows.find((row) => row.id === ids.oldLog)!.removed_at, null);
		assert.equal((await admin`SELECT count(*)::int AS n FROM task_artifacts`)[0]!.n, 7, "no row was deleted");

		// A second sweep finds nothing more to do.
		assert.deepEqual((await runRetention(deps(), { dryRun: false })).removed, []);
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

		const none = await runRetention(only(given), { dryRun: false });
		assert.deepEqual(none.removed, []);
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

		const noExecutions = await planRetention(deps({ executionsRoot: undefined }));
		assert.match(noExecutions.unset.join("|"), /executions folder of this machine/);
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
