import { describe, expect, test } from "bun:test";

import { runCli } from "../src/cli.js";
import { executorStatus, startExecutor } from "../src/factory-executor.js";
import { parseServerConfig, readServerConfig } from "../src/factory-server.js";
import { layoutOf } from "../src/factory-release.js";
import { API_PID, COMMIT_A, CONTROL_PID, createFactoryWorld, SECRETS_DIR, WORKER_PID, WORLD_ROOT } from "./fakes/factory-world.js";
import type { FactoryWorld } from "./fakes/factory-world.js";

// `raf factory install --server` writes `<factory root>/server.json` itself; every case uses a world with a temp-like home in memory.
type Outcome = { code: number; value: Record<string, unknown> };

const run = async (world: FactoryWorld, args: string[]): Promise<Outcome> => {
	const lines: string[] = [];
	const code = await runCli(["factory", ...args], (line) => lines.push(line), world.runtime);
	return { code, value: JSON.parse(lines[0] ?? "{}") as Record<string, unknown> };
};

const serverFile = (world: FactoryWorld): string | undefined => world.harness.fs.files.get(`${WORLD_ROOT}/server.json`);
const installedFiles = (world: FactoryWorld): boolean => world.harness.fs.files.has(`${WORLD_ROOT}/current.json`);

describe("marking the machine as the server", () => {
	test("--server writes server.json with the secrets folder and the settings, in a form the start accepts", async () => {
		const world = createFactoryWorld();
		const outcome = await run(world, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--env", "AF_PG_PORT=55433", "--env", "AF_API_PORT=8788"]);
		expect(outcome.code).toBe(0);
		expect(outcome.value).toMatchObject({ commit: COMMIT_A, role: "server", server: "written" });
		expect(JSON.parse(serverFile(world) as string)).toEqual({ secretsDir: SECRETS_DIR, env: { AF_PG_PORT: "55433", AF_API_PORT: "8788" } });
		expect(await readServerConfig(world.runtime, layoutOf(world.runtime))).toEqual({ kind: "ok", config: { secretsDir: SECRETS_DIR, env: { AF_PG_PORT: "55433", AF_API_PORT: "8788" } } });
		// Nothing was written by hand: the machine starts the three processes with the settings the installer wrote.
		await startExecutor(world.runtime);
		expect(world.spawnedEnvironment).toEqual([
			{ AF_PG_PORT: "55433", AF_API_PORT: "8788", AF_SECRETS_DIR: SECRETS_DIR },
			{ AF_PG_PORT: "55433", AF_API_PORT: "8788", AF_SECRETS_DIR: SECRETS_DIR },
			undefined,
		]);
		expect([...world.table.keys()].sort()).toEqual([API_PID, CONTROL_PID, WORKER_PID].sort());
	});

	test("without settings the file holds the secrets folder only", async () => {
		const world = createFactoryWorld();
		await run(world, ["install", "--server", "--secrets-dir", SECRETS_DIR]);
		expect(JSON.parse(serverFile(world) as string)).toEqual({ secretsDir: SECRETS_DIR });
	});

	test("status shows the role: worker without the file, server with it, invalid with a refused one", async () => {
		const world = createFactoryWorld();
		await run(world, ["install"]);
		expect((await run(world, ["status"])).value).toMatchObject({ role: "worker" });
		await run(world, ["install", "--server", "--secrets-dir", SECRETS_DIR]);
		expect((await run(world, ["status"])).value).toMatchObject({ role: "server" });
		world.harness.fs.seed(`${WORLD_ROOT}/server.json`, "{not json");
		expect((await run(world, ["status"])).value).toMatchObject({ role: "invalid", server: { problem: "json" } });
	});

	test("--server on an install that already exists upgrades it: no new release, the mark is added, the autostart is as before", async () => {
		const world = createFactoryWorld("windows");
		await run(world, ["install"]);
		const outcome = await run(world, ["install", "--server", "--secrets-dir", SECRETS_DIR]);
		expect(outcome.value).toMatchObject({ commit: COMMIT_A, changed: false, role: "server", server: "written", autostart: "enabled" });
		expect(await executorStatus(world.runtime)).toMatchObject({ ok: true, value: { role: "server" } });
	});

	test("--server again keeps the secrets folder and the settings it is not given, and replaces the settings it is given", async () => {
		const world = createFactoryWorld();
		await run(world, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--env", "AF_PG_PORT=55433"]);
		const kept = await run(world, ["install", "--server"]);
		expect(kept.value).toMatchObject({ server: "unchanged" });
		expect(JSON.parse(serverFile(world) as string)).toEqual({ secretsDir: SECRETS_DIR, env: { AF_PG_PORT: "55433" } });
		const replaced = await run(world, ["install", "--server", "--env", "AF_API_PORT=9000"]);
		expect(replaced.value).toMatchObject({ server: "written" });
		expect(JSON.parse(serverFile(world) as string)).toEqual({ secretsDir: SECRETS_DIR, env: { AF_API_PORT: "9000" } });
		const moved = await run(world, ["install", "--server", "--secrets-dir", "/home/test/other-secrets"]);
		expect(moved.value).toMatchObject({ server: "written" });
		expect(JSON.parse(serverFile(world) as string)).toEqual({ secretsDir: "/home/test/other-secrets", env: { AF_API_PORT: "9000" } });
	});

	test("--no-server removes the mark; a machine without it says so and stays a worker", async () => {
		const world = createFactoryWorld();
		await run(world, ["install", "--server", "--secrets-dir", SECRETS_DIR]);
		expect((await run(world, ["install", "--no-server"])).value).toMatchObject({ role: "worker", server: "removed" });
		expect(serverFile(world)).toBeUndefined();
		expect((await run(world, ["install", "--no-server"])).value).toMatchObject({ role: "worker", server: "absent" });
		expect((await run(world, ["status"])).value).toMatchObject({ role: "worker" });
	});

	test("an install with no server flag leaves a file that is there alone", async () => {
		const world = createFactoryWorld();
		world.makeServer();
		const before = serverFile(world);
		const outcome = await run(world, ["install"]);
		expect(outcome.value).not.toHaveProperty("server");
		expect(serverFile(world)).toBe(before);
	});
});

describe("what the installer refuses", () => {
	// The same validation as the start: every refusal names the field and the rule, and nothing is installed or written.
	const refused: [string, string[], string][] = [
		["no secrets folder", ["--server"], "secretsDir:absolute-path"],
		["a relative secrets folder", ["--server", "--secrets-dir", "secrets"], "secretsDir:absolute-path"],
		["a name that carries a secret", ["--server", "--secrets-dir", SECRETS_DIR, "--env", "AF_PG_PASSWORD=x"], "env.AF_PG_PASSWORD:secret"],
		["a name that is not an AF_ setting", ["--server", "--secrets-dir", SECRETS_DIR, "--env", "PATH=/bin"], "env.PATH:name"],
		["the factory root", ["--server", "--secrets-dir", SECRETS_DIR, "--env", "AF_FACTORY_ROOT=/x"], "env.AF_FACTORY_ROOT:name"],
		["an empty value", ["--server", "--secrets-dir", SECRETS_DIR, "--env", "AF_PG_PORT="], "env.AF_PG_PORT:value"],
	];
	for (const [name, args, problem] of refused) {
		test(name, async () => {
			const world = createFactoryWorld();
			const outcome = await run(world, ["install", ...args]);
			expect(outcome.code).not.toBe(0);
			expect(outcome.value).toMatchObject({ error: { code: "factory-server" } });
			expect(JSON.stringify(outcome.value)).toContain(problem);
			expect(serverFile(world)).toBeUndefined();
			expect(installedFiles(world)).toBe(false);
			expect(world.calls).toEqual([]);
		});
	}

	test("a refused mark leaves an existing one and the install alone", async () => {
		const world = createFactoryWorld();
		await run(world, ["install", "--server", "--secrets-dir", SECRETS_DIR]);
		const before = serverFile(world);
		world.setHead("c".repeat(40));
		const outcome = await run(world, ["install", "--server", "--env", "AF_X_PASSWORD=1"]);
		expect(outcome.value).toMatchObject({ error: { code: "factory-server" } });
		expect(serverFile(world)).toBe(before);
		expect(world.harness.fs.files.get(`${WORLD_ROOT}/current.json`)).toContain(COMMIT_A);
	});

	test("a failed install writes no mark", async () => {
		const world = createFactoryWorld();
		world.setNpmFails(true);
		const outcome = await run(world, ["install", "--server", "--secrets-dir", SECRETS_DIR]);
		expect(outcome.value).toMatchObject({ error: { code: "factory-install" } });
		expect(serverFile(world)).toBeUndefined();
	});

	test("combinations that make no sense are usage errors", async () => {
		const world = createFactoryWorld();
		const usage: string[][] = [
			["install", "--server", "--no-server"],
			["install", "--secrets-dir", SECRETS_DIR],
			["install", "--env", "AF_PG_PORT=1"],
			["install", "--rollback", "--server", "--secrets-dir", SECRETS_DIR],
			["install", "--rollback", "--no-server"],
			["install", "--server", "--secrets-dir"],
			["install", "--server", "--secrets-dir", "--env", "AF_PG_PORT=1"],
			["install", "--server", "--secrets-dir", SECRETS_DIR, "--env", "AF_PG_PORT"],
			["install", "--server", "--server", "--secrets-dir", SECRETS_DIR],
			["install", "--server", "--secrets-dir", SECRETS_DIR, "--secrets-dir", SECRETS_DIR],
			["start", "--server"],
			["status", "--env", "AF_X=1"],
		];
		for (const args of usage) {
			const outcome = await run(world, args);
			expect(outcome.value, args.join(" ")).toMatchObject({ error: { code: "usage" } });
		}
		expect(world.harness.fs.operations).toEqual([]);
	});

	test("the server parser itself still decides what is valid", () => {
		expect(parseServerConfig(JSON.stringify({ secretsDir: SECRETS_DIR, env: { AF_PG_PORT: "1" } })).kind).toBe("ok");
	});
});
