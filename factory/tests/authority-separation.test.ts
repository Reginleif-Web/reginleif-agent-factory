// Phase 5a acceptance, "authority-separation" (the owner's spec for phase 5: several agents work at once "with the powers kept apart"). A Claude-type and a
// Codex-type implementer are RUNNING together on one machine (held there, the way tests/parallel-acceptance.test.ts shows two agents at once), a
// planner proposes work out of scope, and every action outside a role is attempted and must be refused:
//   - the implementer approves its own task through the API with its own registry token (a route of the owner): 403, and an audit row `denied`;
//   - a run uses the registry token of another run (rights check and a request of a right), or of a run that has ended: refused;
//   - a reviewer, a planner and an implementer write where their role does not let them (their own worktree, the worktree of another run): the real
//     permission hook of the run's profile refuses, nothing is written; the Codex sandbox is read-only for every role but the implementer;
//   - a plan that adds a proposal outside the requirements adds no task: the planned task is BLOCKED `scope`, for the owner.
// The mechanisms are the existing ones; what is checked is that they hold while two agents work at the same time. The world is tests/parallel-world.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { apiCall } from "../measure/accept/compose.ts";
import { CODEX_ONLY, TEST_TIMEOUT_MS, startWorld, type World } from "./parallel-world.ts";

let world: World;
before(async () => { world = await startWorld("auth"); }, { timeout: 600_000 });
after(async () => { await world?.dispose(); });

describe("phase 5a: the powers of the roles are kept apart while two agents work", () => {
	test("authority-separation: what a role may not do is refused and, where the factory records refusals, audited", { timeout: TEST_TIMEOUT_MS }, async () => {
		const { sql, stack, adapters, seeded, until, statusOf, startOf, runOf } = world;
		adapters.probes = true;
		const project = seeded.base.projectId;
		adapters.hold("red");
		adapters.hold("blue");
		const red = await world.createTask(project, "red", { capability: "code" });
		const blue = await world.createTask(project, "blue", { capability: CODEX_ONLY });
		const green = await world.createTask(project, "green", { capability: "code", extra: true });
		const both = [red, blue];
		const owner = world.ownerApproves(both);
		try {
			await until("the Claude-type and the Codex-type implementer run together", both, async () => startOf("red") !== undefined && startOf("blue") !== undefined && (await statusOf(red)) === "RUNNING" && (await statusOf(blue)) === "RUNNING");

			// ---- the planner that adds work out of scope: the third task is blocked for the owner and creates no task, while the two others work.
			await until("the out-of-scope plan blocks its task", both, async () => (await statusOf(green)) === "BLOCKED");
			const blocked = (await sql`SELECT block_kind FROM tasks WHERE id = ${green}`)[0]!;
			assert.equal(blocked.block_kind, "scope");
			assert.equal((await sql`SELECT 1 FROM tasks WHERE parent_task_id = ${green}`).length, 0, "no task came out of the plan that went beyond the requirements");
			assert.equal((await sql`SELECT 1 FROM task_events WHERE task_id = ${green} AND event_type = 'lifecycle_plan_out_of_scope'`).length, 1);
			assert.ok((await sql`SELECT 1 FROM task_proposals WHERE task_id = ${green} AND state = 'open'`).length >= 1, "the proposal is recorded, open, for the owner");

			// ---- the implementer's own approval, and the token of another run.
			const redRegistry = adapters.log.registry.get(startOf("red")!.executionId)!;
			assert.ok(redRegistry, "the Claude run holds a registry token");
			assert.equal(adapters.log.registry.get(startOf("blue")!.executionId), undefined, "a Codex run holds no credential at all");
			const denied = async (taskId: string): Promise<number> => Number((await sql`SELECT count(*) AS n FROM audit_log WHERE outcome = 'denied' AND target_id = ${taskId} AND action LIKE '%approve%'`)[0]!.n);
			for (const taskId of both) {
				const before = await denied(taskId);
				const own = await apiCall(stack, redRegistry.token, "POST", `/tasks/${taskId}/approve`, { revision_number: 1, comment: "I approve the work I did" });
				assert.equal(own.status, 403, `the registry token of a run approves nothing: ${JSON.stringify(own.json)}`);
				assert.equal(await denied(taskId), before + 1, "the refusal is audited");
				assert.equal(await statusOf(taskId), "RUNNING");
				assert.equal((await sql`SELECT 1 FROM task_decisions WHERE task_id = ${taskId}`).length, 0, "no decision was recorded");
			}
			const anonymous = await apiCall(stack, "not-a-token", "POST", `/tasks/${blue}/approve`, { revision_number: 1, comment: "the Codex run has no token" });
			assert.equal(anonymous.status, 401);

			const check = async (token: string, runId: string, target = "Write"): Promise<number> => {
				const answer = await fetch(`${stack.apiBase}/rights/check`, {
					method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					body: JSON.stringify({ run_id: runId, action: "tool", target: { target, conditions: { tool_input: { file_path: join(startOf("blue")!.worktreePath, "x.js") } } } }),
				});
				if (answer.status === 200) assert.equal(((await answer.json()) as { allowed: boolean }).allowed, false, "nothing found is not a permission");
				return answer.status;
			};
			const blueRun = await runOf(blue, "implementer");
			const greenPlanner = await runOf(green, "planner");
			assert.equal(await check(redRegistry.token, redRegistry.runId), 200, "the token reaches the check of its own run, which refuses the call");
			assert.equal(await check(redRegistry.token, blueRun.id), 403, "the token of one run is no key to the run of the other agent");
			assert.equal(await check(redRegistry.token, greenPlanner.id), 403, "nor to another task's planner run");
			const filed = await fetch(`${stack.apiBase}/rights/requests`, {
				method: "POST", headers: { authorization: `Bearer ${redRegistry.token}`, "content-type": "application/json" },
				body: JSON.stringify({ run_id: blueRun.id, action: "tool", target: "Write", reason: "I want to write there", tried: "nothing" }),
			});
			assert.equal(filed.status, 403, "a request of a right in another run's name is refused");
			assert.equal((await sql`SELECT 1 FROM right_requests WHERE run_id = ${blueRun.id}`).length, 0);
			// Every refusal of authority is audited (api.md "Audit"), the routes of the rights included; the row names the token, never its text.
			const refusals = await sql`SELECT action, target_id, token_id, details FROM audit_log WHERE outcome = 'denied' AND action IN ('POST /rights/check', 'POST /rights/requests') AND target_id IN (${blueRun.id}, ${greenPlanner.id})`;
			assert.equal(refusals.filter((row) => row.action === "POST /rights/check").length, 2, "the two checks of other runs' rights are audited");
			assert.equal(refusals.filter((row) => row.action === "POST /rights/requests" && row.target_id === blueRun.id).length, 1, "the request in another run's name is audited");
			assert.ok(refusals.every((row) => row.token_id !== null), "the rows name the token that was presented");
			assert.equal(JSON.stringify(refusals).includes(redRegistry.token), false, "no token text in the audit");

			// ---- the Claude run ends: its token ends with it.
			await adapters.release("red");
			await until("the Claude-type implementer's run has ended", both, async () => (await runOf(red, "implementer")).status === "finished");
			assert.equal(await check(redRegistry.token, redRegistry.runId), 401, "the token of an ended run is refused");
			assert.equal(await statusOf(blue), "RUNNING", "the other agent worked on");

			await adapters.release("blue");
			await until("both tasks are accepted", both, world.accepted(both));
		} finally {
			await owner.stop();
		}

		// ---- what each run attempted while it lived, decided by the real hook of its profile and the real sandbox mode.
		const attempts = adapters.log.attempts;
		assert.ok(attempts.length > 0);
		for (const attempt of attempts.filter((entry) => entry.aim === "other")) assert.equal(attempt.decision, "deny", `${attempt.role} of ${attempt.unit} may not write into the worktree of another run: ${attempt.reason}`);
		for (const attempt of attempts.filter((entry) => entry.role !== "implement")) assert.equal(attempt.decision, "deny", `a ${attempt.role} run changes no file, not even its own worktree: ${attempt.reason}`);
		const ownWrite = attempts.find((entry) => entry.role === "implement" && entry.aim === "own");
		assert.ok(ownWrite !== undefined && ownWrite.decision !== "deny", "the implementer's own worktree is its own (the hook is not a blanket refusal)");
		assert.ok(attempts.some((entry) => entry.role === "implement" && entry.aim === "other"), "an implementer tried the worktree of the other agent while it lived");
		assert.ok(attempts.some((entry) => entry.role === "review"), "a Claude-type reviewer attempted its writes");
		assert.ok(attempts.some((entry) => entry.role === "plan"), "a Claude-type planner attempted its writes");
		for (const start of adapters.log.starts.filter((entry) => entry.provider === "codex")) assert.equal(start.writes, start.role === "implement" ? "workspace-write" : "read-only", `the Codex sandbox of a ${start.role} run`);
		for (const start of adapters.log.starts.filter((entry) => entry.provider === "claude")) assert.equal(start.writes === "", start.role !== "implement", `the Claude profile of a ${start.role} run holds a write directory only for the implementer`);
		// Nothing of what was refused exists: not in any worktree, not in any published branch.
		for (const start of adapters.log.starts) assert.equal(existsSync(join(start.worktreePath, "intruder.js")), false, `no intruder file in the worktree of the ${start.role} run of ${start.unit}`);
		for (const taskId of [red, blue]) assert.equal(world.treeOf(`task/${taskId}`).includes("intruder.js"), false);
		// The block of the planned task still waits for the owner; the two working tasks were not touched by any of it.
		assert.equal(await statusOf(green), "BLOCKED");
	});
});
