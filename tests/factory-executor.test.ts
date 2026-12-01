import { describe, expect, test } from "bun:test";

import type { ProgressEvent } from "../src/output.js";

import { diagnoseFactory, EXECUTOR_ENTRY, executorStatus, startExecutor, stopExecutor } from "../src/factory-executor.js";
import { installRelease } from "../src/factory-release.js";
import { applyAutostart } from "../src/factory-autostart.js";
import { AGENT_PID, COMMIT_A, COMMIT_B, createFactoryWorld, WORKER_CREATED, WORKER_PID, WORLD_ROOT } from "./fakes/factory-world.js";
import type { FactoryWorld } from "./fakes/factory-world.js";

const RELEASE_A = `${WORLD_ROOT}/releases/${COMMIT_A}`;
const nothing = (): void => undefined;

const installedWorld = async (platform: "linux" | "windows" = "linux"): Promise<FactoryWorld> => {
	const world = createFactoryWorld(platform);
	const result = await installRelease(world.runtime);
	if (!result.ok) throw new Error(result.error.message);
	return world;
};

const identityOf = (world: FactoryWorld): Record<string, unknown> => JSON.parse(world.harness.fs.files.get(`${WORLD_ROOT}/executor.json`) as string) as Record<string, unknown>;

describe("start", () => {
	test("is refused when nothing is installed", async () => {
		const world = createFactoryWorld();
		expect(await startExecutor(world.runtime)).toMatchObject({ ok: false, error: { code: "factory-not-installed" } });
		expect(world.spawned).toEqual([]);
	});

	test("launches the worker entry of the current release with its release and factory folders, and records pid + creation time", async () => {
		const world = await installedWorld();
		const result = await startExecutor(world.runtime);
		expect(result).toEqual({ ok: true, value: { started: true, running: true, pid: WORKER_PID, commit: COMMIT_A } });
		expect(world.spawned).toEqual([["node", `${RELEASE_A}/${EXECUTOR_ENTRY}`, "--release-dir", RELEASE_A, "--factory-root", WORLD_ROOT]]);
		expect(identityOf(world)).toEqual({ pid: WORKER_PID, pidCreated: WORKER_CREATED, commit: COMMIT_A, startedAt: "2026-10-30T00:00:00.000Z" });
	});

	test("a second start finds the same live process and spawns nothing", async () => {
		const world = await installedWorld();
		await startExecutor(world.runtime);
		const again = await startExecutor(world.runtime);
		expect(again).toEqual({ ok: true, value: { started: false, running: true, pid: WORKER_PID, commit: COMMIT_A } });
		expect(world.spawned).toHaveLength(1);
	});

	test("a recorded pid that now belongs to another process (other creation time) is not the executor", async () => {
		const world = await installedWorld();
		await startExecutor(world.runtime);
		world.table.set(WORKER_PID, "someone-else");
		const again = await startExecutor(world.runtime);
		expect(again).toMatchObject({ ok: true, value: { started: true } });
		expect(world.spawned).toHaveLength(2);
	});

	test("a release that fails its checksums is not started", async () => {
		const world = await installedWorld();
		world.harness.fs.seed(`${RELEASE_A}/factory/index.ts`, "tampered\n");
		expect(await startExecutor(world.runtime)).toMatchObject({ ok: false, error: { code: "factory-corrupt" } });
		expect(world.spawned).toEqual([]);
	});

	test("a worker that exits at once, or leaves no creation time, is a launch failure and leaves no identity", async () => {
		const world = await installedWorld();
		const exiting = { ...world.runtime, process: { ...world.runtime.process, spawnDetached: async () => ({ ok: true as const, value: { exited: true, exitCode: 1, stderr: "boom", pid: undefined } }) } };
		expect(await startExecutor(exiting)).toMatchObject({ ok: false, error: { code: "factory-launch" } });
		expect(world.harness.fs.files.has(`${WORLD_ROOT}/executor.json`)).toBe(false);
		const nameless = { ...world.runtime, process: { ...world.runtime.process, createdAt: async () => ({ ok: true as const, value: {} }) } };
		expect(await startExecutor(nameless)).toMatchObject({ ok: false, error: { code: "factory-launch" } });
	});

	test("a stale stop file from an earlier stop does not reach the new worker", async () => {
		const world = await installedWorld();
		world.harness.fs.seed(`${WORLD_ROOT}/executor.stop`, "old\n");
		await startExecutor(world.runtime);
		expect(world.harness.fs.files.has(`${WORLD_ROOT}/executor.stop`)).toBe(false);
	});
});

describe("stop", () => {
	test("asks the worker to stop through the stop file, leaves a running agent alone and says so", async () => {
		const world = await installedWorld();
		await startExecutor(world.runtime);
		world.addAgent("run-1");
		const events: ProgressEvent[] = [];
		const result = await stopExecutor(world.runtime, false, (event) => events.push(event));
		expect(result).toEqual({ ok: true, value: { wasRunning: true, stopped: true, agentsLeft: 1, agentsKilled: 0 } });
		expect(world.table.has(WORKER_PID)).toBe(false);
		expect(world.table.has(AGENT_PID)).toBe(true);
		expect(world.killed).toEqual([]);
		expect(events).toEqual([]);
		expect(world.harness.fs.files.has(`${WORLD_ROOT}/executor.json`)).toBe(false);
		expect(world.harness.fs.files.has(`${WORLD_ROOT}/executor.stop`)).toBe(false);
	});

	test("--kill-agents announces the agents first, then kills only them", async () => {
		const world = await installedWorld();
		await startExecutor(world.runtime);
		world.addAgent("run-1");
		const order: string[] = [];
		const result = await stopExecutor(world.runtime, true, (event) => {
			order.push(`progress:${event.code}:${world.killed.length}`);
			expect(event.data).toEqual({ agents: [{ pid: AGENT_PID }] });
		});
		expect(order).toEqual(["progress:factory-killing:0"]);
		expect(result).toEqual({ ok: true, value: { wasRunning: true, stopped: true, agentsLeft: 0, agentsKilled: 1 } });
		expect(world.killed).toEqual([AGENT_PID]);
		expect(world.table.has(AGENT_PID)).toBe(false);
	});

	test("--kill-agents without live agents prints nothing and kills nothing; a dead agent record is ignored", async () => {
		const world = await installedWorld();
		await startExecutor(world.runtime);
		world.addAgent("run-1");
		world.table.delete(AGENT_PID);
		const events: ProgressEvent[] = [];
		const result = await stopExecutor(world.runtime, true, (event) => events.push(event));
		expect(result).toEqual({ ok: true, value: { wasRunning: true, stopped: true, agentsLeft: 0, agentsKilled: 0 } });
		expect(events).toEqual([]);
		expect(world.killed).toEqual([]);
	});

	test("an agent record whose pid now has another creation time is not killed", async () => {
		const world = await installedWorld();
		await startExecutor(world.runtime);
		world.addAgent("run-1");
		world.table.set(AGENT_PID, "reused-pid");
		const result = await stopExecutor(world.runtime, true, nothing);
		expect(result).toMatchObject({ ok: true, value: { agentsKilled: 0 } });
		expect(world.killed).toEqual([]);
	});

	test("a worker that ignores the stop file is killed as a tree on Windows and as a group elsewhere", async () => {
		for (const platform of ["windows", "linux"] as const) {
			const world = await installedWorld(platform);
			await startExecutor(world.runtime);
			world.setWorkerHonoursStop(false);
			const result = await stopExecutor(world.runtime, false, nothing);
			expect(result).toMatchObject({ ok: true, value: { wasRunning: true, stopped: true } });
			expect(world.killed).toEqual([WORKER_PID]);
			expect(world.table.has(WORKER_PID)).toBe(false);
		}
	});

	test("a worker that survives the kill is a stop failure and its identity stays", async () => {
		const world = await installedWorld();
		await startExecutor(world.runtime);
		world.setWorkerHonoursStop(false);
		const stubborn = { ...world.runtime, process: { ...world.runtime.process, killGroup: async () => ({ ok: true as const, value: undefined }) } };
		expect(await stopExecutor(stubborn, false, nothing)).toMatchObject({ ok: false, error: { code: "factory-stop" } });
		expect(world.harness.fs.files.has(`${WORLD_ROOT}/executor.json`)).toBe(true);
	});

	test("with no executor running it still succeeds and says it was not running", async () => {
		const world = await installedWorld();
		expect(await stopExecutor(world.runtime, false, nothing)).toEqual({ ok: true, value: { wasRunning: false, stopped: true, agentsLeft: 0, agentsKilled: 0 } });
	});
});

describe("status", () => {
	test("before any install: not running, no release, autostart off, no executions", async () => {
		const world = createFactoryWorld();
		expect(await executorStatus(world.runtime)).toEqual({
			ok: true,
			value: {
				role: "worker",
				executor: { running: false, pid: null, commit: null, startedAt: null },
				supervisor: { running: false, pid: null, commit: null, startedAt: null, phase: null, waiting: [], gaveUp: [] },
				release: { commit: null, previous: null, intact: false },
				autostart: "disabled",
				executions: 0,
				restartNeeded: false,
			},
		});
	});

	test("running executor, release, autostart and execution folders are all reported", async () => {
		const world = await installedWorld();
		await applyAutostart(world.runtime, true);
		await startExecutor(world.runtime);
		world.addAgent("run-1");
		world.addAgent("run-2", 5252, "agent-created-2");
		expect(await executorStatus(world.runtime)).toEqual({
			ok: true,
			value: {
				role: "worker",
				executor: { running: true, pid: WORKER_PID, commit: COMMIT_A, startedAt: "2026-10-30T00:00:00.000Z" },
				supervisor: { running: false, pid: null, commit: null, startedAt: null, phase: null, waiting: [], gaveUp: [] },
				release: { commit: COMMIT_A, previous: null, intact: true },
				autostart: "enabled",
				executions: 2,
				restartNeeded: false,
			},
		});
	});

	test("an executor that died is reported as not running; a newer release asks for a restart; a damaged one is not intact", async () => {
		const world = await installedWorld();
		await startExecutor(world.runtime);
		world.setHead(COMMIT_B);
		await installRelease(world.runtime);
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { restartNeeded: true, release: { commit: COMMIT_B, previous: COMMIT_A, intact: true } } });
		world.table.delete(WORKER_PID);
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { executor: { running: false }, restartNeeded: false } });
		world.harness.fs.seed(`${WORLD_ROOT}/releases/${COMMIT_B}/factory/index.ts`, "tampered\n");
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { release: { intact: false } } });
	});
});

describe("diagnose", () => {
	test("healthy environment passes and the report file is saved with the same checks", async () => {
		const world = await installedWorld();
		const result = await diagnoseFactory(world.runtime);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const value = result.value as { ok: boolean; checks: { name: string; ok: boolean }[]; report: string };
		expect(value.ok).toBe(true);
		expect(value.checks.map((check) => check.name)).toEqual(["paths", "node", "git", "disk", "clock"]);
		expect(value.report).toBe(`${WORLD_ROOT}/reports/diagnose-2026-10-30T00-00-00-000Z.json`);
		const saved = JSON.parse(world.harness.fs.files.get(value.report) as string) as { ok: boolean; checks: unknown[] };
		expect(saved.ok).toBe(true);
		expect(saved.checks).toEqual(value.checks);
	});

	test("an old Node, low disk, a dirty factory folder and a clock before the last commit each fail their own check", async () => {
		const world = await installedWorld();
		world.setNode("v20.0.0\n");
		world.setDirty(" M factory/index.ts\n");
		const lowDisk = {
			...world.runtime,
			process: {
				...world.runtime.process,
				run: async (command: string, args: readonly string[], options?: Parameters<typeof world.runtime.process.run>[2]) =>
					command === "node" && args[0] === "-e" ? { ok: true as const, value: { stdout: "1000\n", stderr: "", exitCode: 0 } } : await world.runtime.process.run(command, args, options),
			},
			clock: { ...world.runtime.clock, now: () => new Date("2001-01-01T00:00:00.000Z") },
		};
		const result = await diagnoseFactory(lowDisk);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const checks = (result.value as { checks: { name: string; ok: boolean }[] }).checks;
		expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(["node", "git", "disk", "clock"]);
		expect((result.value as { ok: boolean }).ok).toBe(false);
	});

	test("needs no server: it makes no network or database call", async () => {
		const world = await installedWorld();
		await diagnoseFactory(world.runtime);
		const programs = new Set(world.calls.map((call) => call.split(" ")[0]));
		expect([...programs].every((program) => ["node", "git", "npm"].includes(program ?? ""))).toBe(true);
	});
});
