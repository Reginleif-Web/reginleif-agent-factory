// Two things CollectResults and PublishArtifacts owe the rest of the system, at the level of the worker's activities:
//  - the usage of a run reaches the contract's result from the adapter, always labelled `estimated` (measurement package 11);
//  - the branch that is published gets its pull request through the GitHub command line (temporal.md "Duplicated events" (4),
//    agent-adapters.md "Worktrees", testing.md F13), looked up first so a repeat opens no second one.
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import type { AgentAdapter, CollectedRun, UsageReport } from "../adapters/api.ts";
import { ActivityError, CollectOutcome, MachineStateError, CONTRACT_VERSION, RunUsage } from "../contracts/machine-activities.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import { estimatedUsage } from "../worker/activities/execution.ts";
import { memoryCredentials } from "../worker/credentials.ts";
import { createGitHubPullRequests, type GhRun, type GhRunner } from "../worker/pull-requests.ts";
import { createResultStore } from "../worker/state.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { briefOf, makeWorld, REPO_URL } from "./worker-helpers.ts";

const V = CONTRACT_VERSION;

/** An adapter over the real runner folder whose usage is the given one, as a provider adapter would report it. */
const withUsage = (base: AgentAdapter, usage: UsageReport): AgentAdapter => ({
	...base,
	collectResult: async (executionId): Promise<CollectedRun> => ({ ...(await base.collectResult(executionId)), usage }),
});

describe("usage of a run reaches the contract's result, always labelled estimated", () => {
	const claude: UsageReport = { provider: "anthropic", model: "claude-test", source: "reported", startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:01:00.000Z", wallSeconds: 60, tokensIn: 1500, tokensOut: 200, costEstimate: 0.42, priceTableVersion: "prices-1" };
	const codex: UsageReport = { provider: "openai", model: "gpt-test", source: "estimated", startedAt: null, endedAt: null, wallSeconds: 12, tokensIn: 900, tokensOut: 100 };

	for (const [provider, usage] of [["claude", claude], ["codex", codex]] as const) {
		test(`${provider}: tokens, cost, price table and time pass through; the label is estimated even when the adapter says reported`, { timeout: 120_000 }, async (t) => {
			const world = await makeWorld(t);
			const id = `exec-usage-${provider}`;
			const machine = world.machine({ adapters: { [provider]: withUsage(world.runnerAdapter(), usage) } });
			const acts = createMachineActivities(machine.deps);
			world.api.briefs.set(id, briefOf(id, { provider }));
			world.script(id, [{ out: "x\n" }]);
			const prepared = (await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
			await acts.StartAgentExecution({ contractVersion: V, executionId: id, worktreePath: prepared.worktreePath, role: "implement", agentId: "agent-1" });
			await acts.MonitorExecution({ contractVersion: V, executionId: id, logOffset: 0 });
			const outcome = (await acts.CollectResults({ contractVersion: V, executionId: id })) as { status: string; usage?: unknown };
			assert.equal(outcome.status, "collected");
			const { source: _label, ...figures } = usage;
			assert.deepEqual(outcome.usage, { source: "estimated", ...figures });
			assert.equal(CollectOutcome.safeParse(outcome).success, true, "the result is a valid contract outcome");
		});
	}

	test("a figure the adapter left out stays out of the result: unmeasured, never zero", () => {
		const bare = estimatedUsage({ provider: "anthropic", model: null, source: "reported", startedAt: null, endedAt: null, wallSeconds: null });
		assert.deepEqual(bare, { source: "estimated", provider: "anthropic", model: null, startedAt: null, endedAt: null, wallSeconds: null });
		assert.equal(RunUsage.safeParse(bare).success, true);
		assert.equal(RunUsage.safeParse({ ...bare, source: "reported" }).success, false, "the contract has no other label than estimated");
	});

	test("a run that ended without a report carries its usage too (the cost of a died run is still spent)", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-usage-died";
		const died = (base: AgentAdapter): AgentAdapter => ({ ...base, collectResult: async () => ({ outcome: { status: "died", reason: "the agent ended with 1" }, usage: claude }) });
		const machine = world.machine({ adapters: { claude: died(world.runnerAdapter()) } });
		const acts = createMachineActivities(machine.deps);
		world.api.briefs.set(id, briefOf(id));
		world.script(id, [{ out: "x\n" }]);
		const prepared = (await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
		await acts.StartAgentExecution({ contractVersion: V, executionId: id, worktreePath: prepared.worktreePath, role: "implement", agentId: "agent-1" });
		await acts.MonitorExecution({ contractVersion: V, executionId: id, logOffset: 0 });
		const outcome = (await acts.CollectResults({ contractVersion: V, executionId: id })) as { status: string; usage?: { tokensIn?: number; source?: string } };
		assert.equal(outcome.status, "died");
		assert.deepEqual([outcome.usage?.source, outcome.usage?.tokensIn], ["estimated", 1500]);
	});
});

describe("PublishArtifacts opens the pull request, once", () => {
	const published = async (t: Parameters<typeof makeWorld>[0]) => {
		const world = await makeWorld(t);
		const id = "exec-pr";
		const machine = world.machine();
		const acts = createMachineActivities(machine.deps);
		world.api.briefs.set(id, briefOf(id));
		world.script(id, [{ out: "x\n" }]);
		await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" });
		return { world, id, acts };
	};

	test("the pull request is made against the target of the call, with a text the worker wrote; its address and `created` are the answer", async (t) => {
		const { world, id, acts } = await published(t);
		const answer = await acts.PublishArtifacts({ contractVersion: V, branch: `task/${id}`, target: "develop" });
		assert.deepEqual(answer, { url: "https://example.invalid/owner/repo/pull/1", created: true });
		const [request] = world.pullRequests.requests;
		assert.equal(request?.base, "develop");
		assert.equal(request?.branch, `task/${id}`);
		assert.equal(request?.repoUrl, REPO_URL);
		assert.match(request?.body ?? "", /Task: task-1/u);
		assert.ok(!(request?.body ?? "").includes("do the work"), "the task text is not copied into the request");
	});

	test("a delivery repeated after the effect (the answer was lost) finds the request and opens no second one (F13)", async (t) => {
		const { world, id, acts } = await published(t);
		const input = { contractVersion: V, branch: `task/${id}`, target: "main" };
		const first = await acts.PublishArtifacts(input);
		const restarted = createMachineActivities(world.machine({ results: createResultStore(join(world.root.path, "lost-answers")) }).deps);
		const second = await restarted.PublishArtifacts(input);
		assert.equal(world.pullRequests.count, 1, "one pull request in the fake remote");
		assert.deepEqual([first, second], [{ url: "https://example.invalid/owner/repo/pull/1", created: true }, { url: "https://example.invalid/owner/repo/pull/1", created: false }]);
	});

	test("a remote with no pull requests answers with the branch address", async (t) => {
		const { world, id } = await published(t);
		const none = { ensure: async () => null };
		const acts = createMachineActivities(world.machine({ pullRequests: none }).deps);
		assert.deepEqual(await acts.PublishArtifacts({ contractVersion: V, branch: `task/${id}`, target: "main" }), { url: `https://example.invalid/owner/repo/tree/task/${id}`, created: true });
	});

	test("a pull request that cannot be opened is a failure of the activity, not a published branch", async (t) => {
		const { world, id } = await published(t);
		const broken = { ensure: async () => Promise.reject(new Error("gh is down")) };
		const acts = createMachineActivities(world.machine({ pullRequests: broken }).deps);
		await assert.rejects(acts.PublishArtifacts({ contractVersion: V, branch: `task/${id}`, target: "main" }), (error: unknown) => !(error instanceof ActivityError) && /gh is down/u.test(String(error)));
	});
});

describe("the GitHub command line: looked up first, only with the worker's own environment", () => {
	const GITHUB = "https://github.com/owner/repo.git";
	const repositories = [{ url: GITHUB, path: "/repo", remotes: { origin: GITHUB }, defaultTarget: "origin" }];
	const credentials = memoryCredentials({ "git:github.com": JSON.stringify({ username: "u", secret: "canary-gh-token" }) });

	/** A GitHub that holds the requests, answers `pr list` and `pr create` as `gh` does, and records every call. */
	const fakeGh = (state: { prs: Map<string, string>; calls: GhRun[]; failCreate?: boolean; list?: string }): GhRunner => async (run) => {
		state.calls.push(run);
		const arg = (name: string): string => run.args[run.args.indexOf(name) + 1] ?? "";
		const key = `${arg("--head")}@${arg("--base")}`;
		if (run.args[1] === "list") return { code: 0, stdout: state.list ?? JSON.stringify([...(state.prs.has(key) ? [{ url: state.prs.get(key) }] : [])]), stderr: "" };
		if (state.failCreate === true) {
			state.prs.set(key, "https://github.com/owner/repo/pull/7");
			return { code: 1, stdout: "", stderr: "a pull request for branch already exists" };
		}
		const url = `https://github.com/owner/repo/pull/${state.prs.size + 1}`;
		state.prs.set(key, url);
		return { code: 0, stdout: `\nCreating pull request\n${url}\n`, stderr: "" };
	};
	let scratch: OwnedDir;
	beforeEach(async () => {
		scratch = await makeScratch("af-gh-");
	});
	afterEach(async () => {
		await disposeScratch(scratch);
	});
	const make = (state: Parameters<typeof fakeGh>[0], ghPath: string | null = "/bin/gh") => createGitHubPullRequests({ ghPath, repositories, credentials, configDir: join(scratch.path, "gh-test"), run: fakeGh(state) });
	const request = { repoUrl: GITHUB, branch: "task/one", base: "main", title: "t", body: "b" };
	const fresh = () => ({ prs: new Map<string, string>(), calls: [] as GhRun[] });

	test("the first call opens the request, the second finds it", async () => {
		const state = fresh();
		const prs = make(state);
		assert.deepEqual(await prs.ensure(request), { url: "https://github.com/owner/repo/pull/1", created: true });
		assert.deepEqual(await prs.ensure(request), { url: "https://github.com/owner/repo/pull/1", created: false });
		assert.equal(state.calls.filter((call) => call.args[1] === "create").length, 1);
		const create = state.calls.find((call) => call.args[1] === "create");
		assert.deepEqual(create?.args.slice(0, 2), ["pr", "create"]);
		for (const [flag, value] of [["--repo", "owner/repo"], ["--head", "task/one"], ["--base", "main"]] as const) assert.equal(create?.args[create.args.indexOf(flag) + 1], value);
	});

	test("the token is in the environment of the one call, never in an argument; the program runs outside any repository, with the worker's own config folder", async () => {
		const state = fresh();
		await make(state).ensure(request);
		for (const call of state.calls) {
			assert.equal(call.env.GH_TOKEN, "canary-gh-token");
			assert.ok(!call.args.join(" ").includes("canary-gh-token"));
			assert.equal(call.env.GH_PROMPT_DISABLED, "1");
			assert.match(String(call.env.GH_CONFIG_DIR), /gh-test$/u);
			assert.equal(call.cwd, call.env.GH_CONFIG_DIR, "not the worktree, not the repository");
			assert.equal(Object.keys(call.env).some((name) => ["GITHUB_TOKEN", "WORKER_TOKEN"].includes(name)), false);
		}
	});

	test("a creator that lost a race finds the request of the winner", async () => {
		const state = { ...fresh(), failCreate: true };
		assert.deepEqual(await make(state).ensure(request), { url: "https://github.com/owner/repo/pull/7", created: false });
	});

	test("a remote that is not GitHub has no request to open; a machine without gh, a bad branch and a foreign address are refused", async () => {
		const state = fresh();
		const elsewhere = createGitHubPullRequests({ ghPath: null, repositories: [{ url: "u", path: "/r", remotes: { origin: "https://gitlab.com/o/r.git" }, defaultTarget: "origin" }], credentials, configDir: "/x", run: fakeGh(state) });
		assert.equal(await elsewhere.ensure({ ...request, repoUrl: "u" }), null);
		await assert.rejects(make(state, null).ensure(request), (error: unknown) => error instanceof MachineStateError && /ghPath/u.test(error.message));
		await assert.rejects(make(state).ensure({ ...request, repoUrl: "https://github.com/other/unregistered.git" }), (error: unknown) => error instanceof MachineStateError && /no registered repository/u.test(error.message));
		await assert.rejects(make(state).ensure({ ...request, branch: "--head=x" }), /invalid branch/u);
		await assert.rejects(make(state).ensure({ ...request, base: "-x" }), /invalid branch/u);
		await assert.rejects(make({ ...fresh(), list: JSON.stringify([{ url: "https://evil.example/owner/repo/pull/1" }]) }).ensure(request), /not a pull request of this repository/u);
		assert.equal(state.calls.length, 0, "nothing was run for those");
	});
});
