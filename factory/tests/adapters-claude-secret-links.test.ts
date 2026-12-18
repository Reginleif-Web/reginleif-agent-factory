// A link inside the worktree to a secret or to configuration (governance.md "The width of a grant": a secret inside the worktree is never
// covered by a wide grant). The server judges the text of a path and the real path only where it sees the worktree; the worker's hook always
// sees it, so it refuses a path whose real path is a secret (or, for a write, configuration) while its own name is not, with the list of
// lib/secret-names.ts, the list the server's check reads too.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import type { Right, RunRole } from "../adapters/api.ts";
import { decide, linkedSecretReason } from "../adapters/claude/permission.ts";
import { buildProfile, type ClaudeProfile } from "../adapters/claude/profile.ts";
import { isSecretName, isWriteConfigPath, hasSecretName, SECRET_NAMES, WRITE_CONFIG_NAMES } from "../lib/secret-names.ts";
import { exactOnlyBecause } from "../rights/grant-scope.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const tool = (target: string): Right => ({ action: "tool", target, conditions: null });
const profileOf = (worktree: string, taskDir: string, role: RunRole = "implement"): ClaudeProfile =>
	buildProfile({ role, rights: [tool("Edit"), tool("Write"), tool("Bash")], worktreePath: worktree, taskDir, protectedText: [], extraNetworkHosts: [] }).profile;

const withWorktree = async (run: (worktree: string, profile: ClaudeProfile) => Promise<void>): Promise<void> => {
	const owned = await makeScratch("secret-links-");
	try {
		const worktree = path.join(owned.path, "wt");
		const taskDir = path.join(owned.path, "task");
		await fs.mkdir(path.join(worktree, ".aws"), { recursive: true });
		await fs.mkdir(path.join(worktree, ".github", "workflows"), { recursive: true });
		await fs.mkdir(path.join(worktree, "src"), { recursive: true });
		await fs.mkdir(taskDir, { recursive: true });
		await fs.writeFile(path.join(worktree, ".aws", "config"), "x");
		await fs.writeFile(path.join(worktree, ".env"), "x");
		await fs.writeFile(path.join(worktree, "src", "a.ts"), "x");
		await fs.symlink(path.join(worktree, ".aws"), path.join(worktree, "notes"), "junction");
		await fs.symlink(path.join(worktree, ".github"), path.join(worktree, "ci"), "junction");
		await fs.symlink(path.join(worktree, "src"), path.join(worktree, "plain"), "junction");
		await run(worktree, profileOf(worktree, taskDir));
	} finally {
		await disposeScratch(owned);
	}
};

const call = (worktree: string, name: string, input: Record<string, unknown>) => ({ tool_name: name, tool_input: input, cwd: worktree });

test("a link to a secret is refused by every file tool that reads, and a link to configuration by every one that writes", async () => {
	await withWorktree(async (worktree, profile) => {
		for (const name of ["Read", "Glob", "Grep"]) {
			const denied = decide(profile, call(worktree, name, { path: path.join(worktree, "notes"), file_path: path.join(worktree, "notes", "config") }));
			assert.equal(denied.decision, "deny", `${name} through a link to .aws`);
			assert.match(denied.reason, /link to a secret/u);
		}
		assert.equal(decide(profile, call(worktree, "Read", { file_path: "notes/config" })).decision, "deny", "a relative path through the link");
		assert.equal(decide(profile, call(worktree, "Grep", { pattern: "x", path: "notes" })).decision, "deny");
		for (const name of ["Edit", "Write"]) {
			assert.equal(decide(profile, call(worktree, name, { file_path: "ci/workflows/x.yml" })).decision, "deny", `${name} through a link to .github`);
			assert.equal(decide(profile, call(worktree, name, { file_path: path.join(worktree, "notes", "config") })).decision, "deny", `${name} through a link to .aws`);
		}
		// A read of configuration through a link is allowed, as a direct read is: only a write is refused.
		assert.notEqual(decide(profile, call(worktree, "Read", { file_path: "ci/workflows/x.yml" })).decision, "deny");
	});
});

test("a link to an ordinary folder, and a path that names the secret itself, are not this guard's: the first is judged as before, the second by the server's check", async () => {
	await withWorktree(async (worktree, profile) => {
		assert.notEqual(decide(profile, call(worktree, "Read", { file_path: "plain/a.ts" })).decision, "deny");
		assert.notEqual(decide(profile, call(worktree, "Edit", { file_path: "plain/a.ts" })).decision, "deny");
		assert.notEqual(decide(profile, call(worktree, "Read", { file_path: "src/a.ts" })).decision, "deny");
		// the name itself is a secret: not this guard's, the server's check decides (a wide grant never covers it; an exact one may)
		assert.notEqual(decide(profile, call(worktree, "Read", { file_path: ".env" })).decision, "deny");
		assert.notEqual(decide(profile, call(worktree, "Read", { file_path: ".aws/config" })).decision, "deny");
		assert.notEqual(decide(profile, call(worktree, "Write", { file_path: ".github/workflows/x.yml" })).decision, "deny");
	});
});

test("a shell word that is a link to a secret is refused, and a write through a link to configuration too", async () => {
	await withWorktree(async (worktree, profile) => {
		for (const command of ["cat notes/config", "head -n 3 notes/config", "cat src/a.ts notes/config", "grep x --file=notes/config", "cat ./notes/config"]) {
			const denied = decide(profile, call(worktree, "Bash", { command }));
			assert.equal(denied.decision, "deny", command);
			assert.match(denied.reason, /link to a secret/u, command);
		}
		assert.equal(decide(profile, call(worktree, "Bash", { command: "touch ci/workflows/x.yml" })).decision, "deny");
		assert.equal(decide(profile, call(worktree, "Bash", { command: "echo x > ci/workflows/x.yml" })).decision, "deny", "a redirect");
		assert.notEqual(decide(profile, call(worktree, "Bash", { command: "cat plain/a.ts" })).decision, "deny", "a link to an ordinary folder");
		assert.notEqual(decide(profile, call(worktree, "Bash", { command: "cat src/a.ts" })).decision, "deny");
		assert.notEqual(decide(profile, call(worktree, "Bash", { command: "cat ci/workflows/x.yml" })).decision, "deny", "reading configuration through a link is not refused");
		assert.notEqual(decide(profile, call(worktree, "Bash", { command: "rg todo src/a.ts" })).decision, "deny", "a pattern that is not a path");
	});
});

test("a link to a single file is followed too (where the machine can make one)", async () => {
	await withWorktree(async (worktree, profile) => {
		try {
			await fs.symlink(path.join(worktree, ".env"), path.join(worktree, "plain-notes.txt"), "file");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EPERM") return;
			throw error;
		}
		assert.equal(decide(profile, call(worktree, "Read", { file_path: "plain-notes.txt" })).decision, "deny");
		assert.equal(decide(profile, call(worktree, "Bash", { command: "cat plain-notes.txt" })).decision, "deny");
		assert.equal(decide(profile, call(worktree, "Write", { file_path: "plain-notes.txt" })).decision, "deny");
	});
});

test("a link is judged below the directory that holds it: a worktree under a folder with a secret-like name is not all secret", async () => {
	const owned = await makeScratch("secret-links-");
	try {
		const worktree = path.join(owned.path, ".config", "wt");
		await fs.mkdir(path.join(worktree, "src"), { recursive: true });
		await fs.symlink(path.join(worktree, "src"), path.join(worktree, "plain"), "junction");
		assert.equal(linkedSecretReason([worktree], path.join(worktree, "plain", "a.ts"), true), null);
	} finally {
		await disposeScratch(owned);
	}
});

test("the hook and the server's check read one list", async () => {
	for (const name of [".env", ".env.local", ".git", ".ssh", "credentials.json", "secrets.yml", "id_ed25519", "server.pem", "terraform.tfstate"]) {
		assert.ok(isSecretName(name), name);
		assert.ok(SECRET_NAMES.some((pattern) => pattern.test(name)), name);
		assert.ok(await exactOnlyBecause({ action: "tool", target: "Read", conditions: { tool_input: { file_path: name } } }, {}), `the server's check refuses ${name} as a wide path`);
	}
	assert.ok(hasSecretName(["a", ".aws", "b"]));
	assert.equal(hasSecretName(["src", "a.ts"]), false);
	assert.ok(isWriteConfigPath(["x", ".github", "workflows"]));
	assert.ok(isWriteConfigPath([".claude", "settings.json"]), "lib/protected-paths.ts is part of it");
	assert.equal(isWriteConfigPath(["src", "a.ts"]), false);
	assert.ok(WRITE_CONFIG_NAMES.has(".github"));
});
