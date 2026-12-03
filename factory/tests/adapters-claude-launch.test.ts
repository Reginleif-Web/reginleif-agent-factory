// What a Claude run loads besides the factory's own file (security.md T52): only the owner's user settings. A project settings file
// in the worktree (`.claude/settings.json`, `settings.local.json`) may have been written by an agent of an earlier run of the task:
// a hook in it would run in the rework, the review and the settling run. The flag was checked with a real `claude -p` (without it a
// project hook runs beside the `--settings` one; with `--setting-sources user` it does not, and the `--settings` file still does).
import assert from "node:assert/strict";
import { test } from "node:test";

import { RUN_ROLES } from "../contracts/run-roles.ts";
import { SETTING_SOURCES } from "../adapters/claude/launch.ts";
import { makeWorld, startInput } from "./adapters-claude-helpers.ts";

test("every role of every run starts with the user settings source only, next to the factory's own settings file", async () => {
	assert.equal(SETTING_SOURCES, "user");
	for (const role of RUN_ROLES) {
		const world = await makeWorld();
		try {
			await world.adapter.start(startInput(world, { role }));
			const spec = world.store("exec-1").spec;
			assert.ok(spec, role);
			const at = spec.args.indexOf("--setting-sources");
			assert.ok(at > 0, `${role}: the flag is there`);
			assert.equal(spec.args[at + 1], "user", `${role}: user only, never project or local`);
			assert.equal(spec.args.filter((arg) => arg === "--setting-sources").length, 1, `${role}: given once`);
			assert.ok(spec.args.includes("--settings"), `${role}: the factory's own settings file (the permission hook) is still given`);
		} finally {
			await world.dispose();
		}
	}
});
