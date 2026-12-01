import { describe, expect, test } from "bun:test";

import type { ProgressEvent } from "../src/output.js";

import { runCli } from "../src/cli.js";
import { FACTORY_ACTIONS, FACTORY_FLAGS } from "../src/commands/factory.js";
import { AUTOSTART_TASK_NAME, AUTOSTART_UNIT_NAME } from "../src/factory-autostart.js";
import { AGENT_PID, COMMIT_A, COMMIT_B, createFactoryWorld, SUPERVISOR_PID, WORKER_PID, WORLD_HOME, WORLD_ROOT, WORLD_STATE_PATH } from "./fakes/factory-world.js";
import type { FactoryWorld } from "./fakes/factory-world.js";

type Run = { code: number; lines: unknown[]; progress: ProgressEvent[] };

const run = async (world: FactoryWorld, args: string[]): Promise<Run> => {
	const lines: unknown[] = [];
	const progress: ProgressEvent[] = [];
	const code = await runCli(args, (line) => lines.push(JSON.parse(line)), world.runtime, undefined, (event) => progress.push(event));
	return { code, lines, progress };
};

const usageOf = (result: Run): string => {
	expect(result.code).not.toBe(0);
	const line = result.lines[0] as { error: { code: string; message: string } };
	expect(line.error.code).toBe("usage");
	return line.error.message;
};

describe("parser and usage", () => {
	test("every action and its own flags parse; a wrong, unknown or repeated flag is a usage error", async () => {
		const world = createFactoryWorld();
		const rejected: string[][] = [
			["factory"],
			["factory", "status", "--bogus"],
			["factory", "start", "--kill-agents"],
			["factory", "stop", "--rollback"],
			["factory", "install", "--kill-agents"],
			["factory", "install", "--rollback", "--rollback"],
			["factory", "diagnose", "extra"],
		];
		for (const args of rejected) {
			const message = usageOf(await run(world, args));
			expect(message).toContain("raf factory install");
		}
		expect(world.harness.fs.operations).toEqual([]);
		for (const action of FACTORY_ACTIONS) {
			// `machine` is the one action with a positional argument (`machine add <name>`).
			// `owner token` takes a positional argument too.
			const positional = action === "machine" ? ["add", "laptop"] : action === "owner" ? ["token"] : FACTORY_FLAGS[action].slice(0, 1);
			const result = await run(world, ["factory", action, ...positional]);
			expect(JSON.stringify(result.lines[0])).not.toContain("\"code\":\"usage\"");
		}
	});

	test("`factory registry` keeps its own parser", async () => {
		const world = createFactoryWorld();
		const message = usageOf(await run(world, ["factory", "registry"]));
		expect(message).toContain("registry");
		expect(message).not.toContain("raf factory install");
	});

	test("the usage message is in the language of the runtime", async () => {
		const world = createFactoryWorld();
		const english = usageOf(await run(world, ["factory"]));
		const russian = usageOf(await run({ ...world, runtime: { ...world.runtime, language: "ru" } }, ["factory"]));
		expect(russian).not.toBe(english);
		expect(russian).toContain("raf factory install");
	});

	test("help lists every command", async () => {
		const world = createFactoryWorld();
		const text = JSON.stringify((await run(world, ["help"])).lines);
		for (const action of FACTORY_ACTIONS) expect(text).toContain(`raf factory ${action}`);
	});
});

describe("install", () => {
	test("installs the release and turns the autostart on by default", async () => {
		const world = createFactoryWorld("windows");
		const result = await run(world, ["factory", "install"]);
		expect(result.code).toBe(0);
		expect(result.lines[0]).toMatchObject({ rolledBack: false, autostart: "enabled", commit: COMMIT_A });
		expect(world.tasks.has(AUTOSTART_TASK_NAME)).toBe(true);
	});

	test("--no-autostart installs the release and registers nothing", async () => {
		const world = createFactoryWorld("windows");
		const result = await run(world, ["factory", "install", "--no-autostart"]);
		expect(result.lines[0]).toMatchObject({ autostart: "disabled", commit: COMMIT_A });
		expect(world.tasks.size).toBe(0);
		expect(world.calls.some((call) => call.startsWith("schtasks /Create"))).toBe(false);
	});

	test("a Linux install writes the systemd user unit and enables it", async () => {
		const world = createFactoryWorld("linux");
		await run(world, ["factory", "install"]);
		expect(world.units.has(AUTOSTART_UNIT_NAME)).toBe(true);
	});

	test("a second install is idempotent and --rollback goes back to the previous release without touching the autostart", async () => {
		const world = createFactoryWorld("windows");
		await run(world, ["factory", "install"]);
		world.setHead(COMMIT_B);
		await run(world, ["factory", "install"]);
		const taskCalls = world.calls.filter((call) => call.startsWith("schtasks")).length;
		const rolled = await run(world, ["factory", "install", "--rollback"]);
		expect(rolled.lines[0]).toMatchObject({ rolledBack: true, commit: COMMIT_A, previous: COMMIT_B });
		expect(world.calls.filter((call) => call.startsWith("schtasks")).length).toBe(taskCalls);
		expect(world.tasks.has(AUTOSTART_TASK_NAME)).toBe(true);
	});

	test("--rollback with nothing to go back to fails with its own code", async () => {
		const world = createFactoryWorld();
		await run(world, ["factory", "install"]);
		const result = await run(world, ["factory", "install", "--rollback"]);
		expect(result.code).not.toBe(0);
		expect(result.lines[0]).toMatchObject({ error: { code: "factory-no-previous" } });
	});

	test("a failing autostart is the command's failure", async () => {
		const world = createFactoryWorld("windows");
		const failing = { ...world.runtime, process: { ...world.runtime.process, run: async (command: string, args: readonly string[], options?: Parameters<typeof world.runtime.process.run>[2]) => command === "schtasks" ? { ok: true as const, value: { stdout: "", stderr: "denied", exitCode: 1 } } : await world.runtime.process.run(command, args, options) } };
		const result = await run({ ...world, runtime: failing }, ["factory", "install"]);
		expect(result.lines[0]).toMatchObject({ error: { code: "factory-autostart" } });
	});
});

describe("start, stop, status, diagnose through the CLI", () => {
	test("start, status and stop walk the executor through its life", async () => {
		const world = createFactoryWorld();
		await run(world, ["factory", "install"]);
		expect((await run(world, ["factory", "start"])).lines[0]).toEqual({ started: true, running: true, pid: WORKER_PID, commit: COMMIT_A, supervisor: { started: true, running: true, pid: SUPERVISOR_PID } });
		expect((await run(world, ["factory", "status"])).lines[0]).toMatchObject({ role: "worker", executor: { running: true, pid: WORKER_PID }, supervisor: { running: true, pid: SUPERVISOR_PID }, release: { commit: COMMIT_A, intact: true }, autostart: "enabled", executions: 0 });
		expect((await run(world, ["factory", "stop"])).lines[0]).toEqual({ wasRunning: true, stopped: true, agentsLeft: 0, agentsKilled: 0, supervisor: { wasRunning: true, stopped: true } });
		expect((await run(world, ["factory", "status"])).lines[0]).toMatchObject({ executor: { running: false } });
	});

	test("stop leaves a running agent alone; --kill-agents prints the agents first and then kills them", async () => {
		const world = createFactoryWorld();
		await run(world, ["factory", "install"]);
		await run(world, ["factory", "start"]);
		world.addAgent("run-1");
		const plain = await run(world, ["factory", "stop"]);
		expect(plain.lines[0]).toMatchObject({ agentsLeft: 1, agentsKilled: 0 });
		expect(world.table.has(AGENT_PID)).toBe(true);
		expect(plain.progress).toEqual([]);

		await run(world, ["factory", "start"]);
		const killing = await run(world, ["factory", "stop", "--kill-agents"]);
		expect(killing.progress).toEqual([{ code: "factory-killing", data: { agents: [{ pid: AGENT_PID }] } }]);
		expect(killing.lines[0]).toMatchObject({ agentsLeft: 0, agentsKilled: 1 });
		expect(world.killed).toEqual([AGENT_PID]);
	});

	test("start without an install is a failure with its own code", async () => {
		const world = createFactoryWorld();
		const result = await run(world, ["factory", "start"]);
		expect(result.code).not.toBe(0);
		expect(result.lines[0]).toMatchObject({ error: { code: "factory-not-installed" } });
	});

	test("diagnose saves its report under the factory folder", async () => {
		const world = createFactoryWorld();
		const result = await run(world, ["factory", "diagnose"]);
		const value = result.lines[0] as { ok: boolean; report: string };
		expect(value.ok).toBe(true);
		expect(value.report.startsWith(`${WORLD_ROOT}/reports/`)).toBe(true);
		expect(world.harness.fs.files.has(value.report)).toBe(true);
	});
});

describe("plain Rig stays independent of the factory", () => {
	test("the factory commands never write state.json or take rig.lock, and work in its own folder only", async () => {
		const world = createFactoryWorld("windows");
		const before = world.harness.fs.files.get(WORLD_STATE_PATH);
		world.harness.fs.operations.length = 0;
		await run(world, ["factory", "install"]);
		await run(world, ["factory", "start"]);
		world.addAgent("run-1");
		await run(world, ["factory", "stop", "--kill-agents"]);
		await run(world, ["factory", "status"]);
		await run(world, ["factory", "diagnose"]);
		await run(world, ["factory", "install", "--no-autostart"]);
		expect(world.harness.fs.files.get(WORLD_STATE_PATH)).toBe(before);
		const touched = world.harness.fs.operations.join("\n");
		expect(touched).not.toContain("rig.lock");
		expect(touched).not.toContain("state.json");
		const outside = [...world.harness.fs.files.keys()].filter((path) => path.startsWith(`${WORLD_HOME}/`) && !path.startsWith(`${WORLD_ROOT}/`) && path !== WORLD_STATE_PATH);
		expect(outside).toEqual([]);
	});

	test("plain commands do not need the factory: help and language answer without any factory folder", async () => {
		const world = createFactoryWorld("linux", { source: false });
		const result = await run(world, ["help"]);
		expect(result.code).toBe(0);
		expect(world.harness.fs.files.has(`${WORLD_ROOT}/current.json`)).toBe(false);
	});
});
