// CollectResults refuses agent-authored configuration (security.md T52): a protected path changed by an implementer run, that the task's
// brief does not allow, ends the run as a schema finding that names the paths; nothing is dropped silently, and the allow list comes from the
// rights of the brief, never from the agent. The Git side (what counts as changed) is tests/worker-git-protected.test.ts on real Git.
import assert from "node:assert/strict";
import { test } from "node:test";

import { CollectOutcome, CONTRACT_VERSION } from "../contracts/machine-activities.ts";
import { PROTECTED_PATH_RIGHT } from "../lib/protected-paths.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import { briefOf, makeWorld, REPO_URL } from "./worker-helpers.ts";

const V = CONTRACT_VERSION;

const collectWith = async (t: Parameters<typeof makeWorld>[0], id: string, setup: { refused?: readonly string[]; rights?: { action: string; target: string; conditions: null }[]; role?: "implement" | "review" }) => {
	const world = await makeWorld(t);
	const acts = createMachineActivities(world.machine().deps);
	world.api.briefs.set(id, briefOf(id, { role: setup.role ?? "implement", rights: setup.rights ?? [] }));
	world.script(id, [{ out: "x\n" }]);
	const prepared = (await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
	await acts.StartAgentExecution({ contractVersion: V, executionId: id, worktreePath: prepared.worktreePath, role: setup.role ?? "implement", agentId: "agent-1" });
	await acts.MonitorExecution({ contractVersion: V, executionId: id, logOffset: 0 });
	world.git.refused = setup.refused ?? [];
	const outcome = (await acts.CollectResults({ contractVersion: V, executionId: id })) as { status: string; findings?: string[] };
	return { world, outcome };
};

test("a protected path the run changed is a finding that names it, and the run is not collected", { timeout: 120_000 }, async (t) => {
	const { outcome } = await collectWith(t, "exec-protected-1", { refused: [".claude/settings.json", "CLAUDE.md"] });
	assert.equal(outcome.status, "schemaFinding");
	assert.equal(CollectOutcome.safeParse(outcome).success, true, "a valid contract outcome");
	const text = (outcome.findings ?? []).join(" ");
	assert.match(text, /\.claude\/settings\.json/u);
	assert.match(text, /CLAUDE\.md/u);
	assert.match(text, /nothing was committed/u);
});

test("with nothing protected changed the run is collected as before", { timeout: 120_000 }, async (t) => {
	const { outcome } = await collectWith(t, "exec-protected-2", {});
	assert.equal(outcome.status, "collected");
});

test("the allow list is the brief's change_protected_path rights, and only those", { timeout: 120_000 }, async (t) => {
	const { world } = await collectWith(t, "exec-protected-3", {
		rights: [
			{ action: "tool", target: "Edit", conditions: null },
			{ action: PROTECTED_PATH_RIGHT, target: "AGENTS.md", conditions: null },
			{ action: "network", target: "github.com", conditions: null },
		],
	});
	assert.deepEqual(world.git.allowSeen, [["AGENTS.md"]]);
});

test("a role that commits nothing is not checked by the leftovers commit", { timeout: 120_000 }, async (t) => {
	const { world } = await collectWith(t, "exec-protected-4", { role: "review", refused: ["CLAUDE.md"] });
	assert.deepEqual(world.git.allowSeen, [], "no commit of leftovers, so no protected-path decision of it");
});
