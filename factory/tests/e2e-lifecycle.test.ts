// The whole lifecycle through the REAL composition, once (phase 4 acceptance, the class behind three defects the first real runs found: a
// capability registered under one key and read under another, a planner's plan-local id used as a uuid, a reviewer started with no workspace of
// its own). Real: the PostgreSQL + Temporal docker stack (measure/stack.ts), the API, the Control Worker process (control/main.ts), the executor
// (worker/executor.ts: registration, both queues, every machine activity), Git over a local repository with a local bare remote, the runner
// process of every run. Fake: the model of every role (measure/accept/e2e-adapters.ts) and the pull request port. The seed, the Control Worker
// and the task body are the ones the acceptance driver uses (measure/accept/compose.ts), so a gap in how they are put together shows here first.
// The task is driven through the owner's API: create, plan, implement (the agent leaves its edit uncommitted), review that finds a defect,
// the implementer's dispute, the settling run, a second review, approval, publication. No clock is injected: the stack is real Temporal.
import assert from "node:assert/strict";
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { acceptanceTaskBody, apiCall, createTaskPlannedOnStandin, reportSettings, seedAcceptance, startControlWorker, type ControlProcess, type Seeded } from "../measure/accept/compose.ts";
import { fakeAcceptanceSettings } from "./acceptance-settings-fixture.ts";
import { createE2eAdapters, RESULT_FILE, type E2eLog } from "../measure/accept/e2e-adapters.ts";
import { detachedLauncher } from "../measure/fake-adapter.ts";
import { startMeasureStack, type MeasureStack } from "../measure/stack.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { runExecutor } from "../worker/executor.ts";
import { CREDENTIAL_API_TOKEN, memoryCredentials } from "../worker/credentials.ts";
import { openExecutionStore } from "../worker/runner-wiring.ts";
import { systemProcessTable } from "../runner/identity.ts";
import { layoutOf, parseWorkerSettings } from "../worker/settings.ts";
import { ENGINEER_TEST_MODEL, writeMachineFile } from "./engineer-machine-fixture.ts";
import { FakePullRequests } from "./worker-helpers.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const RELEASE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const REPO_URL = "https://example.invalid/e2e/repo.git";
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.invalid", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.invalid" };
const fwd = (path: string): string => path.replaceAll("\\", "/");
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", windowsHide: true }).trim();
/** The test's own timeout: several times the 181 s the lifecycle took in the full suite under load (the one that ends a stuck test). */
const LIFECYCLE_TEST_TIMEOUT_MS = 600_000;
/** What is left of the timeout when the wait ends, for reading the events and failing with them: two reads of the database and an assertion. */
const DIAGNOSE_MARGIN_MS = 30_000;
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

let scratch: OwnedDir;
let stack: MeasureStack;
let control: ControlProcess;
let seeded: Seeded;
let log: E2eLog;
let pullRequests: FakePullRequests;
let abort: AbortController;
let executor: Promise<unknown>;
let origin: string;

before(async () => {
	scratch = await makeScratch("af-e2e-");
	const root = scratch.path;
	const repo = join(root, "repo");
	origin = join(root, "origin.git");
	const factoryRoot = join(root, "factory-root");
	const scriptsDir = join(root, "scripts");
	for (const dir of [repo, factoryRoot, scriptsDir, join(root, "worktrees"), join(root, "release"), join(factoryRoot, "executions")]) mkdirSync(dir, { recursive: true });
	git(root, "init", "-q", "-b", "main", repo);
	// This repository owns its module format: project-local temp must not inherit RAF's parent type:module.
	writeFileSync(join(repo, "package.json"), JSON.stringify({ type: "commonjs" }));
	writeFileSync(join(repo, "calc.js"), "exports.add = (a, b) => a + b;\n");
	writeFileSync(join(repo, "calc.test.js"), "const test = require('node:test');\nconst assert = require('node:assert');\ntest('add', () => assert.equal(require('./calc.js').add(1, 2), 3));\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "seed");
	git(root, "init", "-q", "--bare", "-b", "main", origin);
	git(repo, "remote", "add", "origin", fwd(origin));
	// A project's remote always holds its default branch (the base of the pull request, and what the base check fetches: temporal.md "The base moved");
	// a target the remote lacks is a retried Git failure there, never "nothing to merge onto". The fixture's remote is the project's, so it has `main`.
	git(repo, "push", "-q", "origin", "main");

	stack = await startMeasureStack("af-e2e");
	const checks = [{ checkId: "unit", command: process.execPath.replaceAll("\\", "/"), args: ["--test"], timeoutSeconds: 120 }];
	seeded = await seedAcceptance(stack, { releaseDir: RELEASE_DIR, repositoryUrl: REPO_URL, checks, model: ENGINEER_TEST_MODEL, artifactsRoot: join(root, "artifacts"), platform: "windows", rights: [], settingsSource: "e2e-lifecycle-test", settingsOverrides: fakeAcceptanceSettings(reportSettings(RELEASE_DIR)) });
	// The machine file the Control Worker's start check reads (the chief engineer's wiring); nothing of it is run.
	await writeMachineFile(factoryRoot, root);
	control = await startControlWorker(stack, { factoryRoot, releaseDir: RELEASE_DIR, logDir: root });

	const settings = parseWorkerSettings({
		machineId: "e2e-m1", name: "e2e machine", platform: "windows",
		api: { baseUrl: stack.apiBase },
		temporal: { address: `127.0.0.1:${stack.temporalPort}`, namespace: stack.namespace, tls: null },
		credentials: {}, rafHomes: [join(root, "raf")], worktreesRoot: join(root, "worktrees"),
		repositories: [{ url: REPO_URL, path: repo, remotes: { origin: fwd(origin) }, defaultTarget: "origin" }],
		stopPollMs: 1000, heartbeatMs: 15_000,
	});
	const layout = layoutOf(factoryRoot);
	const launcher = detachedLauncher(layout.executions, process.env);
	const open = (id: string) => openExecutionStore(layout.executions, id, systemProcessTable);
	const adapters = createE2eAdapters({ open, launcher, scriptsDir });
	log = adapters.log;
	pullRequests = new FakePullRequests();
	abort = new AbortController();
	executor = runExecutor(
		{ settings, factoryRoot, releaseDir: join(root, "release"), version: "e2e" },
		{ credentials: memoryCredentials({ [CREDENTIAL_API_TOKEN]: seeded.base.workerToken }), launcher, adapters: { claude: adapters.claude, codex: adapters.codex }, pullRequests, tempRoots: [], abort: abort.signal },
	);
	for (let i = 0; i < 120; i++) {
		if ((await stack.admin`SELECT 1 FROM workers WHERE id = ${seeded.base.workerId} AND status = 'online'`).length > 0) return;
		await sleep(500);
	}
	throw new Error("the executor did not register");
}, { timeout: 600_000 });

after(async () => {
	abort?.abort();
	await executor?.catch(() => undefined);
	await control?.stop().catch(() => undefined);
	await stack?.dispose().catch(() => undefined);
	if (scratch !== undefined && process.env.E2E_KEEP === undefined) await disposeScratch(scratch);
});

describe("the lifecycle of one task through the real composition", () => {
	test("create, plan, implement, review with a dispute, settle, review again, approve, publish", { timeout: LIFECYCLE_TEST_TIMEOUT_MS }, async () => {
		const testStart = Date.now();
		const sql = stack.admin;
		const created = await createTaskPlannedOnStandin(stack, seeded, acceptanceTaskBody(seeded.base.projectId, "Add multiply(a, b) to calc.js."));
		assert.equal(created.status, 201, JSON.stringify(created.json));
		const taskId = created.taskId as string;

		let approved = false;
		let status = "";
		// The wait ends just before the test's own timeout, so a task stuck on a defect is reported with its events (below), never as a bare
			// timeout. It is derived from that timeout, not a number of its own: the lifecycle takes 85 s alone and 181 s inside the full suite
			// on the owner's machine, which runs under heavy sustained load as its normal condition; a fixed 150 s ran out in the suite.
		const deadline = testStart + LIFECYCLE_TEST_TIMEOUT_MS - DIAGNOSE_MARGIN_MS;
		for (;;) {
			status = String((await sql`SELECT status FROM tasks WHERE id = ${taskId}`)[0]?.status);
			if (["FAILED", "CANCELLED", "BLOCKED", "REJECTED"].includes(status)) {
				const events = await sql`SELECT event_type, payload FROM task_events WHERE task_id = ${taskId} ORDER BY created_at DESC LIMIT 8`;
				assert.fail(`the task ended ${status}: ${JSON.stringify(events)}`);
			}
			if (status === "AWAITING_APPROVAL" && !approved) {
				const revision = (await sql`SELECT current_revision FROM tasks WHERE id = ${taskId}`)[0]?.current_revision ?? 1;
				const answer = await apiCall(stack, seeded.ownerToken, "POST", `/tasks/${taskId}/approve`, { revision_number: revision, comment: "e2e: approved" });
				assert.ok(answer.status === 200 || answer.status === 202, JSON.stringify(answer.json));
				approved = true;
			}
			if (status === "ACCEPTED" && (await sql`SELECT 1 FROM task_events WHERE task_id = ${taskId} AND event_type LIKE '%published%'`).length > 0) break;
			if (Date.now() > deadline) {
				const events = await sql`SELECT event_type, payload FROM task_events WHERE task_id = ${taskId} ORDER BY created_at DESC LIMIT 6`;
				assert.fail(`the task did not finish: ${status}; ${JSON.stringify(events)}`);
			}
			await sleep(500);
		}

		// Every role ran, in order: the planner, the implementer, the review that found the defect, the rework that disputed it, the settling run, the second review.
		const roles = log.starts.map((start) => start.role);
		assert.deepEqual(roles, ["plan", "implement", "review", "implement", "settle", "review"]);
		// Each run is collected exactly once.
		const runs = log.starts.map((start) => start.executionId);
		assert.deepEqual([...log.collects].sort(), [...runs].sort(), "one collect per run");

		// A read-only role has its own worktree (temporal.md "Runs, their roles and their ids") that holds the implementer's result.
		const implementer = log.starts.find((start) => start.role === "implement")!;
		for (const start of log.starts.filter((entry) => entry.role === "review" || entry.role === "settle")) {
			assert.notEqual(start.worktreePath, implementer.worktreePath, `${start.role}: not the implementer's worktree`);
			assert.equal(start.sawResult, true, `${start.role}: the implementer's result is in its worktree`);
		}
		assert.equal(new Set(log.starts.map((start) => start.worktreePath)).size >= 4, true, "the planner, the implementer, the reviewer and the settling run each have a worktree");

		// The result is committed on the task branch by the worker, published once, and a pull request was opened once.
		const branch = `task/${taskId}`;
		assert.equal(git(origin, "show", `${branch}:${RESULT_FILE}`).includes("multiply"), true, "the published branch holds the implementer's file");
		assert.equal(git(origin, "log", "-1", "--format=%an", branch), "Agent Factory", "the worker committed what the agent left");
		assert.equal(pullRequests.count, 1);
		assert.equal(pullRequests.requests.length >= 1 && pullRequests.requests.every((request) => request.branch === branch), true);

		// The database agrees: the runs, one workspace per run, the proposal row derived from the plan-local id.
		const runRows = await sql`SELECT role, status FROM task_runs WHERE task_id = ${taskId} ORDER BY created_at`;
		assert.equal(runRows.length, roles.length);
		assert.equal(runRows.every((row) => row.status === "finished"), true, JSON.stringify(runRows));
		// The plan's one proposal is recorded under a row id of its own (the planner's id "p1" is plan-local, not a uuid). The children-per-parent
		// limit is not set by the measured settings, so it stays open and the task itself is implemented.
		const proposals = await sql`SELECT id, state FROM task_proposals WHERE task_id = ${taskId}`;
		assert.deepEqual((await sql`SELECT pull_request_url FROM workspaces WHERE task_id = ${taskId} AND branch = ${branch} AND pull_request_url IS NOT NULL`).map((row) => row.pull_request_url), ["https://example.invalid/owner/repo/pull/1"], "the implementer's workspace records the pull request"); assert.equal(proposals.length, 1, "the plan's one proposal is recorded");
		const capabilities = (await sql`SELECT capabilities FROM workers WHERE id = ${seeded.base.workerId}`)[0]?.capabilities as { adapters?: string[] };
		assert.deepEqual([...(capabilities.adapters ?? [])].sort(), ["claude", "codex"], "the machine registered the adapter types routing reads");
	});
});
