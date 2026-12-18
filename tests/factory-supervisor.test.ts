import { beforeEach, describe, expect, test } from "bun:test";

import type { RuntimePorts } from "../src/ports.js";

import { executorStatus, startExecutor, stopExecutor } from "../src/factory-executor.js";
import { installRelease } from "../src/factory-release.js";
import {
	backoffMs, CRASH_LIMIT, DEPENDENCY_LIMIT_MS, DEPENDENCY_MAX_MS, ensureSupervisor, POSTGRES_CONTAINER, RESTART_BASE_MS, RESTART_MAX_MS, STABLE_MS, startFactory, superviseFactory, SUPERVISOR_POLL_MS, TEMPORAL_CONTAINER,
} from "../src/factory-supervisor.js";
import { ok } from "../src/result.js";
import { AGENT_PID, API_PID, COMMIT_A, CONTROL_PID, createFactoryWorld, SUPERVISOR_PID, WORKER_PID, WORLD_ROOT } from "./fakes/factory-world.js";
import type { FactoryWorld } from "./fakes/factory-world.js";

// The supervisor `raf factory start` leaves running (src/factory-supervisor.ts). The loop is driven by a fake clock: `sleep` only moves
// the clock and calls the test's `script`, so a run of half an hour is a few thousand function calls, with no waiting. The processes are
// the fakes of tests/fakes/factory-world.ts; Docker's answers are scripted here.
const STATE_FILE = `${WORLD_ROOT}/supervisor-report.json`;
const nothing = (): void => undefined;
const MAX_TICKS = 5000;

type Deps = { docker: boolean; postgres: boolean; temporal: boolean };
type Run = { code: number; sleeps: number[]; spawnTimes: number[]; dockerCalls: string[]; elapsed: () => number };
type Script = (tick: number, run: Run, deps: Deps) => void | Promise<void>;

const installed = async (server: boolean): Promise<FactoryWorld> => {
	const world = createFactoryWorld("linux");
	if (server) world.makeServer();
	const result = await installRelease(world.runtime);
	if (!result.ok) throw new Error(result.error.message);
	return world;
};

const stateOf = (world: FactoryWorld): Record<string, unknown> => JSON.parse(world.harness.fs.files.get(STATE_FILE) as string) as Record<string, unknown>;
const stopSupervisor = (world: FactoryWorld): void => world.harness.fs.seed(`${WORLD_ROOT}/supervisor.stop`, "stop\n");

// The runtime of the supervisor: its clock is fake, `docker` answers from `deps`, and each spawn is stamped with the fake time.
const driven = (world: FactoryWorld, deps: Deps) => {
	const start = Date.parse("2026-10-30T00:00:00.000Z");
	let time = start;
	const sleeps: number[] = [];
	const spawnTimes: number[] = [];
	const dockerCalls: string[] = [];
	const noticeCalls: { command: string; at: number }[] = [];
	const provisionExit = { code: 0 };
	const run: Run = { code: -1, sleeps, spawnTimes, dockerCalls, elapsed: () => time - start };
	let script: Script = nothing;
	const base = world.runtime;
	const runtime: RuntimePorts = {
		...base,
		clock: {
			...base.clock,
			now: () => new Date(time),
			nowText: () => new Date(time).toISOString(),
			sleep: async (milliseconds) => {
				if (sleeps.length >= MAX_TICKS) throw new Error("the supervisor did not end");
				sleeps.push(milliseconds);
				await base.clock.sleep(milliseconds);
				time += milliseconds;
				await script(sleeps.length, run, deps);
			},
		},
		process: {
			...base.process,
			spawnDetached: async (...parameters) => { spawnTimes.push(time - start); return await base.process.spawnDetached(...parameters); },
			run: async (command, args, options) => {
				// The owner's notice of a give-up / recovery (factory/deploy/provision.ts): recorded with its time, answered from `provisionExit`.
				if (command === "node" && String(args[0]).endsWith("/deploy/provision.ts") && String(args[1]).startsWith("supervisor-")) {
					noticeCalls.push({ command: String(args[1]), at: time - start });
					return ok({ stdout: "{}\n", stderr: provisionExit.code === 0 ? "" : "the database is not reachable (fake)\n", exitCode: provisionExit.code });
				}
				if (command !== "docker") return await base.process.run(command, args, options);
				dockerCalls.push(args.join(" "));
				if (args[0] === "info") return ok({ stdout: deps.docker ? "27.0\n" : "", stderr: "", exitCode: deps.docker ? 0 : 1 });
				const healthy = args[args.length - 1] === POSTGRES_CONTAINER ? deps.postgres : deps.temporal;
				return ok({ stdout: healthy ? "healthy\n" : "starting\n", stderr: "", exitCode: 0 });
			},
		},
	};
	return { runtime, run, noticeCalls, provisionExit, supervise: async (next: Script = nothing): Promise<Run> => { script = next; run.code = await superviseFactory(runtime); return run; } };
};

const ready: Deps = { docker: true, postgres: true, temporal: true };

describe("starting what is missing", () => {
	test("a worker machine starts its worker at once, asks nothing of Docker, and ends by its stop file", async () => {
		const world = await installed(false);
		const { supervise } = driven(world, ready);
		const run = await supervise((tick) => { if (tick === 3) stopSupervisor(world); });
		expect(run.code).toBe(0);
		expect(world.spawned).toHaveLength(1);
		expect(world.spawned[0]).toContain("--release-dir");
		expect(run.dockerCalls).toEqual([]);
		expect(stateOf(world)).toMatchObject({ phase: "stopped", gaveUp: [], starts: { executor: 1, api: 0, control: 0 } });
	});

	test("a server machine starts the API, the Control Worker and the worker in that order, once Docker, PostgreSQL and Temporal are ready", async () => {
		const world = await installed(true);
		const { supervise } = driven(world, ready);
		const run = await supervise((tick) => { if (tick === 2) stopSupervisor(world); });
		expect(world.spawned.map((command) => command[1]?.split("/").slice(-2).join("/"))).toEqual(["api/main.ts", "control/main.ts", "worker/main.ts"]);
		expect(run.dockerCalls).toEqual(["info --format {{.ServerVersion}}", `inspect --format {{.State.Health.Status}} ${POSTGRES_CONTAINER}`, `inspect --format {{.State.Health.Status}} ${TEMPORAL_CONTAINER}`]);
	});

	test("a process that is alive is left alone, whoever started it", async () => {
		const world = await installed(false);
		await startExecutor(world.runtime);
		const { supervise } = driven(world, ready);
		await supervise((tick) => { if (tick === 6) stopSupervisor(world); });
		expect(world.spawned).toHaveLength(1);
	});
});

describe("dependencies that are late at logon", () => {
	test("nothing starts until Docker answers and the two containers are healthy; the waits double up to a bound; the state names what is missing", async () => {
		const world = await installed(true);
		const deps: Deps = { docker: false, postgres: false, temporal: false };
		const { supervise } = driven(world, deps);
		const seen: Record<number, unknown> = {};
		const run = await supervise((tick, _current, state) => {
			if (tick <= 7) expect(world.spawned).toEqual([]);
			seen[tick] = stateOf(world);
			if (tick === 3) state.docker = true;
			if (tick === 5) state.postgres = true;
			if (tick === 7) state.temporal = true;
			if (tick === 9) stopSupervisor(world);
		});
		expect(run.sleeps.slice(0, 7)).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000]);
		expect(Math.max(...run.sleeps.slice(0, 8))).toBeLessThanOrEqual(DEPENDENCY_MAX_MS);
		expect(seen[1]).toMatchObject({ phase: "waiting-dependencies", waiting: ["docker"] });
		expect(seen[4]).toMatchObject({ phase: "waiting-dependencies", waiting: ["postgres", "temporal"] });
		expect(seen[6]).toMatchObject({ phase: "waiting-dependencies", waiting: ["temporal"] });
		// Ready at tick 7: the three processes start in one pass, and the first start is the first thing that happens after the last wait.
		expect(world.spawned).toHaveLength(3);
		expect(run.spawnTimes).toEqual([0, 0, 0].map(() => 2000 + 4000 + 8000 + 16000 + 30000 * 3));
	});

	test("dependencies that never come end the supervisor with a status error after the bound, with nothing started", async () => {
		const world = await installed(true);
		const { supervise } = driven(world, { docker: false, postgres: false, temporal: false });
		const run = await supervise();
		expect(run.code).toBe(1);
		expect(world.spawned).toEqual([]);
		expect(Math.max(...run.sleeps)).toBe(DEPENDENCY_MAX_MS);
		expect(run.elapsed()).toBeGreaterThanOrEqual(DEPENDENCY_LIMIT_MS);
		expect(run.elapsed()).toBeLessThan(DEPENDENCY_LIMIT_MS + DEPENDENCY_MAX_MS);
		expect(stateOf(world)).toMatchObject({ phase: "dependencies-unavailable", waiting: ["docker"] });
	});

	test("a stop request ends the wait at once", async () => {
		const world = await installed(true);
		const { supervise } = driven(world, { docker: false, postgres: false, temporal: false });
		const run = await supervise((tick) => { if (tick === 3) stopSupervisor(world); });
		expect(run.code).toBe(0);
		expect(run.sleeps).toHaveLength(3);
		expect(world.spawned).toEqual([]);
		expect(stateOf(world)).toMatchObject({ phase: "stopped" });
	});
});

describe("a process that ends", () => {
	test("is started again after the first backoff, with a new identity", async () => {
		const world = await installed(false);
		const { supervise } = driven(world, ready);
		const run = await supervise((tick) => {
			if (tick === 2) world.table.delete(WORKER_PID);
			if (tick === 5) stopSupervisor(world);
		});
		// Started at 0; seen alive at 5 s; gone at 10 s (noticed at once); started again one base backoff later.
		expect(run.spawnTimes).toEqual([0, 10_000 + RESTART_BASE_MS]);
		expect(world.table.get(WORKER_PID)).toBeDefined();
		expect(JSON.parse(world.harness.fs.files.get(`${WORLD_ROOT}/executor.json`) as string)).toMatchObject({ pid: WORKER_PID, commit: COMMIT_A });
	});

	test("a loop of quick endings is tried CRASH_LIMIT times with growing waits, then given up on with a status error, and never started again", async () => {
		const world = await installed(false);
		const { supervise } = driven(world, ready);
		const run = await supervise(() => { world.table.delete(WORKER_PID); });
		expect(run.code).toBe(1);
		expect(world.spawned).toHaveLength(CRASH_LIMIT);
		// The look after each start finds it gone (5 s later) and waits the backoff of the failure count: 5, 10, 20, 40 s after that look.
		const gaps = run.spawnTimes.slice(1).map((time, index) => time - run.spawnTimes[index]!);
		expect(gaps).toEqual([1, 2, 3, 4].map((failures) => SUPERVISOR_POLL_MS + backoffMs(failures)));
		expect(stateOf(world)).toMatchObject({ phase: "gave-up", gaveUp: ["executor"] });
		const status = await executorStatus(world.runtime);
		expect(status).toMatchObject({ ok: true, value: { supervisor: { phase: "gave-up", gaveUp: ["executor"] } } });
	});

	test("a process that cannot even launch is counted the same way, and its reason is kept", async () => {
		const world = await installed(false);
		const { runtime } = driven(world, ready);
		const spawnTimes: number[] = [];
		let time = 0;
		const failing: RuntimePorts = {
			...runtime,
			clock: { ...runtime.clock, sleep: async (milliseconds) => { time += milliseconds; await runtime.clock.sleep(milliseconds); } },
			process: { ...runtime.process, spawnDetached: async () => { spawnTimes.push(time); return ok({ exited: true, exitCode: 2, stderr: "database unavailable" }); } },
		};
		expect(await superviseFactory(failing)).toBe(1);
		expect(spawnTimes).toHaveLength(CRASH_LIMIT);
		expect(stateOf(world)).toMatchObject({ phase: "gave-up", gaveUp: ["executor"], lastError: { executor: expect.stringContaining("database unavailable") } });
	});

	test("a process that ran for STABLE_MS starts its count again: a crash after a long run is a first failure, not the next in a loop", async () => {
		const world = await installed(false);
		const { supervise } = driven(world, ready);
		let crashedLong = false;
		const run = await supervise((_tick, current) => {
			if (world.spawned.length < CRASH_LIMIT) { world.table.delete(WORKER_PID); return; }
			// The fifth start stays up past STABLE_MS (it would be the fifth failure in a row), then ends.
			const startedAt = current.spawnTimes[CRASH_LIMIT - 1]!;
			if (!crashedLong && current.elapsed() - startedAt > STABLE_MS + 2 * SUPERVISOR_POLL_MS) { crashedLong = true; world.table.delete(WORKER_PID); }
			if (world.spawned.length > CRASH_LIMIT) stopSupervisor(world);
		});
		expect(run.code).toBe(0);
		expect(world.spawned).toHaveLength(CRASH_LIMIT + 1);
		expect(stateOf(world)).toMatchObject({ phase: "stopped", gaveUp: [] });
		// The script ends it at the first look that is more than STABLE_MS and two looks after the start; one base backoff later it is started again
		// (a failure count of 5 instead of 1 would have given up on it).
		expect(run.spawnTimes[CRASH_LIMIT]! - run.spawnTimes[CRASH_LIMIT - 1]!).toBe(STABLE_MS + 3 * SUPERVISOR_POLL_MS + RESTART_BASE_MS);
	});

	test("one process given up on does not stop the others from being kept up", async () => {
		const world = await installed(true);
		const { supervise } = driven(world, ready);
		const run = await supervise(() => {
			world.table.delete(API_PID);
			if ((stateOf(world).gaveUp as string[]).includes("api")) stopSupervisor(world);
		});
		expect(stateOf(world)).toMatchObject({ phase: "stopped", gaveUp: ["api"] });
		expect(world.table.has(CONTROL_PID)).toBe(true);
		expect(world.table.has(WORKER_PID)).toBe(true);
		expect(run.code).toBe(0);
	});

	test("backoff doubles from the base and never passes its bound", () => {
		expect([1, 2, 3, 4, 5, 6, 7, 20].map(backoffMs)).toEqual([5000, 10_000, 20_000, 40_000, RESTART_MAX_MS, RESTART_MAX_MS, RESTART_MAX_MS, RESTART_MAX_MS]);
	});
});

let seen = 0;
describe("the owner is told when the supervisor gives up", () => {
	beforeEach(() => { seen = 0; });

	test("once, when a process is given up on, however long the supervisor keeps looking afterwards", async () => {
		const world = await installed(true);
		const { supervise, noticeCalls } = driven(world, ready);
		await supervise((tick) => {
			world.table.delete(API_PID);
			if ((stateOf(world).gaveUp as string[]).includes("api") && tick > 0) { if (noticeCalls.length > 0 && ++seen > 60) stopSupervisor(world); }
		});
		expect(noticeCalls.filter((call) => call.command === "supervisor-gave-up")).toHaveLength(1);
	});

	test("when every process is given up on, the notice is sent before the supervisor ends", async () => {
		const world = await installed(true);
		const { supervise, noticeCalls } = driven(world, ready);
		const run = await supervise(() => { for (const pid of [API_PID, CONTROL_PID, WORKER_PID]) world.table.delete(pid); });
		expect(run.code).toBe(1);
		// The first look clears what an earlier supervisor may have left; the give-up then opens the notice, once.
		expect(noticeCalls.map((call) => call.command)).toEqual(["supervisor-recovered", "supervisor-gave-up"]);
	});

	test("a database that does not answer is asked again with a growing pause, and the notice is sent once, when it answers", async () => {
		const world = await installed(true);
		const { supervise, noticeCalls, provisionExit } = driven(world, ready);
		provisionExit.code = 3;
		const gaveUpCalls = () => noticeCalls.filter((call) => call.command === "supervisor-gave-up");
		await supervise(() => {
			world.table.delete(API_PID);
			if (gaveUpCalls().length === 4) provisionExit.code = 0;
			if (gaveUpCalls().length >= 5 && ++seen > 60) stopSupervisor(world);
		});
		const calls = gaveUpCalls();
		const gaps = calls.slice(1).map((call, index) => call.at - calls[index]!.at);
		expect(calls).toHaveLength(5);
		expect(gaps[gaps.length - 1]!).toBeGreaterThan(gaps[0]!);
		expect(Math.max(...gaps)).toBeLessThanOrEqual(DEPENDENCY_MAX_MS + SUPERVISOR_POLL_MS);
	});

	test("a supervisor that finds nothing given up clears the notice of an earlier give-up, once", async () => {
		const world = await installed(true);
		const { supervise, noticeCalls } = driven(world, ready);
		await supervise((tick) => { if (tick === 40) stopSupervisor(world); });
		expect(noticeCalls.map((call) => call.command)).toEqual(["supervisor-recovered"]);
	});

	test("a machine without the database says nothing", async () => {
		const world = await installed(false);
		const { supervise, noticeCalls } = driven(world, ready);
		await supervise((tick) => { if (tick === 40) stopSupervisor(world); });
		expect(noticeCalls).toEqual([]);
	});
});

describe("a process stopped on purpose", () => {
	test("is not started again, however long the supervisor looks, and it is not counted as a crash", async () => {
		const world = await installed(false);
		const { supervise } = driven(world, ready);
		const run = await supervise((tick) => {
			if (tick === 2) { world.harness.fs.seed(`${WORLD_ROOT}/executor.stop`, "stop\n"); world.table.delete(WORKER_PID); }
			if (tick === 40) stopSupervisor(world);
		});
		expect(run.code).toBe(0);
		expect(world.spawned).toHaveLength(1);
		expect(stateOf(world)).toMatchObject({ gaveUp: [], starts: { executor: 1 } });
		expect(stateOf(world).lastError).toEqual({});
	});

	test("a stop that comes while the supervisor waits for the dependencies is respected when they arrive", async () => {
		const world = await installed(true);
		const deps: Deps = { docker: false, postgres: false, temporal: false };
		const { supervise } = driven(world, deps);
		const run = await supervise((tick, _current, state) => {
			if (tick === 2) for (const name of ["api", "control", "executor"]) world.harness.fs.seed(`${WORLD_ROOT}/${name}.stop`, "stop\n");
			if (tick === 3) { state.docker = true; state.postgres = true; state.temporal = true; }
			if (tick === 6) stopSupervisor(world);
		});
		expect(run.code).toBe(0);
		expect(world.spawned).toEqual([]);
	});

	test("`raf factory stop` ends the supervisor first: nothing it stops is started again, and a running agent is left alone", async () => {
		const world = await installed(false);
		world.setSupervisorHonoursStop(false);
		const turn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
		const started = await startFactory(world.runtime);
		expect(started).toMatchObject({ ok: true, value: { supervisor: { started: true, pid: SUPERVISOR_PID } } });
		world.addAgent("run-1");
		// The supervisor runs beside `stop`; its sleep and the stop's wait both give the other a turn, as two processes would.
		let time = 0;
		const supervisorRuntime: RuntimePorts = { ...world.runtime, clock: { ...world.runtime.clock, now: () => new Date(time), sleep: async (milliseconds) => { time += milliseconds; await turn(); } } };
		const loop = superviseFactory(supervisorRuntime).then((code) => { world.table.delete(SUPERVISOR_PID); return code; });
		for (let index = 0; index < 5; index += 1) await turn();
		const stopRuntime: RuntimePorts = { ...world.runtime, clock: { ...world.runtime.clock, sleep: async (milliseconds) => { await world.runtime.clock.sleep(milliseconds); await turn(); } } };
		const result = await stopExecutor(stopRuntime, false, nothing);
		expect(result).toMatchObject({ ok: true, value: { wasRunning: true, stopped: true, agentsLeft: 1, agentsKilled: 0, supervisor: { wasRunning: true, stopped: true } } });
		expect(await loop).toBe(0);
		// One executor and the supervisor were spawned by the start; the loop started nothing after the stop.
		expect(world.spawned).toHaveLength(2);
		expect(world.table.has(WORKER_PID)).toBe(false);
		expect(world.table.has(AGENT_PID)).toBe(true);
		expect(world.killed).toEqual([]);
		expect(world.harness.fs.files.has(`${WORLD_ROOT}/supervisor.json`)).toBe(false);
		expect(world.harness.fs.files.has(`${WORLD_ROOT}/supervisor.stop`)).toBe(false);
	});
});

describe("raf factory start", () => {
	test("leaves one supervisor running, with its own identity, however often it is run", async () => {
		const world = await installed(false);
		const first = await startFactory(world.runtime);
		expect(first).toMatchObject({ ok: true, value: { started: true, supervisor: { started: true, running: true, pid: SUPERVISOR_PID } } });
		expect(world.spawned.filter((command) => command[3] === "supervise")).toEqual([[world.runtime.executablePath, "/repo/src/cli.ts", "factory", "supervise"]]);
		expect(JSON.parse(world.harness.fs.files.get(`${WORLD_ROOT}/supervisor.json`) as string)).toMatchObject({ pid: SUPERVISOR_PID, pidCreated: "supervisor-created-1", commit: COMMIT_A });
		const again = await startFactory(world.runtime);
		expect(again).toMatchObject({ ok: true, value: { started: false, supervisor: { started: false, running: true, pid: SUPERVISOR_PID } } });
		expect(world.spawned.filter((command) => command[3] === "supervise")).toHaveLength(1);
	});

	test("a process that fails to launch (Docker not up at logon) is still reported, and the supervisor is left running to retry it", async () => {
		const world = await installed(false);
		const real = world.runtime.process.spawnDetached;
		const runtime: RuntimePorts = { ...world.runtime, process: { ...world.runtime.process, spawnDetached: async (command, ...rest) => (command[1]?.endsWith("worker/main.ts") ? ok({ exited: true, exitCode: 1, stderr: "no database" }) : await real(command, ...rest)) } };
		const result = await startFactory(runtime);
		expect(result).toMatchObject({ ok: false, error: { code: "factory-launch" } });
		expect(!result.ok && result.error.message).toContain("no database");
		expect(!result.ok && result.error.message).toContain("tries again");
		expect(world.table.has(SUPERVISOR_PID)).toBe(true);
	});

	test("a start that is refused (nothing installed, a corrupt release, a bad server file) starts no supervisor", async () => {
		const bare = createFactoryWorld();
		expect(await startFactory(bare.runtime)).toMatchObject({ ok: false, error: { code: "factory-not-installed" } });
		const corrupt = await installed(false);
		corrupt.harness.fs.seed(`${WORLD_ROOT}/releases/${COMMIT_A}/factory/index.ts`, "tampered\n");
		expect(await startFactory(corrupt.runtime)).toMatchObject({ ok: false, error: { code: "factory-corrupt" } });
		const invalid = await installed(false);
		invalid.makeServer({ secretsDir: "relative" });
		expect(await startFactory(invalid.runtime)).toMatchObject({ ok: false, error: { code: "factory-launch" } });
		for (const world of [bare, corrupt, invalid]) expect(world.spawned).toEqual([]);
	});

	test("a supervisor that cannot start does not undo the processes that are up", async () => {
		const world = await installed(false);
		const real = world.runtime.process.spawnDetached;
		const runtime: RuntimePorts = { ...world.runtime, process: { ...world.runtime.process, spawnDetached: async (command, ...rest) => (command[3] === "supervise" ? ok({ exited: true, exitCode: 1, stderr: "bun missing" }) : await real(command, ...rest)) } };
		const result = await startFactory(runtime);
		expect(result).toMatchObject({ ok: false, error: { code: "factory-launch" } });
		expect(world.table.has(WORKER_PID)).toBe(true);
		expect(await ensureSupervisor(world.runtime)).toMatchObject({ ok: true, value: { started: true } });
	});

	test("status says when the supervisor was lost (not running, not ended on purpose)", async () => {
		const world = await installed(false);
		await startFactory(world.runtime);
		world.harness.fs.seed(STATE_FILE, `${JSON.stringify({ phase: "running", waiting: [], gaveUp: [] })}\n`);
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { supervisor: { running: true, phase: "running" } } });
		world.table.delete(SUPERVISOR_PID);
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { supervisor: { running: false, phase: "lost" } } });
	});
});
