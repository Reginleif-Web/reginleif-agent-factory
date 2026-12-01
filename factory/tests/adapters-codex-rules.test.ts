// The two owner rules and the profile of the Codex adapter at their own level: the visibility of a repository as it is read
// from the remotes of a worktree and from GitHub (fail closed), the snapshot rule of the sandbox profile, the model gate,
// and the secrets that never reach the supervisor.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { test } from "node:test";

import type { CommandRunner } from "../adapters/api.ts";
import { parseModel } from "../adapters/codex/launch.ts";
import { buildCodexProfile } from "../adapters/codex/profile.ts";
import { createGitHubVisibility, githubRepository, remoteAddresses, REMOTES_ARGS } from "../adapters/codex/repository.ts";
import { makeWorld, startInput, WRITE_RIGHT } from "./adapters-codex-helpers.ts";

type Answer = { code: number; stdout?: string; stderr?: string };

/** Answers by `<program> <arguments>`; every call is recorded with its working folder. */
const scripted = (answers: Record<string, Answer>): CommandRunner & { calls: string[] } => {
	const calls: string[] = [];
	return {
		calls,
		run: async (file, args, options) => {
			const key = `${file.replace(/^.*[\\/]/u, "")} ${args.join(" ")}`;
			calls.push(`${key} @${options?.cwd ?? ""}`);
			const answer = answers[key] ?? { code: -1, stderr: "not found" };
			return { code: answer.code, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
		},
	};
};

/** The key `scripted` makes of the call that reads the remotes: the inert settings are part of it. */
const REMOTE_KEY = `git ${REMOTES_ARGS.join(" ")}`;
const REMOTES = (url: string): string => `origin\t${url} (fetch)\norigin\t${url} (push)\n`;

test("githubRepository reads owner and name from every form of a GitHub address, and from nothing else", () => {
	assert.deepEqual(githubRepository("https://github.com/owner/repo.git"), { owner: "owner", repo: "repo" });
	assert.deepEqual(githubRepository("https://github.com/owner/repo"), { owner: "owner", repo: "repo" });
	assert.deepEqual(githubRepository("https://user:secret@github.com/owner/repo.git"), { owner: "owner", repo: "repo" });
	assert.deepEqual(githubRepository("git@github.com:owner/repo.git"), { owner: "owner", repo: "repo" });
	assert.deepEqual(githubRepository("ssh://git@github.com/owner/repo.git"), { owner: "owner", repo: "repo" });
	assert.equal(githubRepository("https://gitlab.com/owner/repo.git"), null);
	assert.equal(githubRepository("https://github.com.evil.example/owner/repo.git"), null);
	assert.equal(githubRepository("https://github.com/owner"), null);
	assert.equal(githubRepository("/srv/git/repo.git"), null);
	assert.deepEqual(remoteAddresses(REMOTES("https://github.com/o/r.git") + "up\thttps://github.com/o/s.git (fetch)\n"), ["https://github.com/o/r.git", "https://github.com/o/s.git"]);
});

test("visibility: private only when every remote is a GitHub repository that GitHub says is private", async () => {
	const url = "https://github.com/owner/repo.git";
	const base = { [REMOTE_KEY]: { code: 0, stdout: REMOTES(url) } };
	const check = async (answers: Record<string, Answer>, ghPath: string | null = "/bin/gh") => createGitHubVisibility({ commands: scripted(answers), gitPath: "/bin/git", ghPath }).check("/work");
	const api = "gh api repos/owner/repo --jq .private";
	assert.equal((await check({ ...base, [api]: { code: 0, stdout: "true\n" } })).visibility, "private");
	assert.equal((await check({ ...base, [api]: { code: 0, stdout: "false\n" } })).visibility, "public");
	for (const answer of [{ code: 1, stderr: "not logged in" }, { code: 0, stdout: "" }, { code: 0, stdout: "maybe" }, { code: -1 }]) {
		assert.equal((await check({ ...base, [api]: answer })).visibility, "unknown", JSON.stringify(answer));
	}
	assert.equal((await check({ ...base, [api]: { code: 0, stdout: "true" } }, null)).visibility, "unknown", "no gh in the settings");
	assert.equal((await check({ [REMOTE_KEY]: { code: 128, stderr: "not a repository" } })).visibility, "unknown");
	assert.equal((await check({ [REMOTE_KEY]: { code: 0, stdout: REMOTES("https://gitlab.com/o/r.git") } })).visibility, "unknown", "a host that is not GitHub cannot be read");
	assert.equal((await check({ [REMOTE_KEY]: { code: 0, stdout: "" } })).visibility, "private", "no remote: nothing of it is published");
});

test("visibility: one public remote among private ones makes the repository public; a remote that cannot be read never makes it private", async () => {
	const remotes = "origin\thttps://github.com/o/a.git (fetch)\nfork\thttps://github.com/o/b.git (fetch)\n";
	const answers = (a: Answer, b: Answer): Record<string, Answer> => ({ [REMOTE_KEY]: { code: 0, stdout: remotes }, "gh api repos/o/a --jq .private": a, "gh api repos/o/b --jq .private": b });
	const check = (a: Answer, b: Answer) => createGitHubVisibility({ commands: scripted(answers(a, b)), gitPath: "git", ghPath: "/bin/gh" }).check("/work");
	assert.equal((await check({ code: 0, stdout: "true" }, { code: 0, stdout: "true" })).visibility, "private");
	assert.equal((await check({ code: 0, stdout: "true" }, { code: 0, stdout: "false" })).visibility, "public");
	assert.equal((await check({ code: 1 }, { code: 0, stdout: "false" })).visibility, "public", "a public one wins over an unreadable one");
	assert.equal((await check({ code: 1 }, { code: 0, stdout: "true" })).visibility, "unknown");
});

test("visibility: the answer names the repository, never the address of the remote (it may carry a token)", async () => {
	const url = "https://user:ghp_secrettoken0123456789abcdef@github.com/owner/repo.git";
	const commands = scripted({ [REMOTE_KEY]: { code: 0, stdout: REMOTES(url) }, "gh api repos/owner/repo --jq .private": { code: 0, stdout: "true" } });
	const answer = await createGitHubVisibility({ commands, gitPath: "git", ghPath: "gh" }).check("/work");
	assert.equal(answer.detail, "owner/repo");
	assert.ok(!JSON.stringify(commands.calls.slice(1)).includes("ghp_"), "the address is not passed on");
	assert.match(commands.calls[0] ?? "", /@\/work$/u, "the remotes of the worktree of the run are read");
});

test("profile: the sandbox is read-only unless a right of the role's ceiling says workspace-write", () => {
	const write = buildCodexProfile({ role: "implement", rights: [WRITE_RIGHT] });
	assert.equal(write.profile.sandbox, "workspace-write");
	assert.deepEqual(write.dropped, []);
	assert.equal(buildCodexProfile({ role: "implement", rights: [] }).profile.sandbox, "read-only");
	for (const role of ["plan", "review", "settle"] as const) {
		const built = buildCodexProfile({ role, rights: [WRITE_RIGHT] });
		assert.equal(built.profile.sandbox, "read-only", role);
		assert.equal(built.dropped.length, 1);
		assert.match(built.dropped[0]?.reason ?? "", /ceiling/u);
	}
	assert.equal(buildCodexProfile({ role: "review", rights: [{ action: "sandbox", target: "read-only", conditions: null }] }).profile.rights.length, 1);
});

test("profile: the snapshot rule: a single-use right and a right narrower than the sandbox never enter it, and danger-full-access is never a mode", () => {
	const rights = [
		{ action: "sandbox", target: "workspace-write", conditions: { once: true } },
		{ action: "sandbox", target: "workspace-write", conditions: { reuse: "once" } },
		{ action: "sandbox", target: "workspace-write", conditions: { path: "src/**" } },
		{ action: "sandbox", target: "danger-full-access", conditions: null },
		{ action: "tool", target: "Bash", conditions: null },
		{ action: "network", target: "example.org", conditions: null },
	];
	const built = buildCodexProfile({ role: "implement", rights });
	assert.equal(built.profile.sandbox, "read-only");
	assert.deepEqual(built.profile.rights, []);
	assert.equal(built.dropped.length, rights.length);
	assert.match(built.dropped[0]?.reason ?? "", /single-use/u);
	assert.match(built.dropped[2]?.reason ?? "", /narrower/u);
	assert.match(built.dropped[3]?.reason ?? "", /not a sandbox mode/u);
	const mixed = buildCodexProfile({ role: "implement", rights: [rights[0]!, { ...WRITE_RIGHT }] });
	assert.equal(mixed.profile.sandbox, "workspace-write");
	assert.equal(mixed.profile.rights.length, 1);
});

test("model gate: lines and efforts a factory run may use", () => {
	assert.deepEqual(parseModel("terra", "medium"), { line: "terra", effort: "medium" });
	assert.deepEqual(parseModel("sol:high", "medium"), { line: "sol", effort: "high" });
	assert.deepEqual(parseModel("luna:max", "medium"), { line: "luna", effort: "max" });
	for (const bad of ["astra", "astra:high", "terra:xhigh", "sol:max", "sol:ultra", "terra:", "gpt-6.1-terra", "Terra", ""]) assert.ok("refused" in parseModel(bad, "medium"), bad);
});

test("the supervisor is told nothing that is a secret: the call carries paths, a line, an effort and a tag, and no login", async () => {
	const world = await makeWorld();
	try {
		await world.adapter.start(startInput(world, { prompt: "Use the key sk-live-0123456789 to log in." }));
		const input = world.jobs.startInputs[0];
		assert.ok(input);
		assert.deepEqual(Object.keys(input).sort(), ["cwd", "effort", "line", "promptFile", "readOnly", "runSeconds", "tag"]);
		assert.ok(!JSON.stringify(input).includes("sk-live"), "the task text is in a file, not on the command line");
		assert.match(await fs.readFile(input.promptFile, "utf8"), /sk-live/u, "and it is the agent's own data there");
	} finally {
		await world.dispose();
	}
});
