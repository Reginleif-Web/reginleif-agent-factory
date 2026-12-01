// One test per environment check of the Claude adapter (agent-adapters.md, "Environment checks"): executable path,
// `rig exec`, signed-in account against the allowlist, model gate, and the common checks (Git version, free disk,
// repository path, clock offset). Each check has its pass, its fail and, where the answer can be unknown, its unknown.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import type { CheckStatus } from "../adapters/api.ts";
import { parseVersion, versionAtLeast } from "../adapters/common-checks.ts";
import { makeWorld, type World } from "./adapters-claude-helpers.ts";

const GIB = 1024 ** 3;

const run = async (overrides: Parameters<typeof makeWorld>[0], body: (world: World, status: (name: string, request?: { model?: string; repositoryPath?: string }) => Promise<{ status: CheckStatus; detail: string | undefined }>) => Promise<void>): Promise<void> => {
	const world = await makeWorld(overrides);
	try {
		await body(world, async (name, request = {}) => {
			const check = (await world.adapter.validateEnvironment({ model: "model-a", ...request })).find((item) => item.name === name);
			assert.ok(check, `no check named ${name}`);
			return { status: check.status, detail: check.detail };
		});
	} finally {
		await world.dispose();
	}
};

test("claude.executable: the program must be at the configured path and answer --version", async () => {
	await run({}, async (world, status) => {
		assert.equal((await status("claude.executable")).status, "pass");
		world.commands.answers.set("claude --version", { code: 1 });
		assert.equal((await status("claude.executable")).status, "fail");
		healthyVersion(world);
		await fs.rm(world.settings.claudePath);
		assert.equal((await status("claude.executable")).status, "fail", "a path with no file is a failure");
		await fs.mkdir(world.settings.claudePath);
		assert.equal((await status("claude.executable")).status, "fail", "a folder is not a program");
	});
});

test("claude.executable: a question that throws is unknown, not a crash", async () => {
	await run({}, async (world, status) => {
		world.commands.run = async () => {
			throw new Error("spawn exploded");
		};
		const result = await status("claude.executable");
		assert.equal(result.status, "unknown");
		assert.match(result.detail ?? "", /spawn exploded/u);
	});
});

const healthyVersion = (world: World): void => {
	world.commands.answers.set("claude --version", { code: 0, stdout: "9.9.9\n" });
};

test("claude.rig-exec: `rig exec list` must answer with a runs list", async () => {
	await run({}, async (world, status) => {
		assert.equal((await status("claude.rig-exec")).status, "pass");
		world.commands.answers.set("rig exec list", { code: 1, stdout: "" });
		assert.equal((await status("claude.rig-exec")).status, "fail");
		world.commands.answers.set("rig exec list", { code: 0, stdout: "not json" });
		assert.equal((await status("claude.rig-exec")).status, "fail");
		world.commands.answers.set("rig exec list", { code: 0, stdout: JSON.stringify({ error: { code: "exec-unavailable" } }) });
		assert.equal((await status("claude.rig-exec")).status, "fail");
		world.commands.answers.set("rig exec list", { code: 0, stdout: JSON.stringify({ runs: [] }) });
		await fs.rm(world.settings.rigPath);
		assert.equal((await status("claude.rig-exec")).status, "fail", "rig missing");
	});
});

test("claude.account: the signed-in account must be on the allowlist; nobody signed in or an empty allowlist fails; unreadable is unknown", async () => {
	await run({}, async (world, status) => {
		assert.equal((await status("claude.account")).status, "pass", "the match ignores case");
		world.commands.answers.set("claude auth status", { code: 0, stdout: JSON.stringify({ loggedIn: true, account: { email: "owner@example.invalid" } }) });
		assert.equal((await status("claude.account")).status, "pass", "a nested account is read too");
		world.commands.answers.set("claude auth status", { code: 0, stdout: JSON.stringify({ loggedIn: true, email: "stranger@example.invalid" }) });
		const wrong = await status("claude.account");
		assert.equal(wrong.status, "fail");
		assert.ok(!(wrong.detail ?? "").includes("stranger"), "the detail never prints the account");
		world.commands.answers.set("claude auth status", { code: 0, stdout: JSON.stringify({ loggedIn: false }) });
		assert.equal((await status("claude.account")).status, "fail");
		world.commands.answers.set("claude auth status", { code: 0, stdout: "{ unreadable" });
		assert.equal((await status("claude.account")).status, "unknown");
		world.commands.answers.set("claude auth status", { code: 1, stdout: "" });
		assert.equal((await status("claude.account")).status, "unknown");
	});
	await run({ allowedAccounts: [] }, async (_world, status) => {
		assert.equal((await status("claude.account")).status, "fail", "an empty allowlist allows nobody");
	});
});

test("claude.model: the requested model must be one the profile allows; no model asked is unknown", async () => {
	await run({}, async (_world, status) => {
		assert.equal((await status("claude.model", { model: "model-b" })).status, "pass");
		assert.equal((await status("claude.model", { model: "model-z" })).status, "fail");
	});
	const world = await makeWorld();
	try {
		const none = (await world.adapter.validateEnvironment()).find((check) => check.name === "claude.model");
		assert.equal(none?.status, "unknown");
	} finally {
		await world.dispose();
	}
});

test("common.git: the version must parse and reach the minimum", async () => {
	await run({}, async (world, status) => {
		assert.equal((await status("common.git")).status, "pass");
		world.commands.answers.set("git --version", { code: 0, stdout: "git version 2.29.9\n" });
		assert.equal((await status("common.git")).status, "fail");
		world.commands.answers.set("git --version", { code: 0, stdout: "git version 2.30.0\n" });
		assert.equal((await status("common.git")).status, "pass", "the minimum itself is accepted");
		world.commands.answers.set("git --version", { code: 0, stdout: "no version here" });
		assert.equal((await status("common.git")).status, "fail");
		world.commands.answers.delete("git --version");
		assert.equal((await status("common.git")).status, "fail", "git missing");
	});
	assert.deepEqual(parseVersion("git version 2.47.1.windows.1"), [2, 47, 1]);
	assert.equal(versionAtLeast([2, 30, 0], [2, 30, 0]), true);
	assert.equal(versionAtLeast([2, 9, 9], [2, 30, 0]), false);
	assert.equal(versionAtLeast([3, 0, 0], [2, 99, 99]), true);
});

test("common.disk: free space must reach disk.minFreeGb; an unreadable volume is unknown", async () => {
	await run({}, async (world, status) => {
		world.freeBytes = 5 * GIB;
		assert.equal((await status("common.disk")).status, "pass", "exactly the minimum passes");
		world.freeBytes = 5 * GIB - 1;
		assert.equal((await status("common.disk")).status, "fail");
		world.freeBytes = 0;
		assert.equal((await status("common.disk")).status, "fail");
		world.diskFails = true;
		assert.equal((await status("common.disk")).status, "unknown");
	});
});

test("common.disk: an executions root that does not exist yet is measured on its nearest existing folder", async () => {
	await run({}, async (world, status) => {
		await fs.rm(world.settings.executionsRoot, { recursive: true });
		assert.equal((await status("common.disk")).status, "pass");
	});
});

test("common.clock: the offset against the server must stay under clock.maxSkew; no server time is unknown", async () => {
	await run({}, async (world, status) => {
		world.serverTime = async () => new Date(world.clock.now().getTime() + 30_000);
		assert.equal((await status("common.clock")).status, "pass", "exactly the limit passes");
		world.serverTime = async () => new Date(world.clock.now().getTime() - 31_000);
		assert.equal((await status("common.clock")).status, "fail", "a clock behind fails as well");
		world.serverTime = async () => {
			throw new Error("server unreachable");
		};
		assert.equal((await status("common.clock")).status, "unknown");
	});
});

test("common.repository: the project repository path must exist and hold a Git folder; none given is unknown", async () => {
	await run({}, async (world, status) => {
		assert.equal((await status("common.repository")).status, "unknown");
		const repo = path.join(world.root, "repo");
		assert.equal((await status("common.repository", { repositoryPath: repo })).status, "fail");
		await fs.mkdir(repo);
		assert.equal((await status("common.repository", { repositoryPath: repo })).status, "fail", "no .git inside");
		await fs.mkdir(path.join(repo, ".git"));
		assert.equal((await status("common.repository", { repositoryPath: repo })).status, "pass");
	});
});

test("a failed check marks that adapter unavailable and nothing else: start refuses, a second world is unaffected", async () => {
	const a = await makeWorld();
	const b = await makeWorld();
	try {
		a.freeBytes = 0;
		await assert.rejects(a.adapter.start({ executionId: "exec-1", role: "implement", agentId: "x", worktreePath: a.worktree, prompt: "p", model: "model-a", rights: [], maxSeconds: 60 }), /common\.disk/u);
		const ok = await b.adapter.start({ executionId: "exec-1", role: "implement", agentId: "x", worktreePath: b.worktree, prompt: "p", model: "model-a", rights: [], maxSeconds: 60 });
		assert.equal(ok.launchId, "rig-run-1");
	} finally {
		await a.dispose();
		await b.dispose();
	}
});
