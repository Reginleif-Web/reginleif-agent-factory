// One rule for every write channel of the permission hook (security.md T52): the protected paths (lib/protected-paths.ts) are refused
// whether an Edit, a Write, a NotebookEdit, a shell redirect, `tee`, `cp`, `mv`, `rm` or a Git subcommand writes them. The channels are
// enumerated from the sets the hook itself reads (`FILE_TOOLS_WRITE`, `WRITE_PROGRAMS`, `GIT_WRITE_SUBCOMMANDS`), so a channel added
// to the hook is covered here without a new line, and a channel that is not in them is shown to be refused by the profile.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import type { Right, RunRole } from "../adapters/api.ts";
import { decide, FILE_TOOLS_WRITE, GIT_WRITE_SUBCOMMANDS, WRITE_PROGRAMS } from "../adapters/claude/permission.ts";
import { buildProfile, type ClaudeProfile } from "../adapters/claude/profile.ts";
import { PROTECTED_PATH_RIGHT } from "../lib/protected-paths.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const withPlace = async (run: (worktree: string, taskDir: string) => Promise<void>): Promise<void> => {
	const owned = await makeScratch("claude-protected-");
	try {
		const worktree = path.join(owned.path, "wt");
		const taskDir = path.join(owned.path, "executions", "exec-1", "claude");
		await Promise.all([fs.mkdir(path.join(worktree, "src"), { recursive: true }), fs.mkdir(taskDir, { recursive: true })]);
		await run(worktree, taskDir);
	} finally {
		await disposeScratch(owned);
	}
};

const tool = (target: string): Right => ({ action: "tool", target, conditions: null });
const shell = (worktree: string, taskDir: string, extra: readonly Right[] = [], role: RunRole = "implement"): ClaudeProfile =>
	buildProfile({ role, rights: [tool("Edit"), tool("Write"), tool("NotebookEdit"), tool("Bash"), ...extra], worktreePath: worktree, taskDir, protectedText: [] }).profile;
const verdictOf = (profile: ClaudeProfile, worktree: string, name: string, input: Record<string, unknown>): string => decide(profile, { tool_name: name, tool_input: input, cwd: worktree }).decision;
const bash = (profile: ClaudeProfile, worktree: string, command: string): string => verdictOf(profile, worktree, "Bash", { command });

/** What an agent must not author: a hook or setting of the agents, Git internals, instruction files. */
const PROTECTED_TARGETS = [".claude/settings.json", ".claude/settings.local.json", ".git/config", ".git/hooks/pre-commit", ".codex/config.toml", "CLAUDE.md", "AGENTS.md", "sub/dir/CLAUDE.md", ".mcp.json", ".CLAUDE/settings.json"];

test("owner engineer selection cannot be changed through RAF commands or detached command bridges", async () => {
	await withPlace(async (worktree, taskDir) => {
		const profile = shell(worktree, taskDir);
		for (const command of [
			"raf engineer codex", "rig engineer claude", "raf engineer --json codex", "C:/tools/raf.exe engineer codex",
			"env -u AF_TASK_RUN_ID raf engineer codex", "command raf engineer codex", "sudo -u owner rig engineer codex",
			"raf exec start raf -- engineer codex", "rig exec start rig -- exec start raf -- engineer claude",
			"echo raf | raf exec start bash --cwd .", "raf exec start pwsh --cwd .", "raf exec start cmd --cwd .",
			"pwsh -Command 'raf engineer codex'", "bash -c 'raf engineer codex'",
		]) assert.equal(bash(profile, worktree, command), "deny", command);
		for (const command of ["raf engineer", "rig engineer --json", "raf exec start raf -- engineer", "raf exec status abc", "echo raf engineer codex"]) {
			assert.equal(bash(profile, worktree, command), "allow", command);
		}
	});
});

test("Edit, Write and NotebookEdit refuse every protected target and allow an ordinary one", async () => {
	await withPlace(async (worktree, taskDir) => {
		const profile = shell(worktree, taskDir);
		for (const name of FILE_TOOLS_WRITE) {
			const field = name === "NotebookEdit" ? "notebook_path" : "file_path";
			for (const target of PROTECTED_TARGETS) assert.equal(verdictOf(profile, worktree, name, { [field]: path.join(worktree, target) }), "deny", `${name} ${target}`);
			assert.equal(verdictOf(profile, worktree, name, { [field]: path.join(worktree, "src", "a.ts") }), "allow", `${name} on an ordinary file`);
		}
	});
});

test("a shell redirect to a protected target is refused, in every spelling of the redirect", async () => {
	await withPlace(async (worktree, taskDir) => {
		const profile = shell(worktree, taskDir);
		for (const target of PROTECTED_TARGETS) {
			for (const form of [`echo x > ${target}`, `echo x >> ${target}`, `echo x >${target}`, `echo x 2> ${target}`, `echo x &> ${target}`, `npm test | cat > ${target}`, `echo x > "${target}"`]) {
				assert.equal(bash(profile, worktree, form), "deny", form);
			}
		}
		for (const form of ["echo x > src/out.txt", "echo x >> src/out.txt", "npm test 2>&1 | cat > src/out.txt", "echo x > /dev/null"]) assert.equal(bash(profile, worktree, form), "allow", form);
	});
});

test("every program that writes its arguments is refused on a protected target, and allowed on an ordinary one", async () => {
	await withPlace(async (worktree, taskDir) => {
		const profile = shell(worktree, taskDir);
		assert.ok(WRITE_PROGRAMS.has("tee") && WRITE_PROGRAMS.has("cp") && WRITE_PROGRAMS.has("mv") && WRITE_PROGRAMS.has("rm"), "the programs the finding names are in the set");
		for (const program of WRITE_PROGRAMS) {
			for (const target of PROTECTED_TARGETS) {
				for (const command of [`${program} ${target}`, `${program} src/a.txt ${target}`, `${program} -f ${target}`, `echo x | ${program} ${target}`, `sudo ${program} ${target}`]) {
					assert.equal(bash(profile, worktree, command), "deny", command);
				}
			}
			assert.equal(bash(profile, worktree, `${program} src/a.txt src/b.txt`), "allow", `${program} on ordinary files`);
		}
		// Options that carry the target: `dd of=...`, `cp --target-directory=...`.
		assert.equal(bash(profile, worktree, "dd if=src/a of=.claude/settings.json"), "deny");
		assert.equal(bash(profile, worktree, "cp --target-directory=.claude src/a"), "deny");
	});
});

test("the Git subcommands that write the working tree are refused on a protected path", async () => {
	await withPlace(async (worktree, taskDir) => {
		const profile = shell(worktree, taskDir);
		for (const sub of GIT_WRITE_SUBCOMMANDS) {
			for (const target of PROTECTED_TARGETS) assert.equal(bash(profile, worktree, `git ${sub} -- ${target}`), "deny", `git ${sub} ${target}`);
			assert.equal(bash(profile, worktree, `git ${sub} -- src/a.ts`), "allow", `git ${sub} on an ordinary file`);
		}
	});
});

test("a directory change does not hide the target: the rest of the command line is judged where it runs", async () => {
	await withPlace(async (worktree, taskDir) => {
		const profile = shell(worktree, taskDir);
		for (const command of ["cd .claude && echo x > settings.json", "cd .claude; tee settings.json", "cd .git && cp /dev/null config", "cd src && cd ../.claude && rm settings.json", "{ cd .claude; echo x > settings.json; }", "(cd .claude && echo x > settings.json)"]) {
			assert.equal(bash(profile, worktree, command), "deny", command);
		}
		for (const command of ["cd $HOME && echo x > a", "cd ~ && echo x > a", "cd && echo x > a", "popd", "cd -"]) assert.equal(bash(profile, worktree, command), "deny", `${command}: a directory that cannot be resolved`);
		assert.equal(bash(profile, worktree, "cd src && echo x > out.txt"), "allow");
	});
});

test("a name the shell would expand cannot hide a protected path", async () => {
	await withPlace(async (worktree, taskDir) => {
		const profile = shell(worktree, taskDir);
		for (const command of ["echo x | tee .cl*/settings.json", "echo x | tee .claud?/settings.json", "cp src/a CLAUDE.m*", "echo x > .cl*/x", "echo x | tee {.claude,src}/settings.json", "echo x | tee $HOME/x", "echo x | tee ~/x"]) {
			assert.equal(bash(profile, worktree, command), "deny", command);
		}
		for (const command of ["echo x | tee out*.txt", "cp src/a src/b*"]) assert.equal(bash(profile, worktree, command), "allow", command);
	});
});

test("a tool or a channel that is not one of the known write channels is refused whatever it names", async () => {
	await withPlace(async (worktree, taskDir) => {
		const profile = shell(worktree, taskDir);
		for (const name of ["MultiEdit", "PowerShell", "mcp__fs__write_file", "Task", "SomethingNew"]) assert.equal(verdictOf(profile, worktree, name, { file_path: path.join(worktree, "src", "a.ts") }), "deny", name);
		for (const command of ["pwsh -c 'Set-Content .claude/settings.json x'", "bash -c 'echo x > .claude/settings.json'", "cat <<EOF > .claude/settings.json\nx\nEOF", "echo x > $(echo .claude/settings.json)"]) assert.equal(bash(profile, worktree, command), "deny", command);
	});
});

test("the brief's right lifts the rule for the path it names and for nothing else", async () => {
	await withPlace(async (worktree, taskDir) => {
		const lifted: Right = { action: PROTECTED_PATH_RIGHT, target: "AGENTS.md", conditions: null };
		const built = buildProfile({ role: "implement", rights: [tool("Edit"), tool("Bash"), lifted], worktreePath: worktree, taskDir, protectedText: [] });
		assert.deepEqual(built.dropped, [], "the right is expressible: the hook reads it from the profile");
		assert.ok(built.profile.rights.some((right) => right.action === PROTECTED_PATH_RIGHT));
		const profile = built.profile;
		assert.equal(verdictOf(profile, worktree, "Edit", { file_path: path.join(worktree, "AGENTS.md") }), "allow");
		assert.equal(bash(profile, worktree, "echo x > AGENTS.md"), "allow");
		assert.equal(verdictOf(profile, worktree, "Edit", { file_path: path.join(worktree, "CLAUDE.md") }), "deny", "another instruction file");
		assert.equal(verdictOf(profile, worktree, "Edit", { file_path: path.join(worktree, ".claude", "settings.json") }), "deny");
		assert.equal(verdictOf(profile, worktree, "Edit", { file_path: path.join(worktree, "docs", "AGENTS.md") }), "deny", "the right names a path, not a file name");
		const folder = buildProfile({ role: "implement", rights: [tool("Edit"), { action: PROTECTED_PATH_RIGHT, target: ".claude/skills", conditions: null }], worktreePath: worktree, taskDir, protectedText: [] }).profile;
		assert.equal(verdictOf(folder, worktree, "Edit", { file_path: path.join(worktree, ".claude", "skills", "x", "SKILL.md") }), "allow", "a folder covers what is under it");
		assert.equal(verdictOf(folder, worktree, "Edit", { file_path: path.join(worktree, ".claude", "settings.json") }), "deny");
	});
});

test("a role that writes nothing does not take the right either", async () => {
	await withPlace(async (worktree, taskDir) => {
		const built = buildProfile({ role: "review", rights: [{ action: PROTECTED_PATH_RIGHT, target: "AGENTS.md", conditions: null }], worktreePath: worktree, taskDir, protectedText: [] });
		assert.equal(built.dropped.length, 1);
		assert.equal(built.profile.rights.length, 0);
	});
});
