// One test per operation of the AgentAdapter interface for the Claude adapter, driven through test programs and an
// in-memory execution folder (no real `claude`, `rig` or runner). Operations that read the output of a finished run
// (`collectResult`) are in adapters-claude-collect.test.ts.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { AGENT_ADAPTER_OPERATIONS, AdapterError, usageMetrics } from "../adapters/api.ts";
import { CANCEL_GRACE_MS, completeUtf8Length } from "../adapters/claude/adapter.ts";
import { assistantEvent, healthy, initEvent, makeWorld, startInput, type World } from "./adapters-claude-helpers.ts";

const withWorld = async (run: (world: World) => Promise<void>, overrides: Parameters<typeof makeWorld>[0] = {}): Promise<void> => {
	const world = await makeWorld(overrides);
	try {
		await run(world);
	} finally {
		await world.dispose();
	}
};

const rejectsWith = async (promise: Promise<unknown>, code: string): Promise<void> => {
	await assert.rejects(promise, (error: unknown) => error instanceof AdapterError && error.code === code);
};

test("the adapter has the nine operations of the interface, and each is a function", async () => {
	await withWorld(async (world) => {
		assert.equal(AGENT_ADAPTER_OPERATIONS.length, 9);
		for (const name of AGENT_ADAPTER_OPERATIONS) assert.equal(typeof world.adapter[name], "function", name);
	});
});

test("getCapabilities: verified only when the environment checks passed; a declared but unchecked capability is unverified", async () => {
	await withWorld(async (world) => {
		const good = await world.adapter.getCapabilities();
		assert.ok(good.verified.includes("reviewer") && good.verified.includes("cancel"));
		assert.deepEqual(good.unverified, []);
		assert.equal(good.usage, "estimated");
		assert.deepEqual([...good.roles].sort(), ["implementer", "planner", "reviewer"]);

		world.commands.answers.set("claude auth status", { code: 0, stdout: JSON.stringify({ loggedIn: true, email: "stranger@example.invalid" }) });
		const wrongAccount = await world.adapter.getCapabilities();
		assert.deepEqual(wrongAccount.verified, []);
		assert.ok(wrongAccount.unverified.includes("reviewer"));
		assert.deepEqual([...wrongAccount.roles].sort(), ["implementer", "planner", "reviewer"], "declared stays declared");

		healthy(world);
		world.commands.answers.delete("claude auth status");
		const unknownAccount = await world.adapter.getCapabilities();
		assert.deepEqual(unknownAccount.verified, [], "an account that cannot be read is unverified, not verified");
	});
});

test("validateEnvironment: a named check per item, in a fixed order, and it changes nothing", async () => {
	await withWorld(async (world) => {
		const before = await fs.readdir(world.settings.executionsRoot);
		const checks = await world.adapter.validateEnvironment({ model: "model-a" });
		assert.deepEqual(
			checks.map((check) => check.name),
			["claude.executable", "claude.rig-exec", "claude.account", "claude.model", "common.git", "common.disk", "common.clock", "common.repository"],
		);
		assert.deepEqual(checks.map((check) => check.status), ["pass", "pass", "pass", "pass", "pass", "pass", "pass", "unknown"]);
		assert.deepEqual(await fs.readdir(world.settings.executionsRoot), before, "no folder or file was created");
		assert.equal(world.stores.size, 0);
		assert.deepEqual(new Set(world.commands.calls), new Set(["claude --version", "claude auth status", "rig exec list", "git --version"]), "only read-only questions were asked");
		assert.equal(world.launcher.launched.length, 0);
	});
});

test("start: sidecar files and the intent are written first, then the runner is launched, and the launch id is kept", async () => {
	await withWorld(async (world) => {
		const result = await world.adapter.start(startInput(world));
		assert.equal(result.launchId, "rig-run-1");
		const store = world.store("exec-1");
		assert.equal(store.launchId, "rig-run-1");
		const launch = world.launcher.launched[0];
		assert.ok(launch?.specAtLaunch, "the spec exists before the launch");
		assert.deepEqual(launch.writesAtLaunch, ["spec"], "the intent is written, the launch id is not yet");
		// the intent is the typed boundary value
		const spec = store.spec;
		assert.ok(spec);
		assert.equal(spec.command, world.settings.claudePath);
		assert.equal(spec.cwd, world.worktree);
		assert.equal(spec.maxSeconds, 3600);
		assert.ok(spec.args.includes("stream-json") && spec.args.includes("--verbose") && spec.args[0] === "-p");
		assert.match(spec.args[spec.args.indexOf("--session-id") + 1] ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
		assert.ok(!spec.args.join("\n").includes("doubles a number"), "the task text is in a file, not on the command line");
		const files = path.join(store.dir, "claude");
		assert.match(await fs.readFile(path.join(files, "task.md"), "utf8"), /doubles a number/u);
		const record = JSON.parse(await fs.readFile(path.join(files, "run.json"), "utf8")) as { role: string; agentId: string };
		assert.equal(record.role, "implement");
		assert.equal(record.agentId, "agent-1");
		assert.deepEqual(result.profileRights.map((right) => right.target), ["Edit", "Write", "Bash"]);
		assert.deepEqual(result.droppedRights, []);
	});
});

test("start: a second call with the same executionId never starts a second agent, even when it races the first", async () => {
	await withWorld(async (world) => {
		let release!: () => void;
		world.launcher.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const first = world.adapter.start(startInput(world));
		const second = world.adapter.start(startInput(world));
		await new Promise((resolve) => setImmediate(resolve));
		release();
		const [a, b] = await Promise.all([first, second]);
		assert.equal(a.launchId, b.launchId);
		assert.equal(world.launcher.launched.length, 1);
		const third = await world.adapter.start(startInput(world));
		assert.equal(third.launchId, a.launchId);
		assert.deepEqual(third.profileRights, a.profileRights, "the profile rights come from the stored record");
		assert.equal(world.launcher.launched.length, 1);
	});
});

test("start: a crash after the launch but before the launch id was kept finds the run through the launcher's records, not a second start", async () => {
	await withWorld(async (world) => {
		const store = world.store("exec-1");
		await world.adapter.start(startInput(world));
		store.launchId = null;
		world.launcher.probeResult = { launchId: "rig-run-1", alive: true };
		const again = await world.adapter.start(startInput(world));
		assert.equal(again.launchId, "rig-run-1");
		assert.equal(world.launcher.launched.length, 1);
		assert.equal(store.launchId, "rig-run-1");
	});
});

test("start: a run that exists in the folder with no launch id and no record is unclear, never a second start", async () => {
	await withWorld(async (world) => {
		const store = world.store("exec-1");
		store.startRunner();
		world.launcher.probeResult = null;
		await rejectsWith(world.adapter.start(startInput(world)), "Unclear");
		assert.equal(world.launcher.launched.length, 0);
	});
});

test("start: a launch that failed leaves the intent, and the retry launches once", async () => {
	await withWorld(async (world) => {
		const original = world.launcher.launch.bind(world.launcher);
		let calls = 0;
		world.launcher.launch = async (executionId) => {
			calls += 1;
			if (calls === 1) throw new Error("rig exec start failed");
			return original(executionId);
		};
		await assert.rejects(world.adapter.start(startInput(world)), /rig exec start failed/u);
		assert.ok(world.store("exec-1").spec, "the intent stays");
		const retry = await world.adapter.start(startInput(world));
		assert.equal(retry.launchId, "rig-run-1");
	});
});

test("start refuses bad input and an environment that failed, and launches nothing", async () => {
	await withWorld(async (world) => {
		for (const patch of [{ executionId: "../escape" }, { executionId: "" }, { model: "--dangerous" }, { model: "a b" }, { worktreePath: "relative/path" }, { prompt: "" }, { extraNetworkHosts: ["not a host"] }, { role: "deploy" as never }]) {
			await rejectsWith(world.adapter.start(startInput(world, patch)), "BadInput");
		}
		assert.equal(world.launcher.launched.length, 0);

		await rejectsWith(world.adapter.start(startInput(world, { model: "model-z" })), "EnvironmentFailed");
		world.commands.answers.set("claude auth status", { code: 0, stdout: JSON.stringify({ loggedIn: false }) });
		await assert.rejects(world.adapter.start(startInput(world)), (error: unknown) => error instanceof AdapterError && error.code === "EnvironmentFailed" && error.activityKind === "ValidationError" && /claude\.account/u.test(error.message));
		assert.equal(world.launcher.launched.length, 0);
		assert.equal(world.stores.get("exec-1")?.spec ?? null, null);
	});
});

test("start refuses a worktree inside a protected folder", async () => {
	await withWorld(async (world) => {
		const inside = path.join(world.settings.executionsRoot, "exec-9", "work");
		await rejectsWith(world.adapter.start(startInput(world, { worktreePath: inside })), "PermissionDenied");
		assert.equal(world.launcher.launched.length, 0);
	});
});

test("start builds the profile from the role: a reviewer holds no write tool, and what is dropped is reported", async () => {
	await withWorld(async (world) => {
		const result = await world.adapter.start(startInput(world, { role: "review", rights: [{ action: "tool", target: "Edit", conditions: null }, { action: "tool", target: "Grep", conditions: null }, { action: "git", target: "push", conditions: null }] }));
		assert.deepEqual(result.profileRights.map((right) => right.target), ["Grep"]);
		assert.deepEqual(result.droppedRights.map((entry) => entry.reason).sort(), ["Edit is above the ceiling of the role", "not expressible as a Claude tool rule"]);
		const profile = JSON.parse(await fs.readFile(path.join(world.store("exec-1").dir, "claude", "profile.json"), "utf8")) as { allowedTools: string[]; writeDirs: string[] };
		assert.ok(!profile.allowedTools.includes("Edit"));
		assert.deepEqual(profile.writeDirs, []);
		const spec = world.store("exec-1").spec;
		assert.ok(spec && spec.args.slice(spec.args.indexOf("--allowedTools") + 1).every((rule) => !rule.startsWith("Edit")));
	});
});

test("attach returns the five outcomes of the recovery table", async () => {
	await withWorld(async (world) => {
		const store = world.store("exec-1");
		assert.equal(await world.adapter.attach("exec-1"), "start", "no marker and no record: never started");
		world.launcher.probeResult = { launchId: "rig-run-7", alive: true };
		assert.equal(await world.adapter.attach("exec-1"), "attach", "the runner is still starting");
		world.launcher.probeFails = true;
		assert.equal(await world.adapter.attach("exec-1"), "unclear", "the records cannot be read");
		world.launcher.probeFails = false;
		store.startRunner();
		assert.equal(await world.adapter.attach("exec-1"), "attach");
		store.gone = true;
		assert.equal(await world.adapter.attach("exec-1"), "died");
		store.unclear = "folder not readable";
		assert.equal(await world.adapter.attach("exec-1"), "unclear");
		store.unclear = null;
		store.finish(0);
		assert.equal(await world.adapter.attach("exec-1"), "collect");
	});
});

test("getStatus: state, usage so far and the time of the last output, read only", async () => {
	await withWorld(async (world) => {
		await rejectsWith(world.adapter.getStatus("exec-1"), "BadInput");
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		assert.equal((await world.adapter.getStatus("exec-1")).state, "starting");
		store.startRunner();
		store.write(initEvent + assistantEvent("m1", 1000, 100) + assistantEvent("m1", 1000, 150) + assistantEvent("m2", 500, 50) + '{"type":"assistant","mess');
		store.outputTime = new Date("2026-01-10T11:55:00.000Z");
		const writesBefore = store.writes.length;
		const status = await world.adapter.getStatus("exec-1");
		assert.equal(status.state, "running");
		assert.equal(status.outputBytes, store.stdout.length);
		assert.equal(status.lastOutputAt, "2026-01-10T11:55:00.000Z");
		assert.equal(status.usage.source, "estimated");
		assert.equal(status.usage.tokensIn, 1500, "a repeated message counts once, with its last figure");
		assert.equal(status.usage.tokensOut, 200);
		assert.ok(Math.abs((status.usage.costEstimate ?? 0) - (1500 * 3 + 200 * 15) / 1e6) < 1e-12);
		assert.equal(status.usage.priceTableVersion, "prices-1");
		assert.equal(status.usage.wallSeconds, 600);
		assert.deepEqual(usageMetrics(status.usage), { tokens_in: 1500, tokens_out: 200, cost_estimate: status.usage.costEstimate });
		assert.equal(store.writes.length, writesBefore);
		store.finish(0);
		assert.equal((await world.adapter.getStatus("exec-1")).state, "exited");
		store.exit = null;
		store.gone = true;
		assert.equal((await world.adapter.getStatus("exec-1")).state, "lost");
		store.unclear = "unreadable";
		await rejectsWith(world.adapter.getStatus("exec-1"), "Unclear");
	});
});

test("getStatus leaves a number out when it is unknown: no price table means no cost, no tokens means no token keys", async () => {
	await withWorld(
		async (world) => {
			await world.adapter.start(startInput(world));
			const store = world.store("exec-1");
			store.startRunner();
			const empty = await world.adapter.getStatus("exec-1");
			assert.deepEqual(usageMetrics(empty.usage), {});
			store.write(assistantEvent("m1", 10, 5));
			const tokens = (await world.adapter.getStatus("exec-1")).usage;
			assert.equal(tokens.tokensIn, 10);
			assert.equal(tokens.costEstimate, undefined);
			assert.deepEqual(usageMetrics(tokens), { tokens_in: 10, tokens_out: 5 });
		},
		{ prices: null },
	);
});

test("streamOutput: from a byte offset, never repeats, never splits a character, refuses an offset past the end", async () => {
	await withWorld(async (world) => {
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		store.startRunner();
		assert.deepEqual(await world.adapter.streamOutput("exec-1", 0), { chunks: [], nextOffset: 0 });
		store.write("first\n");
		const one = await world.adapter.streamOutput("exec-1", 0);
		assert.deepEqual(one, { chunks: [{ offset: 0, text: "first\n" }], nextOffset: 6 });
		assert.deepEqual(await world.adapter.streamOutput("exec-1", one.nextOffset), { chunks: [], nextOffset: 6 }, "a retry from the new offset repeats nothing");
		const euro = Buffer.from("€", "utf8"); // 3 bytes
		store.writeBytes(Buffer.concat([Buffer.from("x"), euro.subarray(0, 2)]));
		const half = await world.adapter.streamOutput("exec-1", 6);
		assert.deepEqual(half, { chunks: [{ offset: 6, text: "x" }], nextOffset: 7 }, "half a character waits for the next poll");
		store.writeBytes(euro.subarray(2));
		const rest = await world.adapter.streamOutput("exec-1", half.nextOffset);
		assert.deepEqual(rest, { chunks: [{ offset: 7, text: "€" }], nextOffset: 10 });
		await rejectsWith(world.adapter.streamOutput("exec-1", 11), "BadInput");
		await rejectsWith(world.adapter.streamOutput("exec-1", -1), "BadInput");
		await rejectsWith(world.adapter.streamOutput("exec-1", 1.5), "BadInput");
	});
});

test("completeUtf8Length cuts only inside a character", () => {
	const euro = Buffer.from("€");
	assert.equal(completeUtf8Length(Buffer.from("abc")), 3);
	assert.equal(completeUtf8Length(Buffer.concat([Buffer.from("a"), euro.subarray(0, 1)])), 1);
	assert.equal(completeUtf8Length(Buffer.concat([Buffer.from("a"), euro.subarray(0, 2)])), 1);
	assert.equal(completeUtf8Length(Buffer.concat([Buffer.from("a"), euro])), 4);
});

test("cancel: a run that ends inside the grace is confirmed with no kill; the stop is requested and idempotent", async () => {
	await withWorld(async (world) => {
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		store.startRunner();
		world.clock.onSleep = (elapsed) => {
			if (elapsed >= 1000) store.finish(null, "stopped");
		};
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: true });
		assert.equal(store.stopRequests, 1);
		assert.deepEqual(world.launcher.stops, ["rig-run-1"]);
		assert.equal(world.kills.length, 0);
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: true });
		assert.equal(store.stopRequests, 1, "a finished run is not asked again");
	});
});

test("cancel: after the grace the whole tree is killed by identity, and the end is confirmed only when the run is gone", async () => {
	await withWorld(async (world) => {
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		store.startRunner(777);
		store.leader = { pid: 888, createdAt: "leader-created" };
		let killedAt = -1;
		world.onKill = () => {
			killedAt = world.clock.elapsedMs;
			store.gone = true;
		};
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: true });
		assert.ok(killedAt >= CANCEL_GRACE_MS, `killed at ${killedAt} ms, before the grace of ${CANCEL_GRACE_MS} ms`);
		assert.deepEqual(world.kills, [{ pid: 888, createdAt: "leader-created" }], "the unit leader's identity is killed");
	});
});

test("cancel: with no unit record the runner's own identity is killed; a kill that fails leaves the end not confirmed", async () => {
	await withWorld(async (world) => {
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		store.startRunner(777);
		world.killFails = true;
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: false });
		assert.deepEqual(world.kills, [{ pid: 777, createdAt: "created-1" }]);
		// the owner or a later retry can still confirm
		world.killFails = false;
		world.onKill = () => {
			store.gone = true;
		};
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: true });
	});
});

test("cancel: a folder that cannot be read is not confirmed, and a run that never started needs no kill", async () => {
	await withWorld(async (world) => {
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		store.unclear = "unreadable";
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: false });
		store.unclear = null;
		world.launcher.probeResult = null;
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: true });
		assert.equal(world.kills.length, 0);
		assert.ok(store.stopRequests >= 1, "the request file is there for a runner that starts late");
	});
});

test("cleanup removes the adapter's own folder only, never the worktree or the runner's files, and refuses a live run", async () => {
	await withWorld(async (world) => {
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		await fs.writeFile(path.join(world.worktree, "keep.txt"), "work");
		await fs.writeFile(path.join(store.dir, "exit.json"), "{}");
		store.startRunner();
		await rejectsWith(world.adapter.cleanup("exec-1"), "BadInput");
		assert.ok(await fs.stat(path.join(store.dir, "claude")), "a live run keeps its files");
		store.finish(0);
		await world.adapter.cleanup("exec-1");
		await assert.rejects(fs.stat(path.join(store.dir, "claude")));
		assert.equal(await fs.readFile(path.join(world.worktree, "keep.txt"), "utf8"), "work");
		assert.equal(await fs.readFile(path.join(store.dir, "exit.json"), "utf8"), "{}");
		await world.adapter.cleanup("exec-1");
		store.unclear = "unreadable";
		await rejectsWith(world.adapter.cleanup("exec-1"), "Unclear");
	});
});
