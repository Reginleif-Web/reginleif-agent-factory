// What a Claude run loads besides the factory's own file (security.md T52): only the owner's user settings. A project settings file
// in the worktree (`.claude/settings.json`, `settings.local.json`) may have been written by an agent of an earlier run of the task:
// a hook in it would run in the rework, the review and the settling run. The flag was checked with a real `claude -p` (without it a
// project hook runs beside the `--settings` one; with `--setting-sources user` it does not, and the `--settings` file still does).
import assert from "node:assert/strict";
import { test } from "node:test";

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { RUN_ROLES } from "../contracts/run-roles.ts";
import { claudeFiles, SETTING_SOURCES } from "../adapters/claude/launch.ts";
import { decide } from "../adapters/claude/permission.ts";
import { makeWorld, startInput } from "./adapters-claude-helpers.ts";

// The run's registry token (the way its hook asks the server's check, governance.md "Factory runs: one decision point") reaches the hook only:
// a file beside the adapter's folder that the settings name, never the agent's environment, the command line, the run record or a folder the
// agent's file tools may read; cleanup removes it.
test("the run's registry credential goes to the hook only, and cleanup removes it", async () => {
	const world = await makeWorld();
	try {
		const secret = "afk_runprefix_registry-canary-secret";
		await world.adapter.start(startInput(world, { registry: { apiUrl: "http://127.0.0.1:9/api", token: secret, runId: "run-1" } }));
		const store = world.store("exec-1");
		const files = claudeFiles(store.dir);
		assert.deepEqual(JSON.parse(await fs.readFile(files.registry, "utf8")), { apiUrl: "http://127.0.0.1:9/api", token: secret, runId: "run-1" });
		const settings = JSON.parse(await fs.readFile(files.settings, "utf8")) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string; timeout: number }> }> } };
		const hook = settings.hooks.PreToolUse[0]!.hooks[0]!;
		assert.ok(hook.command.endsWith(`"${files.registry.replace(/\\/gu, "/")}"`), hook.command);
		assert.equal(hook.timeout, 60);
		const spec = store.spec!;
		assert.ok(!JSON.stringify(spec).includes(secret), "not in the command line or the agent's environment");
		for (const name of await fs.readdir(files.folder)) assert.ok(!(await fs.readFile(path.join(files.folder, name), "utf8")).includes(secret), `${name} holds no secret`);
		const profile = JSON.parse(await fs.readFile(files.profile, "utf8"));
		assert.equal(decide(profile, { tool_name: "Read", tool_input: { file_path: files.registry }, cwd: world.worktree }).decision, "deny", "the agent cannot read it");
		await world.adapter.cleanup("exec-1");
		await assert.rejects(fs.stat(files.hookFolder), { code: "ENOENT" });
	} finally {
		await world.dispose();
	}
});

// The file cannot be hidden from the agent's shell (same user, same machine); the guard of a command's text is what keeps the agent's own commands off it. It
// must hold for a relative path as for the absolute one: a path that climbs out of the worktree to the folder of the hook never names the executions root.
test("a command naming the hook folder by a relative path is refused, also under a profile that allows cat (the refusal comes before the server's check, so no grant is asked)", async () => {
	const world = await makeWorld();
	try {
		await world.adapter.start(startInput(world, { registry: { apiUrl: "http://127.0.0.1:9/api", token: "afk_runprefix_registry-canary-secret", runId: "run-1" } }));
		const files = claudeFiles(world.store("exec-1").dir);
		const profile = JSON.parse(await fs.readFile(files.profile, "utf8"));
		const open = { ...profile, allowedTools: [...profile.allowedTools, "Bash(cat:*)"] };
		const hookFolder = path.basename(files.hookFolder);
		for (const command of [
			`cat ${path.relative(world.worktree, files.registry).replace(/\\/gu, "/")}`,
			`cat ../../exec-1/${hookFolder}/registry.json`,
			`cd .. && cat ${hookFolder}/registry.json`,
			`cat ../${hookFolder.toUpperCase()}/registry.json`,
		]) {
			assert.equal(decide(open, { tool_name: "Bash", tool_input: { command }, cwd: world.worktree }).decision, "deny", command);
		}
		assert.equal(decide(open, { tool_name: "Bash", tool_input: { command: "cat package.json" }, cwd: world.worktree }).decision, "allow", "an ordinary cat is still allowed by the profile");
	} finally {
		await world.dispose();
	}
});

test("a run started without a registry credential names none: the hook then denies what its profile does not settle", async () => {
	const world = await makeWorld();
	try {
		await world.adapter.start(startInput(world));
		const files = claudeFiles(world.store("exec-1").dir);
		await assert.rejects(fs.stat(files.hookFolder), { code: "ENOENT" });
		const settings = await fs.readFile(files.settings, "utf8");
		assert.ok(!settings.includes("registry.json"), settings);
	} finally {
		await world.dispose();
	}
});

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
