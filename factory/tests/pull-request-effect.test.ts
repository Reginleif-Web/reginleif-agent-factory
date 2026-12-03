import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "../db/migrate.ts";
import { createRepo } from "../db/repo/index.ts";
import { taskRuns, workspaces } from "../db/schema/runs.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";
import { PersistTaskEvent } from "../control/index.ts";

// The `published` transition writes the pull request URL on the workspace of the implementer run that made the branch's commits
// (decisions.ts applyEffect), in the same transaction as the event. The rows are inserted directly: this file tests that write, not
// the run flow that creates the rows (task-lifecycle and e2e tests cover that).

const benchPromise = createDatabaseBench(import.meta.url);
let bench: Awaited<typeof benchPromise>;
let migrationClient: ReturnType<typeof connectBench>;
let controlClient: ReturnType<typeof connectBench>;
let controlRepo: ReturnType<typeof createRepo>;

const projectId = "27000000-0000-7000-8000-000000000001";
const taskId = "27000000-0000-7000-8000-000000000002";
const taskDefinitionId = "27000000-0000-7000-8000-000000000003";
const branch = "task/27000000-0000-7000-8000-000000000002";
const otherBranch = "task/27000000-0000-7000-8000-0000000000ff";
const url = "https://git.example.test/owner/repo/pull/1";
const otherUrl = "https://git.example.test/owner/repo/pull/2";
const olderImplementer = "27000000-0000-7000-8000-000000000011";
const newerImplementer = "27000000-0000-7000-8000-000000000012";
const reviewerWorkspace = "27000000-0000-7000-8000-000000000013";
const publishedEvent = "27000000-0000-7000-8000-000000000031";

before(async () => {
	bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migrationClient = connectBench(bench.migratorUrl);
	const db = drizzle(migrationClient);
	const migrationRepo = createRepo(db);
	await migrationRepo.projects.create({ id: projectId, name: "pull-request-effect", workspacePolicy: "worktree" });
	await migrationRepo.tasks.create({ id: taskId, projectId, title: "pull-request-effect", priority: 1 }, {
		id: taskDefinitionId, requirements: "test", acceptanceCriteria: [], constraints: {},
	});
	// The newest workspace on the branch is the reviewer's: the URL must not go there just because it is newest.
	await db.insert(workspaces).values([
		{ id: olderImplementer, taskId, branch, state: "done", createdAt: new Date("2026-01-01T00:00:00Z") },
		{ id: newerImplementer, taskId, branch, state: "done", createdAt: new Date("2026-01-02T00:00:00Z") },
		{ id: reviewerWorkspace, taskId, branch, state: "done", createdAt: new Date("2026-01-03T00:00:00Z") },
	]);
	await db.insert(taskRuns).values([
		{ id: "27000000-0000-7000-8000-000000000021", taskId, role: "implementer", attemptNumber: 1, workspaceId: olderImplementer },
		{ id: "27000000-0000-7000-8000-000000000022", taskId, role: "implementer", attemptNumber: 2, workspaceId: newerImplementer },
		{ id: "27000000-0000-7000-8000-000000000023", taskId, role: "reviewer", attemptNumber: 3, workspaceId: reviewerWorkspace },
	]);
	controlClient = connectBench(bench.controlUrl);
	controlRepo = createRepo(drizzle(controlClient));
});

after(async () => {
	await controlClient?.end();
	await migrationClient?.end();
	await bench?.dispose();
});

const publish = (id: string, dedupeKey: string, effectUrl: string, effectBranch = branch) => ({
	id, taskId, runId: null, eventType: "lifecycle_published", actorType: "workflow" as const, actorId: null,
	payload: { branch: effectBranch, url: effectUrl, created: true }, correlationId: null, dedupeKey,
	effect: { kind: "pullRequest" as const, branch: effectBranch, url: effectUrl },
});

const urlsOfWorkspaces = async (): Promise<Map<string, string | null>> => new Map((await drizzle(controlClient).select({ id: workspaces.id, url: workspaces.pullRequestUrl })
	.from(workspaces).where(eq(workspaces.taskId, taskId))).map((row) => [row.id, row.url]));

const eventsWithKey = async (dedupeKey: string): Promise<number> =>
	(await controlRepo.taskEvents.stream({ below: "18446744073709551615", taskId })).filter((row) => row.dedupeKey === dedupeKey).length;

test("the published event records its URL on the newest implementer workspace of the branch", async () => {
	await PersistTaskEvent(controlRepo.taskEvents, publish(publishedEvent, "lifecycle:1", url));
	const urls = await urlsOfWorkspaces();
	assert.equal(urls.get(newerImplementer), url);
	assert.equal(urls.get(olderImplementer), null);
	assert.equal(urls.get(reviewerWorkspace), null);
});

test("a replay of the published event keeps the URL and writes no second event", async () => {
	const retry = await PersistTaskEvent(controlRepo.taskEvents, publish(publishedEvent, "lifecycle:1", url));
	assert.equal(retry.id, publishedEvent);
	assert.equal((await urlsOfWorkspaces()).get(newerImplementer), url);
	assert.equal(await eventsWithKey("lifecycle:1"), 1);
});

test("a different URL for a workspace that already has one is refused, and the event with it", async () => {
	await assert.rejects(PersistTaskEvent(controlRepo.taskEvents, publish("27000000-0000-7000-8000-000000000032", "lifecycle:2", otherUrl)),
		/already records the pull request/);
	assert.equal((await urlsOfWorkspaces()).get(newerImplementer), url);
	assert.equal(await eventsWithKey("lifecycle:2"), 0);
});

test("a published event with no implementer workspace on its branch is refused, and the event with it", async () => {
	await assert.rejects(PersistTaskEvent(controlRepo.taskEvents, publish("27000000-0000-7000-8000-000000000033", "lifecycle:3", otherUrl, otherBranch)),
		/no implementer workspace/);
	assert.equal(await eventsWithKey("lifecycle:3"), 0);
});
