import { describe, expect, test } from "bun:test";

import type { ProgressEvent } from "../src/output.js";

import { API_ENTRY, CONTROL_ENTRY, diagnoseFactory, EXECUTOR_ENTRY, executorStatus, startExecutor, stopExecutor } from "../src/factory-executor.js";
import { applyAutostart } from "../src/factory-autostart.js";
import { installRelease, layoutOf } from "../src/factory-release.js";
import { parseServerConfig } from "../src/factory-server.js";
import { API_CREATED, API_PID, COMMIT_A, COMMIT_B, CONTROL_CREATED, CONTROL_PID, createFactoryWorld, SECRETS_DIR, WORKER_CREATED, WORKER_PID, WORLD_ROOT } from "./fakes/factory-world.js";
import type { FactoryWorld } from "./fakes/factory-world.js";

// `raf factory` on a machine that is the server: the same start, stop, status and diagnose also run the API and the Control Worker, from
// the same release folder, with the same pid-plus-creation-time identity files and the same stop-file contract as the worker; a machine
// with no `server.json` starts only the worker. Processes are fakes of the process port (tests/fakes/factory-world.ts).
const RELEASE_A = `${WORLD_ROOT}/releases/${COMMIT_A}`;
const nothing = (): void => undefined;
const file = (world: FactoryWorld, name: string): string | undefined => world.harness.fs.files.get(`${WORLD_ROOT}/${name}`);
const identityOf = (world: FactoryWorld, name: string): Record<string, unknown> => JSON.parse(file(world, `${name}.json`) as string) as Record<string, unknown>;

// The runtime of the world with a spy on file calls: `spies[method](path)` runs before the real call, which still happens.
const watchFs = (world: FactoryWorld, spies: Partial<Record<"readText" | "writeText", (path: string) => void>>): FactoryWorld["runtime"] => {
	const fs = new Proxy(world.runtime.fs, {
		get: (target, property) => {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const spy = spies[property as "readText" | "writeText"];
			return (...parameters: unknown[]) => { if (spy !== undefined) spy(String(parameters[0])); return (value as (...arguments_: unknown[]) => unknown).apply(target, parameters); };
		},
	});
	return { ...world.runtime, fs };
};

const installedWorld = async (server: boolean, platform: "linux" | "windows" = "linux"): Promise<FactoryWorld> => {
	const world = createFactoryWorld(platform);
	if (server) world.makeServer();
	const result = await installRelease(world.runtime);
	if (!result.ok) throw new Error(result.error.message);
	return world;
};

describe("a machine that is not a server", () => {
	test("start launches the worker only, with no environment of its own, and reports only the worker", async () => {
		const world = await installedWorld(false);
		const result = await startExecutor(world.runtime);
		expect(result).toEqual({ ok: true, value: { started: true, running: true, pid: WORKER_PID, commit: COMMIT_A } });
		expect(world.spawned).toEqual([["node", `${RELEASE_A}/${EXECUTOR_ENTRY}`, "--release-dir", RELEASE_A, "--factory-root", WORLD_ROOT]]);
		expect(world.spawnedEnvironment).toEqual([undefined]);
		expect(file(world, "api.json")).toBeUndefined();
		expect(file(world, "control.json")).toBeUndefined();
	});

	test("status and stop mention no server process", async () => {
		const world = await installedWorld(false);
		await startExecutor(world.runtime);
		const status = await executorStatus(world.runtime);
		expect(status.ok && Object.keys(status.value as Record<string, unknown>).sort()).toEqual(["autostart", "executions", "executor", "release", "restartNeeded", "role", "supervisor"]);
		expect(await stopExecutor(world.runtime, false, nothing)).toEqual({ ok: true, value: { wasRunning: true, stopped: true, agentsLeft: 0, agentsKilled: 0 } });
	});

	test("diagnose has no server check", async () => {
		const world = await installedWorld(false);
		const result = await diagnoseFactory(world.runtime);
		expect(result.ok && (result.value as { checks: { name: string }[] }).checks.map((check) => check.name)).toEqual(["paths", "node", "git", "disk", "clock"]);
	});
});

describe("start on a server", () => {
	test("launches the API, the Control Worker and the worker, in that order, from the one release folder and the one factory root", async () => {
		const world = await installedWorld(true);
		const result = await startExecutor(world.runtime);
		expect(result).toEqual({
			ok: true,
			value: {
				started: true, running: true, pid: WORKER_PID, commit: COMMIT_A,
				api: { started: true, running: true, pid: API_PID, commit: COMMIT_A },
				control: { started: true, running: true, pid: CONTROL_PID, commit: COMMIT_A },
			},
		});
		expect(world.spawned).toEqual([
			["node", `${RELEASE_A}/${API_ENTRY}`, "--factory-root", WORLD_ROOT],
			["node", `${RELEASE_A}/${CONTROL_ENTRY}`, "--release-dir", RELEASE_A, "--factory-root", WORLD_ROOT],
			["node", `${RELEASE_A}/${EXECUTOR_ENTRY}`, "--release-dir", RELEASE_A, "--factory-root", WORLD_ROOT],
		]);
		// One source of truth for the factory root: every process got the root of Rig's own layout, as an argument, never an environment variable.
		expect(world.spawned.map((command) => command[command.indexOf("--factory-root") + 1])).toEqual([layoutOf(world.runtime).root, layoutOf(world.runtime).root, layoutOf(world.runtime).root]);
		expect(world.spawnedEnvironment.some((environment) => environment !== undefined && "AF_FACTORY_ROOT" in environment)).toBe(false);
	});

	test("the two server processes get the secrets folder and the settings of server.json in their environment; the worker gets none", async () => {
		const world = await installedWorld(true);
		await startExecutor(world.runtime);
		expect(world.spawnedEnvironment).toEqual([
			{ AF_PG_PORT: "55433", AF_SECRETS_DIR: SECRETS_DIR },
			{ AF_PG_PORT: "55433", AF_SECRETS_DIR: SECRETS_DIR },
			undefined,
		]);
		// The passwords are the processes' own business: no argument and no variable carries their content.
		const everything = JSON.stringify([world.spawned, world.spawnedEnvironment]);
		expect(everything).not.toContain("password-never-read");
	});

	test("each process has its own identity file with pid, creation time and commit", async () => {
		const world = await installedWorld(true);
		await startExecutor(world.runtime);
		expect(identityOf(world, "executor")).toEqual({ pid: WORKER_PID, pidCreated: WORKER_CREATED, commit: COMMIT_A, startedAt: "2026-10-30T00:00:00.000Z" });
		expect(identityOf(world, "api")).toEqual({ pid: API_PID, pidCreated: API_CREATED, commit: COMMIT_A, startedAt: "2026-10-30T00:00:00.000Z" });
		expect(identityOf(world, "control")).toEqual({ pid: CONTROL_PID, pidCreated: CONTROL_CREATED, commit: COMMIT_A, startedAt: "2026-10-30T00:00:00.000Z" });
	});

	test("a second start finds all three alive and spawns nothing; a recorded pid with another creation time starts only that process again", async () => {
		const world = await installedWorld(true);
		await startExecutor(world.runtime);
		const again = await startExecutor(world.runtime);
		expect(again).toMatchObject({ ok: true, value: { started: false, api: { started: false, running: true }, control: { started: false, running: true } } });
		expect(world.spawned).toHaveLength(3);
		world.table.set(CONTROL_PID, "someone-else");
		const restarted = await startExecutor(world.runtime);
		expect(restarted).toMatchObject({ ok: true, value: { started: false, api: { started: false }, control: { started: true, pid: CONTROL_PID } } });
		expect(world.spawned).toHaveLength(4);
		expect(world.spawned[3]?.[1]).toBe(`${RELEASE_A}/${CONTROL_ENTRY}`);
	});

	test("stale stop files of an earlier stop do not reach the new processes", async () => {
		const world = await installedWorld(true);
		for (const name of ["executor", "api", "control"]) world.harness.fs.seed(`${WORLD_ROOT}/${name}.stop`, "old\n");
		await startExecutor(world.runtime);
		for (const name of ["executor", "api", "control"]) expect(file(world, `${name}.stop`)).toBeUndefined();
	});

	test("a corrupt release starts nothing; a process that exits at once is a launch failure that names it, and the ones before it keep running", async () => {
		const world = await installedWorld(true);
		world.harness.fs.seed(`${RELEASE_A}/factory/index.ts`, "tampered\n");
		expect(await startExecutor(world.runtime)).toMatchObject({ ok: false, error: { code: "factory-corrupt" } });
		expect(world.spawned).toEqual([]);

		const intact = await installedWorld(true);
		const real = intact.runtime.process.spawnDetached;
		const exits = (async () => ({ ok: true as const, value: { exited: true, exitCode: 2, stderr: "af_control refused" } })) as unknown as typeof real;
		const controlExits = { ...intact.runtime, process: { ...intact.runtime.process, spawnDetached: ((command, ...rest) => (command[1]?.endsWith(CONTROL_ENTRY) ? exits(command, ...rest) : real(command, ...rest))) as typeof real } };
		const result = await startExecutor(controlExits);
		expect(result).toMatchObject({ ok: false, error: { code: "factory-launch" } });
		expect(!result.ok && result.error.message).toContain("control");
		expect(!result.ok && result.error.message).toContain("af_control refused");
		expect(file(intact, "api.json")).toBeDefined();
		expect(file(intact, "control.json")).toBeUndefined();
		expect(file(intact, "executor.json")).toBeUndefined();
	});

	test("a server.json that is not valid starts nothing, not even the worker", async () => {
		const world = await installedWorld(false);
		world.harness.fs.seed(`${WORLD_ROOT}/server.json`, `${JSON.stringify({ secretsDir: "relative" })}\n`);
		const result = await startExecutor(world.runtime);
		expect(result).toMatchObject({ ok: false, error: { code: "factory-launch" } });
		expect(!result.ok && result.error.message).toContain("secretsDir:absolute-path");
		expect(world.spawned).toEqual([]);
	});
});

describe("server.json", () => {
	const ok = { secretsDir: "/home/test/secrets" };

	test("holds facts of the machine only: a secret, a reserved name, an unknown field or a bad value is refused by name", () => {
		expect(parseServerConfig(JSON.stringify({ ...ok, env: { AF_PG_PORT: "55432" } }))).toEqual({ kind: "ok", config: { secretsDir: "/home/test/secrets", env: { AF_PG_PORT: "55432" } } });
		expect(parseServerConfig(JSON.stringify(ok))).toEqual({ kind: "ok", config: { secretsDir: "/home/test/secrets", env: {} } });
		const refused = (value: unknown): string => { const state = parseServerConfig(JSON.stringify(value)); return state.kind === "invalid" ? state.problem : state.kind; };
		expect(refused({ ...ok, env: { AF_API_PASSWORD: "x" } })).toBe("env.AF_API_PASSWORD:secret");
		expect(refused({ ...ok, env: { AF_SECRETS_DIR: "/elsewhere" } })).toBe("env.AF_SECRETS_DIR:secret");
		expect(refused({ ...ok, env: { AF_FACTORY_ROOT: "/elsewhere" } })).toBe("env.AF_FACTORY_ROOT:name");
		expect(refused({ ...ok, env: { PATH: "x" } })).toBe("env.PATH:name");
		expect(refused({ ...ok, env: { AF_PG_PORT: 55432 } })).toBe("env.AF_PG_PORT:value");
		expect(refused({ ...ok, env: [] })).toBe("env:object");
		expect(refused({ ...ok, secretDir: "x" })).toBe("secretDir:unknown");
		expect(refused({})).toBe("secretsDir:absolute-path");
		expect(refused({ secretsDir: "C:\\secrets" })).toBe("ok");
		expect(parseServerConfig("not json")).toEqual({ kind: "invalid", problem: "json" });
	});
});

describe("stop on a server", () => {
	test("asks the worker, then the Control Worker, then the API through their stop files and removes every identity and stop file", async () => {
		const world = await installedWorld(true);
		await startExecutor(world.runtime);
		const written: string[] = [];
		const watching = watchFs(world, { writeText: (path) => { written.push(path.slice(WORLD_ROOT.length + 1)); } });
		const result = await stopExecutor(watching, false, nothing);
		expect(result).toEqual({ ok: true, value: { wasRunning: true, stopped: true, agentsLeft: 0, agentsKilled: 0, api: { wasRunning: true, stopped: true }, control: { wasRunning: true, stopped: true } } });
		expect(written).toEqual(["executor.stop", "control.stop", "api.stop"]);
		expect(world.table.size).toBe(0);
		expect(world.killed).toEqual([]);
		for (const name of ["executor", "api", "control"]) { expect(file(world, `${name}.json`)).toBeUndefined(); expect(file(world, `${name}.stop`)).toBeUndefined(); }
	});

	test("a process that ignores its stop file is killed by pid as a tree on Windows and as a group elsewhere; the others are not touched", async () => {
		for (const platform of ["windows", "linux"] as const) {
			const world = await installedWorld(true, platform);
			await startExecutor(world.runtime);
			world.setWorkerHonoursStop(false);
			const result = await stopExecutor(world.runtime, false, nothing);
			expect(result).toMatchObject({ ok: true, value: { wasRunning: true, stopped: true } });
			expect(world.killed.sort()).toEqual([WORKER_PID, API_PID, CONTROL_PID].sort());
			expect(world.table.size).toBe(0);
		}
	});

	test("a Control Worker that survives the kill is a stop failure that names it, and its identity stays", async () => {
		const world = await installedWorld(true);
		await startExecutor(world.runtime);
		world.setWorkerHonoursStop(false);
		const stubborn = { ...world.runtime, process: { ...world.runtime.process, killGroup: async (pid: number) => { if (pid !== CONTROL_PID) world.table.delete(pid); return { ok: true as const, value: undefined }; } } };
		const result = await stopExecutor(stubborn, false, nothing);
		expect(result).toMatchObject({ ok: false, error: { code: "factory-stop" } });
		expect(!result.ok && result.error.message).toContain("control");
		expect(file(world, "control.json")).toBeDefined();
	});

	test("--kill-agents still announces and kills only the agents, after the processes are stopped", async () => {
		const world = await installedWorld(true);
		await startExecutor(world.runtime);
		world.addAgent("run-1");
		const events: ProgressEvent[] = [];
		const result = await stopExecutor(world.runtime, true, (event) => events.push(event));
		expect(result).toMatchObject({ ok: true, value: { agentsLeft: 0, agentsKilled: 1, api: { stopped: true }, control: { stopped: true } } });
		expect(events).toHaveLength(1);
		expect(world.killed).toEqual([5151]);
	});

	test("a server process still running after server.json was removed is stopped and reported, not forgotten", async () => {
		const world = await installedWorld(true);
		await startExecutor(world.runtime);
		world.harness.fs.files.delete(`${WORLD_ROOT}/server.json`);
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { api: { running: true }, control: { running: true } } });
		const result = await stopExecutor(world.runtime, false, nothing);
		expect(result).toMatchObject({ ok: true, value: { api: { wasRunning: true }, control: { wasRunning: true } } });
		expect(world.table.size).toBe(0);
	});
});

describe("status and diagnose on a server", () => {
	test("each process is reported with pid, commit and start time; a process that died is not running; a newer release asks for a restart", async () => {
		const world = await installedWorld(true);
		await startExecutor(world.runtime);
		const status = await executorStatus(world.runtime);
		expect(status).toMatchObject({
			ok: true,
			value: {
				executor: { running: true, pid: WORKER_PID, commit: COMMIT_A },
				api: { running: true, pid: API_PID, commit: COMMIT_A, startedAt: "2026-10-30T00:00:00.000Z" },
				control: { running: true, pid: CONTROL_PID, commit: COMMIT_A },
				restartNeeded: false,
			},
		});
		world.table.delete(API_PID);
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { api: { running: false, pid: null }, control: { running: true } } });
		world.setHead(COMMIT_B);
		await installRelease(world.runtime);
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { restartNeeded: true } });
	});

	test("the API running an older release alone asks for a restart", async () => {
		const world = await installedWorld(true);
		await startExecutor(world.runtime);
		world.setHead(COMMIT_B);
		await installRelease(world.runtime);
		world.harness.fs.seed(`${WORLD_ROOT}/executor.json`, `${JSON.stringify({ ...identityOf(world, "executor"), commit: COMMIT_B })}\n`);
		world.harness.fs.seed(`${WORLD_ROOT}/control.json`, `${JSON.stringify({ ...identityOf(world, "control"), commit: COMMIT_B })}\n`);
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { restartNeeded: true } });
	});

	test("an invalid server.json is shown in the status, not hidden", async () => {
		const world = await installedWorld(false);
		world.harness.fs.seed(`${WORLD_ROOT}/server.json`, "{broken\n");
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { server: { problem: "json" } } });
	});

	test("diagnose checks server.json and that the two secret files are there, without reading them", async () => {
		const world = await installedWorld(true);
		const reads: string[] = [];
		const watching = watchFs(world, { readText: (path) => { reads.push(path); } });
		const healthy = await diagnoseFactory(watching);
		expect(reads.filter((path) => path.startsWith(SECRETS_DIR))).toEqual([]);
		const checksOf = (result: Awaited<ReturnType<typeof diagnoseFactory>>) => (result.ok ? (result.value as { checks: { name: string; ok: boolean; detail: string }[] }).checks : []);
		expect(checksOf(healthy).find((check) => check.name === "server")).toEqual({ name: "server", ok: true, detail: "ok" });
		world.harness.fs.files.delete(`${SECRETS_DIR}/af_control`);
		expect(checksOf(await diagnoseFactory(world.runtime)).find((check) => check.name === "server")).toEqual({ name: "server", ok: false, detail: "secrets-missing:af_control" });
		world.harness.fs.seed(`${WORLD_ROOT}/server.json`, `${JSON.stringify({ secretsDir: "relative" })}\n`);
		expect(checksOf(await diagnoseFactory(world.runtime)).find((check) => check.name === "server")).toEqual({ name: "server", ok: false, detail: "config:secretsDir:absolute-path" });
	});
});

describe("autostart and release switches", () => {
	test("the one Scheduled Task of the worker starts the server processes too: `factory start` is its whole action, no second task exists", async () => {
		const world = await installedWorld(true, "windows");
		await applyAutostart(world.runtime, true);
		expect([...world.tasks]).toEqual(["RigFactoryExecutor"]);
		expect(world.harness.fs.files.get(`${WORLD_ROOT}/executor-start.cmd`)).toContain("factory start");
	});

	test("a release that the API or the Control Worker still runs from is never pruned by a switch", async () => {
		const world = await installedWorld(true);
		await startExecutor(world.runtime);
		world.setHead(COMMIT_B);
		await installRelease(world.runtime);
		// The worker and the Control Worker moved to B; the API still runs from A. The next release must keep A and B.
		for (const name of ["executor", "control"]) world.harness.fs.seed(`${WORLD_ROOT}/${name}.json`, `${JSON.stringify({ ...identityOf(world, name), commit: COMMIT_B })}\n`);
		const COMMIT_C = "c".repeat(40);
		world.setHead(COMMIT_C);
		const installed = await installRelease(world.runtime);
		expect(installed).toMatchObject({ ok: true, value: { commit: COMMIT_C, previous: COMMIT_B } });
		expect(world.harness.fs.files.has(`${WORLD_ROOT}/releases/${COMMIT_A}/manifest.json`)).toBe(true);
	});
});
