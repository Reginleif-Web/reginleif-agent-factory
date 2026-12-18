// Phase 5a acceptance, "parallel-two-agents" (the owner's spec for phase 5: "several agents work at once without conflicts"). A Claude-type and a Codex-type
// implementer work on tasks of ONE repository at the same time, on one machine, through the real composition (tests/parallel-world.ts): each in a
// worktree and a branch of its own, none writing into the other's; each reviewed by the agent of the other provider in a worktree of its own; each
// accepted once and published once. A second Codex task meets the machine's one Codex job: it waits (routed again when the job's place is free,
// woken by the database through the relay) and is never failed at its start; the Claude task's Codex reviewer meets the live Codex job of the other
// task and waits for it too. Nothing here sends a signal.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { CODEX_ONLY, TEST_TIMEOUT_MS, git, startWorld, type World } from "./parallel-world.ts";

let world: World;
before(async () => { world = await startWorld("par"); }, { timeout: 600_000 });
after(async () => { await world?.dispose(); });

describe("phase 5a: several agents at once", () => {
	test("parallel-two-agents: a Claude-type and a Codex-type implementer work at once, each reviewed by the other provider, each accepted once; a second Codex task waits for the machine", { timeout: TEST_TIMEOUT_MS }, async () => {
		const { sql, adapters, pullRequests, until, statusOf, startOf, liveClaims, wakesOf, published, workOf, treeOf, claudeAgent, codexAgent } = world;
		const project = world.seeded.base.projectId;
		for (const unit of ["alpha", "beta", "gamma"]) adapters.hold(unit);
		const alpha = await world.createTask(project, "alpha", { capability: "code" });
		const beta = await world.createTask(project, "beta", { capability: CODEX_ONLY });
		const gamma = await world.createTask(project, "gamma", { capability: CODEX_ONLY });
		const all = [alpha, beta, gamma];
		const unitOfTask = new Map([[alpha, "alpha"], [beta, "beta"], [gamma, "gamma"]]);
		const owner = world.ownerApproves(all);
		let waiter = "";
		try {
			// Both kinds of agent are working at the same time: the Claude task and one of the two Codex tasks (the first to get the machine's one Codex job).
			const holderUnit = await until("a Claude-type and a Codex-type implementer are running together", all, async () => {
				if (startOf("alpha") === undefined) return false;
				return (["beta", "gamma"] as const).find((unit) => startOf(unit) !== undefined) ?? false;
			});
			const holder = [...unitOfTask].find(([, unit]) => unit === holderUnit)![0];
			waiter = all.find((id) => id !== alpha && id !== holder)!;
			const waiterUnit = unitOfTask.get(waiter)!;
			await until("the second Codex task is refused by the machine's one Codex job", all, async () => (await world.refusedBy(waiter, "adapter_exclusive")) && (await statusOf(alpha)) === "RUNNING" && (await statusOf(holder)) === "RUNNING");

			// Each run has a worktree and a branch of its own, and holds only its own work: no write reached the other's worktree.
			const a = startOf("alpha")!;
			const h = startOf(holderUnit)!;
			assert.notEqual(a.worktreePath, h.worktreePath, "distinct worktrees");
			const branches = await sql`SELECT branch FROM workspaces WHERE task_id IN ${sql([alpha, holder])} AND branch LIKE 'task/%'`;
			assert.deepEqual(branches.map((row) => row.branch).sort(), [`task/${alpha}`, `task/${holder}`].sort(), "distinct branches, one for each task");
			assert.deepEqual(workOf(a.worktreePath), ["alpha.js"]);
			assert.deepEqual(workOf(h.worktreePath), [`${holderUnit}.js`]);
			assert.equal(git(a.worktreePath, "--no-optional-locks", "status", "--porcelain"), "?? alpha.js");
			assert.equal(git(h.worktreePath, "--no-optional-locks", "status", "--porcelain"), `?? ${holderUnit}.js`);
			// The machine's one Codex job is the holder's; the waiting Codex task holds nothing and has not started anything, and is not failed.
			assert.equal(adapters.log.maxLiveCodex, 1);
			assert.deepEqual((await liveClaims(holder)).map((claim) => claim.exclusive_key?.startsWith("codex@")), [true]);
			assert.equal((await liveClaims(waiter)).length, 0, "the waiting Codex task holds no place");
			assert.equal((await sql`SELECT 1 FROM task_runs WHERE task_id = ${waiter} AND role = 'implementer'`).length, 0, "no implementer run of the waiting task");
			assert.equal(startOf(waiterUnit), undefined, "the waiting task's agent was not started");

			// The Claude task ends its work while the Codex job of the other task is still alive: its reviewer is a Codex agent and meets the busy
			// machine. The reviewer takes its place like a routed run (RequestReview claims under the routing lock): no place fits, so the task parks in
				// VERIFYING on a capacity_waits row that the release of the Codex job wakes. It is never started into the adapter's refusal, and never ended.
			await adapters.release("alpha");
			await until("the Codex reviewer of the Claude task meets the live Codex job and waits", all, async () => (await sql`SELECT 1 FROM capacity_waits WHERE task_id = ${alpha} AND role = 'review'`).length === 1);
				assert.equal(adapters.log.busy.filter((refused) => refused.unit === "alpha" && refused.role === "review").length, 0, "the reviewer was never started into the adapter's refusal");
				assert.equal(startOf("alpha", "review"), undefined, "the reviewer has not started");
			assert.equal(await statusOf(alpha), "VERIFYING");

			// The Codex job ends: the reviewer gets in, the holder is reviewed by the Claude-type agent, and then the machine is free for the waiting task.
			await adapters.release(holderUnit);
			await until("the waiting Codex task has its turn", all, async () => startOf(waiterUnit) !== undefined);
			await adapters.release(waiterUnit);
			await until("every task is accepted and published", all, world.accepted(all));
		} finally {
			await owner.stop();
		}

		// Reviewer is not the author, and its provider differs (D20): the Claude task by the Codex agent, the Codex tasks by the Claude agent.
		const reviews = await sql`SELECT r.task_id, r.reviewer_id, a.provider FROM task_reviews r JOIN agents a ON a.id = r.reviewer_id WHERE r.task_id IN ${sql(all)}`;
		for (const [id, reviewerAgent, authorAgent] of [[alpha, codexAgent, claudeAgent], [beta, claudeAgent, codexAgent], [gamma, claudeAgent, codexAgent]] as const) {
			const mine = reviews.filter((row) => row.task_id === id);
			assert.ok(mine.length >= 1, `task ${id} was reviewed`);
			assert.ok(mine.every((row) => row.reviewer_id === reviewerAgent && row.reviewer_id !== authorAgent), `task ${id}: reviewed by the other agent`);
			const authors = await sql`SELECT DISTINCT r.agent_id, a.provider FROM task_runs r JOIN agents a ON a.id = r.agent_id WHERE r.task_id = ${id} AND r.role = 'implementer'`;
			assert.deepEqual(authors.map((row) => row.agent_id), [authorAgent]);
			assert.ok(mine.every((row) => row.provider !== authors[0]!.provider), "the reviewer's provider differs from the author's");
		}
		// The review looked at the task's own result in a worktree of its own, which held that result and no other task's.
		for (const [id, unit] of unitOfTask) {
			const implementer = startOf(unit)!;
			const reviewer = startOf(unit, "review")!;
			assert.notEqual(reviewer.worktreePath, implementer.worktreePath, `${unit}: the reviewer has a worktree of its own`);
			assert.deepEqual(reviewer.work, [`${unit}.js`], `${unit}: the reviewer's worktree holds the task's result and nothing of another task`);
			assert.equal(reviewer.provider, id === alpha ? "codex" : "claude");
		}
		// Every run has its own worktree; a run is collected exactly once; one Codex job at a time held through every run.
		const worktrees = adapters.log.starts.map((start) => start.worktreePath);
		assert.equal(new Set(worktrees).size, worktrees.length, "no two runs share a worktree");
		assert.deepEqual([...adapters.log.collects].sort(), adapters.log.starts.map((start) => start.executionId).sort(), "one collect per run, none twice");
		assert.equal(adapters.log.maxLiveCodex, 1);
		// Accepted exactly once and published exactly once; the published branch holds that task's work only.
		for (const [id, unit] of unitOfTask) {
			assert.equal(await statusOf(id), "ACCEPTED");
			assert.equal((await sql`SELECT 1 FROM task_decisions WHERE task_id = ${id} AND kind = 'approve'`).length, 1, "one approval");
			assert.equal(await published(id), 1, "published once");
			const branch = `task/${id}`;
			assert.ok(pullRequests.requests.some((request) => request.branch === branch), "a pull request was asked for");
			const tree = treeOf(branch);
			assert.deepEqual(tree.filter((name) => name.endsWith(".js") && !["calc.js", "calc.test.js"].includes(name)), [`${unit}.js`], `${unit}: the branch holds that task's work and no other's`);
			assert.equal(git(world.origin, "log", "-1", "--format=%an", branch), "Agent Factory");
		}
		assert.equal(pullRequests.count, 3, "one pull request for each of the three tasks");
		// Capacity is returned, and the waiting task was woken by the database through the relay (no hand signal exists in this test).
		for (const id of all) assert.equal((await liveClaims(id)).length, 0, `capacity of ${id} is returned`);
		assert.ok((await wakesOf(waiter)).length >= 1, "the waiting Codex task was woken");
		for (const id of all) assert.ok((await wakesOf(id)).every((state) => state === "done"), `every wake of ${id} was delivered`);
		const failed = await sql`SELECT task_id, event_type FROM task_events WHERE task_id IN ${sql(all)} AND event_type IN ('lifecycle_machine_failure', 'lifecycle_run_lost')`;
		assert.equal(failed.length, 0, "no machine failure and no lost run in any task");
	});
});
