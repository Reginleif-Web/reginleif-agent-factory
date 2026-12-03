// The two owner rules and the profile of the Codex adapter at their own level: the visibility of a repository as it is read
// from the remotes of a worktree and from GitHub (fail closed), the snapshot rule of the sandbox profile, the model gate,
// and the secrets that never reach the supervisor.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { test } from "node:test";

import type { CommandRunner } from "../adapters/api.ts";
import { parseModel } from "../adapters/codex/launch.ts";
import { buildCodexProfile } from "../adapters/codex/profile.ts";
import { createGitHubVisibility, githubRepository, recordAddresses, type RepositoryRecord } from "../adapters/codex/repository.ts";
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

/** The worker's record of a repository (`repositories[]` of the machine settings): the task's URL and the remotes the worker pushes to. */
const RECORD_URL = "https://github.com/owner/repo.git";
const recordOf = (url: string, remotes: Record<string, string> = { origin: url }): RepositoryRecord[] => [{ url, remotes }];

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
	assert.deepEqual(recordAddresses({ url: "https://github.com/o/r.git", remotes: { origin: "https://github.com/o/r.git", up: "https://github.com/o/s.git" } }), ["https://github.com/o/r.git", "https://github.com/o/s.git"], "each address once");
});

test("visibility: private only when every address of the record is a GitHub repository that GitHub says is private", async () => {
	const check = async (answers: Record<string, Answer>, ghPath: string | null = "/bin/gh", records: RepositoryRecord[] = recordOf(RECORD_URL), asked: string | null = RECORD_URL) =>
		createGitHubVisibility({ commands: scripted(answers), repositories: records, ghPath }).check("/work", asked ?? undefined);
	const api = "gh api repos/owner/repo --jq .private";
	assert.equal((await check({ [api]: { code: 0, stdout: "true\n" } })).visibility, "private");
	assert.equal((await check({ [api]: { code: 0, stdout: "false\n" } })).visibility, "public");
	for (const answer of [{ code: 1, stderr: "not logged in" }, { code: 0, stdout: "" }, { code: 0, stdout: "maybe" }, { code: -1 }]) {
		assert.equal((await check({ [api]: answer })).visibility, "unknown", JSON.stringify(answer));
	}
	assert.equal((await check({ [api]: { code: 0, stdout: "true" } }, null)).visibility, "unknown", "no gh in the settings");
	assert.equal((await check({}, "/bin/gh", recordOf("https://gitlab.com/o/r.git"), "https://gitlab.com/o/r.git")).visibility, "unknown", "a host that is not GitHub cannot be read");
	assert.equal((await check({ [api]: { code: 0, stdout: "true" } }, "/bin/gh", recordOf(RECORD_URL), null)).visibility, "unknown", "a run that names no repository record");
	assert.equal((await check({ [api]: { code: 0, stdout: "true" } }, "/bin/gh", recordOf(RECORD_URL), "https://github.com/other/repo.git")).visibility, "unknown", "no record of the repository the task names");
});

test("visibility: one public address among private ones makes the repository public; an address that cannot be read never makes it private", async () => {
	const records = recordOf("https://github.com/o/a.git", { origin: "https://github.com/o/a.git", fork: "https://github.com/o/b.git" });
	const check = (a: Answer, b: Answer) => createGitHubVisibility({ commands: scripted({ "gh api repos/o/a --jq .private": a, "gh api repos/o/b --jq .private": b }), repositories: records, ghPath: "/bin/gh" }).check("/work", "https://github.com/o/a.git");
	assert.equal((await check({ code: 0, stdout: "true" }, { code: 0, stdout: "true" })).visibility, "private");
	assert.equal((await check({ code: 0, stdout: "true" }, { code: 0, stdout: "false" })).visibility, "public");
	assert.equal((await check({ code: 1 }, { code: 0, stdout: "false" })).visibility, "public", "a public one wins over an unreadable one");
	assert.equal((await check({ code: 1 }, { code: 0, stdout: "true" })).visibility, "unknown");
});

test("visibility: the answer names the repository, never the address (it may carry a token)", async () => {
	const url = "https://user:ghp_secrettoken0123456789abcdef@github.com/owner/repo.git";
	const commands = scripted({ "gh api repos/owner/repo --jq .private": { code: 0, stdout: "true" } });
	const answer = await createGitHubVisibility({ commands, repositories: recordOf(url), ghPath: "gh" }).check("/work", url);
	assert.equal(answer.detail, "owner/repo");
	assert.ok(!JSON.stringify(commands.calls).includes("ghp_"), "the address is not passed on");
});

test("visibility: the facts come from the record, never from the worktree's Git (T52): a remote removed there changes nothing", async () => {
	// The runner answers nothing for Git: every Git call would fail, and a read of `git remote -v` that fails is `unknown` (or, with no remote listed, was "private").
	const commands = scripted({ "gh api repos/owner/repo --jq .private": { code: 0, stdout: "false" } });
	const answer = await createGitHubVisibility({ commands, repositories: recordOf(RECORD_URL), ghPath: "gh" }).check("/work-where-the-agent-removed-its-remotes", RECORD_URL);
	assert.equal(answer.visibility, "public", "a public repository stays public although the worktree lists no remote");
	assert.deepEqual(commands.calls.map((call) => call.split(" ")[0]), ["gh"], "no Git is run in the worktree");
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
