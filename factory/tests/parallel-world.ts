// The world of the phase 5a acceptance files (parallel-acceptance, authority-separation, dependency-and-limit): ONE machine through the real composition.
// Real: the PostgreSQL + Temporal docker stack (measure/stack.ts), the API, the Control Worker process (control/main.ts, with its outbox relay), the
// executor (worker/executor.ts: both queues, every machine activity), Git over a local repository with a local bare remote, the runner process of every
// run. Fake: the model of every role (tests/parallel-adapters.ts: a Claude-type and a Codex-type agent that decide what they may do by the real hook and
// the real sandbox profile) and the pull request port. Nothing in these files sends a signal: tasks are woken by the database and the relay, and
// decided by the owner's API.
//
// Not expressible on one machine: a second machine (the gateway, D28) and the confinement of a real Codex job by its OS sandbox (only its mode is checked).
import assert from "node:assert/strict";
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { acceptanceTaskBody, apiCall, reportSettings, seedAcceptance, startControlWorker, type ControlProcess, type Seeded } from "../measure/accept/compose.ts";
import { ACTIVITIES, placeHasQueue, type ActivityName } from "../control/activity-catalog.ts";
import { fakeAcceptanceSettings } from "./acceptance-settings-fixture.ts";
import { detachedLauncher } from "../measure/fake-adapter.ts";
import { startMeasureStack, type MeasureStack } from "../measure/stack.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { runExecutor } from "../worker/executor.ts";
import { CREDENTIAL_API_TOKEN, memoryCredentials } from "../worker/credentials.ts";
import { openExecutionStore } from "../worker/runner-wiring.ts";
import { systemProcessTable } from "../runner/identity.ts";
import { layoutOf, parseWorkerSettings } from "../worker/settings.ts";
import { ENGINEER_TEST_MODEL, writeMachineFile } from "./engineer-machine-fixture.ts";
import { HOLD_BOUND_MS, createParallelAdapters, type ParallelAdapters, type StartRecord } from "./parallel-adapters.ts";
import { testTimeouts } from "./temporal/timeouts.ts";
import { FakePullRequests } from "./worker-helpers.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const RELEASE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const REPO_URL = "https://example.invalid/parallel/repo.git";
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "par", GIT_AUTHOR_EMAIL: "par@example.invalid", GIT_COMMITTER_NAME: "par", GIT_COMMITTER_EMAIL: "par@example.invalid" };
const fwd = (path: string): string => path.replaceAll("\\", "/");
export const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", windowsHide: true }).trim();
export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const jsonb = (value: unknown): string => JSON.stringify(value);

/** What the owner has granted every run (registry `permission` records): the implementer's file tools and the Codex sandbox that may write. */
const OWNER_RIGHTS = [
	{ action: "tool", target: "Edit", conditions: {} },
	{ action: "tool", target: "Write", conditions: {} },
	{ action: "sandbox", target: "workspace-write", conditions: {} },
];
export const CHECKS = [{ checkId: "unit", command: process.execPath.replaceAll("\\", "/"), args: ["--test"], timeoutSeconds: 120 }];
/** A wait ends before the test's own timeout, so a stuck scenario is reported with the state of its tasks, never as a bare timeout. */
const WAIT_MS = 420_000;
export const TEST_TIMEOUT_MS = HOLD_BOUND_MS;
/** The one capability only the Codex-type agent verifies: a task that asks for it can be taken by that agent alone. */
export const CODEX_ONLY = "codex-only";
const DOOMED = ["FAILED", "CANCELLED", "REJECTED", "BLOCKED"];
/** The work of the seed repository: everything else at the root of a worktree is a task's result. */
export const SEED_JS = ["calc.js", "calc.test.js"];

const machineTimeouts = (): Record<string, number> =>
	Object.fromEntries(Object.entries(testTimeouts()).filter(([key]) => placeHasQueue(ACTIVITIES[/^act\.([A-Za-z]+)\./u.exec(key)![1] as ActivityName].place)));

export interface TaskOptions { capability?: string; extra?: boolean; dependsOn?: string[] }

export interface World {
	readonly stack: MeasureStack;
	readonly sql: MeasureStack["admin"];
	readonly seeded: Seeded;
	readonly adapters: ParallelAdapters;
	readonly pullRequests: FakePullRequests;
	readonly origin: string;
	readonly claudeAgent: string;
	readonly codexAgent: string;
	readonly dispose: () => Promise<void>;
	statusOf(taskId: string): Promise<string>;
	eventsOf(taskId: string, limit?: number): Promise<string>;
	lookOf(taskIds: readonly string[]): Promise<string>;
	/** Polls `probe` until it answers something; a watched task that ends in a state the scenario does not expect fails the wait at once, with its events. */
	until<T>(label: string, watch: readonly string[], probe: () => Promise<T | false | null | undefined>): Promise<T>;
	createProject(name: string, maxConcurrentTasks?: number): Promise<string>;
	createTask(projectId: string, unit: string, options?: TaskOptions): Promise<string>;
	approve(taskId: string): Promise<void>;
	/** The owner approves each task once it asks; `stop` ends the loop and reports the first failure of it. */
	ownerApproves(taskIds: readonly string[]): { stop: () => Promise<void> };
	startOf(unit: string, role?: string): StartRecord | undefined;
	runOf(taskId: string, role: string): Promise<{ id: string; status: string; execution_id: string; agent_id: string }>;
	published(taskId: string): Promise<number>;
	accepted(taskIds: readonly string[]): () => Promise<boolean>;
	workOf(worktree: string): string[];
	treeOf(branch: string): string[];
	liveClaims(taskId: string): Promise<{ agent_id: string; exclusive_key: string | null }[]>;
	refusedBy(taskId: string, filter: string): Promise<boolean>;
	wakesOf(taskId: string): Promise<string[]>;
}

/** Builds the machine, the stack and the two agents; `prefix` names the namespace and the scratch folder of the file. */
export const startWorld = async (prefix: string): Promise<World> => {
	const scratch: OwnedDir = await makeScratch(`af-${prefix}-`);
	const root = scratch.path;
	const repo = join(root, "repo");
	const origin = join(root, "origin.git");
	const factoryRoot = join(root, "factory-root");
	const scriptsDir = join(root, "scripts");
	const holdDir = join(root, "holds");
	for (const dir of [repo, factoryRoot, scriptsDir, holdDir, join(root, "worktrees"), join(root, "release"), join(factoryRoot, "executions")]) mkdirSync(dir, { recursive: true });
	git(root, "init", "-q", "-b", "main", repo);
	// This repository owns its module format: project-local temp must not inherit RAF's parent type:module.
	writeFileSync(join(repo, "package.json"), JSON.stringify({ type: "commonjs" }));
	writeFileSync(join(repo, "calc.js"), "exports.add = (a, b) => a + b;\n");
	writeFileSync(join(repo, "calc.test.js"), "const test = require('node:test');\nconst assert = require('node:assert');\ntest('add', () => assert.equal(require('./calc.js').add(1, 2), 3));\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "seed");
	git(root, "init", "-q", "--bare", "-b", "main", origin);
	git(repo, "remote", "add", "origin", fwd(origin));
	// The base check fetches the project's default branch from the remote: a remote that lacks it is a Git failure, so the remote holds `main`.
	git(repo, "push", "-q", "origin", "main");

	const stack = await startMeasureStack(`af-${prefix}`);
	const abort = new AbortController();
	let control: ControlProcess | undefined;
	let executor: Promise<unknown> | undefined;
	const dispose = async (): Promise<void> => {
		abort.abort();
		await executor?.catch(() => undefined);
		await control?.stop().catch(() => undefined);
		await stack.dispose().catch(() => undefined);
		if (process.env.E2E_KEEP === undefined) await disposeScratch(scratch);
	};
	try {
		const sql = stack.admin;
		const seeded = await seedAcceptance(stack, {
			releaseDir: RELEASE_DIR, repositoryUrl: REPO_URL, checks: CHECKS, model: ENGINEER_TEST_MODEL, artifactsRoot: join(root, "artifacts"), platform: "windows",
			rights: OWNER_RIGHTS, settingsSource: "parallel-acceptance-test",
			// The activity timeouts of the workflow tests (tests/temporal/timeouts.ts) for every machine activity: far above any load, never reached by
			// waiting for them. The local ones keep the bench values of `fakeAcceptanceSettings`: the real Control Worker of this stack refuses to start
			// with a local activity at or above its workflow task timeout (10 s), and the 48 s of the time-skipping bench are above that.
			settingsOverrides: { ...fakeAcceptanceSettings(reportSettings(RELEASE_DIR)), ...machineTimeouts() },
		});
		// Two agents that can do any role (the reviewer is picked by provider, never the author's), told apart for routing by one capability only the Codex one verifies.
		const claudeAgent = seeded.base.agentId;
		const codexAgent = seeded.standinAgentId;
		const caps = (verified: string[], cost: number) => jsonb({ verified, tools: ["read", "edit", "shell"], needsNetwork: false, platforms: ["windows"], cost, roles: ["implementer", "planner", "reviewer"] });
		await sql`UPDATE agents SET capabilities = ${caps(["code"], 1)}::text::jsonb, concurrency_limit = 6 WHERE id = ${claudeAgent}`;
		await sql`UPDATE agents SET capabilities = ${caps(["code", CODEX_ONLY], 2)}::text::jsonb, concurrency_limit = 6 WHERE id = ${codexAgent}`;
		await writeMachineFile(factoryRoot, root);
		control = await startControlWorker(stack, { factoryRoot, releaseDir: RELEASE_DIR, logDir: root });

		const settings = parseWorkerSettings({
			machineId: "par-m1", name: "parallel machine", platform: "windows",
			api: { baseUrl: stack.apiBase },
			temporal: { address: `127.0.0.1:${stack.temporalPort}`, namespace: stack.namespace, tls: null },
			credentials: {}, rafHomes: [join(root, "raf")], worktreesRoot: join(root, "worktrees"),
			repositories: [{ url: REPO_URL, path: repo, remotes: { origin: fwd(origin) }, defaultTarget: "origin" }],
			stopPollMs: 1000, heartbeatMs: 15_000,
		});
		const layout = layoutOf(factoryRoot);
		const launcher = detachedLauncher(layout.executions, process.env);
		const open = (id: string) => openExecutionStore(layout.executions, id, systemProcessTable);
		const adapters = createParallelAdapters({ open, launcher, scriptsDir, holdDir });
		const pullRequests = new FakePullRequests();
		executor = runExecutor(
			{ settings, factoryRoot, releaseDir: join(root, "release"), version: "par" },
			{ credentials: memoryCredentials({ [CREDENTIAL_API_TOKEN]: seeded.base.workerToken }), launcher, adapters: { claude: adapters.claude, codex: adapters.codex }, pullRequests, tempRoots: [], abort: abort.signal },
		);
		for (let i = 0; ; i++) {
			if ((await sql`SELECT 1 FROM workers WHERE id = ${seeded.base.workerId} AND status = 'online'`).length > 0) break;
			if (i >= 120) throw new Error("the executor did not register");
			await sleep(500);
		}

		const statusOf = async (taskId: string): Promise<string> => String((await sql`SELECT status FROM tasks WHERE id = ${taskId}`)[0]?.status);
		const eventsOf = async (taskId: string, limit = 8): Promise<string> =>
			JSON.stringify((await sql`SELECT event_type, payload FROM task_events WHERE task_id = ${taskId} ORDER BY seq DESC LIMIT ${limit}`).map((row) => [row.event_type, row.payload]));
		const lookOf = async (taskIds: readonly string[]): Promise<string> => (await Promise.all(taskIds.map(async (id) => `${id}: ${await statusOf(id)} ${await eventsOf(id, 6)}`))).join("\n");
		const approve = async (taskId: string): Promise<void> => {
			const revision = (await sql`SELECT current_revision FROM tasks WHERE id = ${taskId}`)[0]?.current_revision ?? 1;
			const answer = await apiCall(stack, seeded.ownerToken, "POST", `/tasks/${taskId}/approve`, { revision_number: revision, comment: "parallel acceptance: approved" });
			assert.ok(answer.status === 200 || answer.status === 202, JSON.stringify(answer.json));
		};
		const published = async (taskId: string): Promise<number> => (await sql`SELECT 1 FROM task_events WHERE task_id = ${taskId} AND event_type LIKE '%published%'`).length;

		return {
			stack, sql, seeded, adapters, pullRequests, origin, claudeAgent, codexAgent, dispose, statusOf, eventsOf, lookOf, approve, published,
			async until(label, watch, probe) {
				const deadline = Date.now() + WAIT_MS;
				for (;;) {
					for (const id of watch) {
						const status = await statusOf(id);
						if (DOOMED.includes(status)) assert.fail(`${label}: task ${id} ended ${status}\n${await lookOf(watch)}`);
					}
					const answer = await probe();
					if (answer !== false && answer !== null && answer !== undefined) return answer;
					if (Date.now() > deadline) assert.fail(`${label}: not reached\n${await lookOf(watch)}`);
					await sleep(300);
				}
			},
			async createProject(name, maxConcurrentTasks) {
				const answer = await apiCall(stack, seeded.ownerToken, "POST", "/projects", { name, repository_url: REPO_URL, default_branch: "main", settings: { checks: CHECKS } });
				assert.equal(answer.status, 201, JSON.stringify(answer.json));
				const projectId = (answer.json as { id: string }).id;
				// What `seedAcceptance` writes for its own project (version 2 there: the tool list the routing filter reads), with the limit of the file's scenario.
				await sql`INSERT INTO execution_policies (id, project_id, version, allowed_commands, allowed_directories, allowed_repositories, network, git_operations, confirmation_required, allowed_tools, max_run_seconds, max_concurrent_tasks, created_by)
					VALUES (gen_random_uuid(), ${projectId}, 1, '{}', '{}', '{}', '{}', '{}', '{}', ARRAY['read','edit','shell'], 900, ${maxConcurrentTasks ?? null}, ${seeded.base.ownerId})`;
				return projectId;
			},
			async createTask(projectId, unit, options = {}) {
				const body = {
					...acceptanceTaskBody(projectId, `Do the work of ${unit}. [unit:${unit}]${options.extra === true ? " [plan:extra]" : ""}`),
					title: `Unit ${unit}`, constraints: options.capability === undefined ? {} : { requiredCapability: options.capability }, depends_on: options.dependsOn ?? [],
				};
				const answer = await apiCall(stack, seeded.ownerToken, "POST", "/tasks", body);
				assert.equal(answer.status, 201, JSON.stringify(answer.json));
				return (answer.json as { id: string }).id;
			},
			ownerApproves(taskIds) {
				const done = new Set<string>();
				let running = true;
				let failure: unknown = null;
				const loop = (async () => {
					while (running) {
						for (const id of taskIds) {
							if (done.has(id) || (await statusOf(id)) !== "AWAITING_APPROVAL") continue;
							done.add(id);
							try { await approve(id); } catch (error) { failure = error; running = false; }
						}
						await sleep(400);
					}
				})();
				return { stop: async () => { running = false; await loop; if (failure !== null) throw failure; } };
			},
			startOf: (unit, role = "implement") => adapters.log.starts.find((start) => start.unit === unit && start.role === role),
			runOf: async (taskId, role) => (await sql`SELECT id, status, execution_id, agent_id FROM task_runs WHERE task_id = ${taskId} AND role = ${role} ORDER BY created_at LIMIT 1`)[0] as never,
			accepted: (taskIds) => async () => (await Promise.all(taskIds.map(async (id) => (await statusOf(id)) === "ACCEPTED" && (await published(id)) > 0))).every(Boolean),
			workOf: (worktree) => readdirSync(worktree).filter((name) => name.endsWith(".js") && !SEED_JS.includes(name)).sort(),
			treeOf: (branch) => git(origin, "ls-tree", "-r", "--name-only", branch).split("\n").filter(Boolean).sort(),
			liveClaims: async (taskId) => [...(await sql`SELECT agent_id, exclusive_key FROM capacity_claims WHERE task_id = ${taskId} AND released_at IS NULL`)] as never,
			refusedBy: async (taskId, filter) =>
				(await sql`SELECT 1 FROM task_events WHERE task_id = ${taskId} AND event_type = 'agent_routed' AND payload->'failedFilters' @> ${jsonb([filter])}::text::jsonb`).length > 0,
			wakesOf: async (taskId) => (await sql`SELECT state FROM outbox_events WHERE kind = 'wake' AND task_id = ${taskId} ORDER BY seq`).map((row) => String(row.state)),
		};
	} catch (error) {
		await dispose();
		throw error;
	}
};
