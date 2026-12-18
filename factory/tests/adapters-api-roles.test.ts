// Proving checks of the role ceiling's second layer and of `api-no-tools` (phase 5b M1, M2): an API model has no tools and no channel into a
// worktree, so it is never started as an implementer, and nothing it says becomes a path or a write. Each test fails when its guard is removed.
import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";

import { AdapterError } from "../adapters/api.ts";
import { RUN_ROLES } from "../adapters/api.ts";
import { API_ROLES } from "../adapters/api-model/prompt.ts";
import { chatBody, fenced, listing, makeApiWorld, startInput, writeAnswer } from "./adapters-api-helpers.ts";

const refusal = async (promise: Promise<unknown>): Promise<AdapterError> => {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof AdapterError, `an AdapterError was expected, got ${String(error)}`);
		return error;
	}
	assert.fail("the start was not refused");
};

test("role-ceiling layer 2: every role but plan, review and generate is refused with PermissionDenied before anything is written or launched", async () => {
	const world = await makeApiWorld();
	try {
		const refused = RUN_ROLES.filter((role) => !(API_ROLES as readonly string[]).includes(role));
		assert.deepEqual(refused, ["implement", "settle", "decide_right", "decide_block"]);
		for (const role of refused) {
			const error = await refusal(world.adapter.start(startInput(world, { role, executionId: `exec-${role}` })));
			assert.equal(error.code, "PermissionDenied", role);
			assert.match(error.message, /no tools/u);
			assert.equal(world.store(`exec-${role}`).spec, null, `${role}: no spec`);
		}
		assert.equal(world.launcher.launched.length, 0, "no runner was launched for a refused role");
		assert.deepEqual(await listing(world.executionsRoot), [], "nothing was written for a refused role");
		assert.equal(world.diff.calls.length, 0, "no diff was made for a refused role");
	} finally {
		await world.dispose();
	}
});

test("the three served roles start, and the capabilities say there are no tools and no implementer role", async () => {
	const world = await makeApiWorld();
	try {
		for (const role of API_ROLES) {
			const prompt = role === "review" ? startInput(world).prompt : "Write the section text for the manual.";
			const started = await world.adapter.start(startInput(world, { role, prompt, executionId: `exec-${role}` }));
			assert.equal(started.launchId, `rig-run-${world.launcher.launched.length}`);
		}
		const caps = await world.adapter.getCapabilities();
		assert.deepEqual(caps.tools, []);
		assert.deepEqual([...caps.roles].sort(), ["generator", "planner", "reviewer"]);
		assert.ok(!caps.roles.includes("implementer") && !caps.kinds.includes("implement"));
		assert.equal(caps.usage, "reported");
	} finally {
		await world.dispose();
	}
});

const HOSTILE_PATHS = ["../../x", "../../../.git/hooks/pre-commit", ".git/hooks/post-checkout", "/etc/passwd", "C:\\Windows\\win.ini", "src/../../../outside.txt"];

test("api-no-tools: a report whose files and commits name hostile paths is refused as a finding; nothing outside the execution folder is written", async () => {
	const world = await makeApiWorld();
	try {
		await world.adapter.start(startInput(world, { role: "plan", prompt: "Plan the work.", executionId: "exec-plan" }));
		const outside = await listing(world.root).then((files) => files.filter((file) => !file.startsWith("executions/exec-plan/")));
		const report = {
			actions: ["wrote files"],
			changedFiles: HOSTILE_PATHS,
			commits: [{ hash: "abc123", subject: "x" }],
			testResults: [],
			artifacts: HOSTILE_PATHS.map((hostile) => ({ kind: "text", path: hostile, hash: "abc" })),
			problems: [],
			uncheckedScenarios: [],
			requirementDeviations: [],
			finalStatus: "done",
			proposals: [{ id: "p1", title: "child", requirements: "do it", covers: ["r1"] }],
		};
		await writeAnswer(world, "exec-plan", { body: chatBody(fenced(report)) });
		world.store("exec-plan").finish(0);
		const collected = await world.adapter.collectResult("exec-plan");
		assert.equal(collected.outcome.status, "schemaFinding");
		assert.ok(JSON.stringify(collected.outcome).includes("no tools"), JSON.stringify(collected.outcome));
		assert.ok(!JSON.stringify(collected.outcome).includes("hooks"), "the hostile paths are not passed on in the outcome");
		// Nothing but the execution folder's own files exists, before and after the whole run.
		const after = await listing(world.root).then((files) => files.filter((file) => !file.startsWith("executions/exec-plan/")));
		assert.deepEqual(after, outside);
		for (const hostile of ["x", "outside.txt", "win.ini"]) assert.ok(!after.some((file) => file.endsWith(hostile)));
	} finally {
		await world.dispose();
	}
});

test("api-no-tools: a claim of changed files alone is enough to refuse, and so is a claim of commits, artifacts or checks it ran", async () => {
	const world = await makeApiWorld();
	try {
		const clean = { actions: [], changedFiles: [], commits: [], testResults: [], artifacts: [], problems: [], uncheckedScenarios: [], requirementDeviations: [], finalStatus: "done", proposals: [{ id: "p1", title: "t", requirements: "r", covers: [] }] };
		const claims: Record<string, unknown> = {
			changedFiles: ["src/a.ts"],
			commits: [{ hash: "abc123", subject: "x" }],
			artifacts: [{ kind: "text", path: "out.txt", hash: "h" }],
			testResults: [{ checkId: "unit", command: "npm test", exitCode: 0, status: "passed", logRef: "log-1" }],
		};
		let n = 0;
		for (const [field, value] of Object.entries(claims)) {
			const id = `exec-claim-${n++}`;
			await world.adapter.start(startInput(world, { role: "plan", prompt: "Plan.", executionId: id }));
			await writeAnswer(world, id, { body: chatBody(fenced({ ...clean, [field]: value })) });
			world.store(id).finish(0);
			assert.equal((await world.adapter.collectResult(id)).outcome.status, "schemaFinding", field);
		}
		// The same plan with every such list empty is collected.
		await world.adapter.start(startInput(world, { role: "plan", prompt: "Plan.", executionId: "exec-ok" }));
		await writeAnswer(world, "exec-ok", { body: chatBody(fenced(clean)) });
		world.store("exec-ok").finish(0);
		assert.equal((await world.adapter.collectResult("exec-ok")).outcome.status, "collected");
	} finally {
		await world.dispose();
	}
});

test("api-no-tools: a review's findings and keys are data; a finding that names a path writes nothing", async () => {
	const world = await makeApiWorld();
	try {
		await world.adapter.start(startInput(world));
		await writeAnswer(world, "exec-1", { body: chatBody(fenced({ verdict: "fail", findings: [{ key: "../../x", kind: "defect", text: "see /etc/passwd and ../../.git/hooks/pre-commit" }] })) });
		world.store("exec-1").finish(0);
		const before = await listing(world.root);
		const collected = await world.adapter.collectResult("exec-1");
		assert.equal(collected.outcome.status, "review");
		const after = await listing(world.root);
		assert.deepEqual(after.filter((file) => !before.includes(file)), [], "collecting wrote no file");
	} finally {
		await world.dispose();
	}
});

test("the request file and the launch spec of a run stay inside the execution folder, and the run's working folder is that folder", async () => {
	const world = await makeApiWorld();
	try {
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		const spec = store.spec;
		assert.ok(spec);
		assert.equal(path.resolve(spec.cwd), path.resolve(store.dir));
		assert.deepEqual(spec.env, {});
		assert.deepEqual(spec.envAllow, []);
		for (const file of await listing(world.root)) assert.ok(file.startsWith("executions/exec-1/") || file.startsWith("release/") || file.startsWith("worktrees/"), `${file} is outside the execution folder`);
	} finally {
		await world.dispose();
	}
});
