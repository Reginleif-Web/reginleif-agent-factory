// Phase 5a acceptance, "dependency-and-limit": a project that allows ONE task at a time and three tasks, the third depending on the first. The second
// waits for capacity (its place is refused by the project limit), the third for the first task's acceptance; each is woken by the change that frees it
// (the database writes the wake, the relay delivers it: this test sends no signal), and all three finish in a valid order. Capacity is never held twice.
// One machine, the real composition (tests/parallel-world.ts).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { TEST_TIMEOUT_MS, startWorld, type World } from "./parallel-world.ts";

let world: World;
before(async () => { world = await startWorld("dep"); }, { timeout: 600_000 });
after(async () => { await world?.dispose(); });

describe("phase 5a: dependencies and a project limit", () => {
	test("dependency-and-limit: with a limit of one task, the second waits for capacity and the third for the first, with no hand signal", { timeout: TEST_TIMEOUT_MS }, async () => {
		const { sql, adapters, until, statusOf, startOf, wakesOf, refusedBy, liveClaims } = world;
		const project = await world.createProject("limit one", 1);
		const liveInProject = async (): Promise<number> => Number((await sql`SELECT count(*) AS n FROM capacity_claims WHERE project_id = ${project} AND released_at IS NULL`)[0]!.n);
		adapters.hold("one");
		const one = await world.createTask(project, "one", { capability: "code" });
		await until("the first task is running", [one], async () => startOf("one") !== undefined && (await statusOf(one)) === "RUNNING");
		const two = await world.createTask(project, "two", { capability: "code" });
		const three = await world.createTask(project, "three", { capability: "code", dependsOn: [one] });
		const all = [one, two, three];

		// The first task holds the project's only place: the others are refused by the limit and wait, nothing of theirs runs.
		await until("the others are refused by the project limit", all, async () => (await refusedBy(two, "project_limit")) && (await refusedBy(three, "project_limit")));
		assert.equal(await liveInProject(), 1);
		assert.equal((await liveClaims(one)).length, 1, "the place is the first task's");
		for (const id of [two, three]) {
			assert.equal((await sql`SELECT 1 FROM task_runs WHERE task_id = ${id} AND role = 'implementer'`).length, 0, "no implementer run of a task that waits");
			assert.notEqual(await statusOf(id), "RUNNING");
		}
		assert.equal(startOf("two"), undefined);
		assert.equal(startOf("three"), undefined);

		// The first task leaves its place by reaching the owner; the second takes it and reaches the owner too; the third, with the capacity free,
		// still waits: for the first task's acceptance, which the owner has not given.
		await adapters.release("one");
		await until("the first two wait for the owner and the third waits for its dependency", all, async () =>
			(await statusOf(one)) === "AWAITING_APPROVAL" && (await statusOf(two)) === "AWAITING_APPROVAL" && (await statusOf(three)) === "WAITING_DEPENDENCIES");
		assert.equal(await liveInProject(), 0, "no place is held: the third task waits for the first task, not for capacity");
		assert.equal((await sql`SELECT 1 FROM task_runs WHERE task_id = ${three} AND role = 'implementer'`).length, 0);
		assert.equal(startOf("three"), undefined, "the dependent task's agent did not start before its dependency was accepted");

		// The owner accepts the first task: the third is woken by the database (the dependency is met), takes the place and finishes.
		await world.approve(one);
		await world.approve(two);
		const owner = world.ownerApproves([three]);
		try {
			await until("all three are accepted", all, world.accepted(all));
		} finally {
			await owner.stop();
		}

		// The order is valid: the dependent task's agent started after the dependency was accepted; the project's places never overlapped.
		const order = (await sql`SELECT (SELECT min(created_at) FROM task_runs WHERE task_id = ${three} AND role = 'implementer') > (SELECT completed_at FROM tasks WHERE id = ${one}) AS later`)[0]!;
		assert.equal(order.later, true, "the third task's implementer started after the first task was accepted");
		const claims = await sql`SELECT task_id, created_at, released_at FROM capacity_claims WHERE project_id = ${project} ORDER BY created_at, released_at`;
		assert.ok(claims.length >= 3, "every task held a place");
		for (const claim of claims) assert.notEqual(claim.released_at, null, "every place was given back");
		for (let i = 1; i < claims.length; i++) assert.ok(claims[i]!.created_at >= claims[i - 1]!.released_at, `the places of the project never overlap (${i})`);
		// Each waiting task was woken by the database and the relay, and every wake was delivered.
		for (const id of [two, three]) {
			assert.ok((await wakesOf(id)).length >= 1, `${id} was woken`);
			assert.ok((await wakesOf(id)).every((state) => state === "done"));
		}
		assert.ok((await sql`SELECT 1 FROM task_events WHERE task_id = ${three} AND event_type = 'lifecycle_dependencies_satisfied'`).length === 1, "the dependency was found satisfied once");
		const failed = await sql`SELECT task_id, event_type FROM task_events WHERE task_id IN ${sql(all)} AND event_type IN ('lifecycle_machine_failure', 'lifecycle_run_lost')`;
		assert.equal(failed.length, 0, "no machine failure and no lost run in any task");
	});
});
