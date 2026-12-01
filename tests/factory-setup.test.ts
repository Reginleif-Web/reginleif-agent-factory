import { describe, expect, test } from "bun:test";

import type { ProcessOptions, RuntimePorts } from "../src/ports.js";
import type { ProgressEvent } from "../src/output.js";

import { runCli } from "../src/cli.js";
import { installRelease, layoutOf, releaseDirOf } from "../src/factory-release.js";
import { DEPENDENCY_LIMIT_MS, POSTGRES_CONTAINER, superviseFactory, SUPERVISOR_POLL_MS, TEMPORAL_CONTAINER } from "../src/factory-supervisor.js";
import { PROGRESS_CODE_SECRET_IN_ARGUMENTS } from "../src/output.js";
import { ok } from "../src/result.js";
import { ENTER_KEY } from "./fakes/memory-runtime.js";
import { COMMIT_A, createFactoryWorld, SECRETS_DIR, WORLD_ROOT } from "./fakes/factory-world.js";
import type { FactoryWorld } from "./fakes/factory-world.js";

// Owner's decisions of 1 Dec on the install: the join code is a secret and never has to be an argument, the owner's name is asked, and a setup
// the database was not up for is finished by the supervisor. The release's scripts are scripted here (their own logic is proved on a real
// database in factory/tests/machine-join.test.ts); what is checked is what Rig does with them: what it asks the person, which flags it passes,
// when it tries again, and that no secret ends up in an argument, an environment, a log or a file of Rig.
const OWNER_TOKEN = "afk_0123456789ab_OWNERSECRETOWNERSECRETOWNERSECRET0123";
const JOIN_CODE = "afj_JOINCODEJOINCODEJOINCODEJOINCODE0123";
const OWNER_CREDENTIAL = "owner-token-pending";
const PENDING_FILE = `${WORLD_ROOT}/setup-pending.json`;
const FLAG_FILE = `${WORLD_ROOT}/owner-token.pending`;
const STATE_FILE = `${WORLD_ROOT}/supervisor-report.json`;
const provisionPath = `${releaseDirOf(layoutOf(createFactoryWorld().runtime), COMMIT_A)}/factory/deploy/provision.ts`;

type Call = { script: "provision" | "join"; args: readonly string[]; options: ProcessOptions | undefined };
// What the scripted release knows: whether the database answers, whether an owner exists, the credential store (the vault), and the faults a test injects.
type Machine = {
	db: boolean;
	ownerExists: boolean;
	vault: Map<string, string>;
	refuse: string | null;
	takeExit: number | null;
	calls: Call[];
	joinStdin: string[];
	// The exit status of each `server` call, in order.
	statuses: number[];
};
const newMachine = (): Machine => ({ db: false, ownerExists: false, vault: new Map(), refuse: null, takeExit: null, calls: [], joinStdin: [], statuses: [] });

const out = (value: unknown) => ok({ stdout: `${JSON.stringify(value)}\n`, stderr: "", exitCode: 0 });
const exit = (exitCode: number, stderr = "") => ok({ stdout: "", stderr, exitCode });

const scripted = (world: FactoryWorld, machine: Machine): RuntimePorts => ({
	...world.runtime,
	process: {
		...world.runtime.process,
		run: async (command, args, options) => {
			const script = String(args[0] ?? "");
			if (command === "node" && script.endsWith("/deploy/join.ts")) {
				machine.calls.push({ script: "join", args, options });
				machine.joinStdin.push(options?.input ?? "");
				return out({ joined: true, alreadyJoined: false, workerId: "w2", status: "online", certificateId: null });
			}
			if (command !== "node" || !script.endsWith("/deploy/provision.ts")) return await world.runtime.process.run(command, args, options);
			machine.calls.push({ script: "provision", args, options });
			const sub = args[1];
			if (sub === "owner-exists") return machine.db ? out({ exists: machine.ownerExists }) : exit(3, "the database is not reachable or not set up\n");
			if (sub === "owner-token-take") {
				if (machine.takeExit !== null) return exit(machine.takeExit, "the store is locked\n");
				const token = machine.vault.get(OWNER_CREDENTIAL);
				if (token === undefined) return exit(5, "no owner token is kept\n");
				machine.vault.delete(OWNER_CREDENTIAL);
				return out({ token });
			}
			if (sub !== "server") return exit(2, "unknown command\n");
			if (!machine.db) { machine.statuses.push(3); return exit(3, "the database is not reachable or not set up\n"); }
			if (machine.refuse !== null) { machine.statuses.push(4); return exit(4, `refused: ${machine.refuse}\n`); }
			machine.statuses.push(0);
			// What the real script does (factory/deploy/provision.ts): a new owner's token is printed, or with --keep-owner-token kept in the
			// store with the marker written first.
			const keep = args.includes("--keep-owner-token");
			const created = !machine.ownerExists;
			machine.ownerExists = true;
			if (created && keep) {
				world.harness.fs.seed(FLAG_FILE, "1\n");
				machine.vault.set(OWNER_CREDENTIAL, OWNER_TOKEN);
			}
			return out({ owner: { id: "o1", name: args[args.length - (keep ? 2 : 1)], created, token: created && !keep ? OWNER_TOKEN : null, tokenKept: created && keep }, worker: { id: "w1", name: "server", created, tokenStored: true, certificateId: null } });
		},
	},
});

type Outcome = { code: number; lines: string[]; value: Record<string, unknown>; progress: ProgressEvent[] };
const run = async (runtime: RuntimePorts, args: string[]): Promise<Outcome> => {
	const lines: string[] = [];
	const progress: ProgressEvent[] = [];
	const code = await runCli(["factory", ...args], (line) => lines.push(line), runtime, undefined, (event) => progress.push(event));
	return { code, lines, value: JSON.parse(lines[0] ?? "{}") as Record<string, unknown>, progress };
};

const server = (machine: Machine = newMachine()) => {
	const world = createFactoryWorld();
	return { world, machine, runtime: scripted(world, machine) };
};
const INSTALL_SERVER = ["install", "--server", "--secrets-dir", SECRETS_DIR];
const serverCalls = (machine: Machine): readonly string[][] => machine.calls.filter((call) => call.args[1] === "server").map((call) => call.args.slice(1));

// Every place a secret must not be: arguments, environment and input of every child process, every file Rig holds, and every line of output.
const holdersOf = (world: FactoryWorld, machine: Machine, secrets: string[], lines: string[] = []): string[] => {
	const holders: string[] = [];
	for (const secret of secrets) {
		for (const call of machine.calls) {
			if (call.args.some((argument) => argument.includes(secret))) holders.push(`argument of ${call.args[1] ?? call.script}`);
			if (Object.values(call.options?.environment ?? {}).some((value) => value.includes(secret))) holders.push(`environment of ${call.args[1] ?? call.script}`);
		}
		for (const [path, text] of world.harness.fs.files) if (text.includes(secret)) holders.push(path);
		if (lines.some((line) => line.includes(secret))) holders.push("output");
	}
	return holders;
};

describe("install --join does not need the code as an argument", () => {
	test("--join with no value on a terminal asks for the code hidden and hands it to the script on standard input only", async () => {
		const { world, machine, runtime } = server();
		world.harness.terminal.interactive = true;
		world.harness.terminal.answers.push(`  ${JOIN_CODE}  `);
		const outcome = await run(runtime, ["install", "--join"]);
		expect(outcome.code).toBe(0);
		expect(world.harness.terminal.asked).toHaveLength(1);
		expect(world.harness.terminal.asked[0]!.hidden).toBe(true);
		expect(machine.joinStdin).toEqual([`${JOIN_CODE}\n`]);
		expect(outcome.progress).toEqual([]);
		expect(holdersOf(world, machine, [JOIN_CODE], outcome.lines)).toEqual([]);
	});

	test("--join with no value and no terminal reads the code from standard input, and asks nobody", async () => {
		const { world, machine, runtime } = server();
		world.harness.terminal.stdinText = `\n${JOIN_CODE}\nsecond line\n`;
		const outcome = await run(runtime, ["install", "--join"]);
		expect(outcome.code).toBe(0);
		expect(world.harness.terminal.asked).toEqual([]);
		expect(machine.joinStdin).toEqual([`${JOIN_CODE}\n`]);
		expect(outcome.lines.join("\n")).not.toContain(JOIN_CODE);
	});

	test("no code anywhere (empty standard input, an empty or abandoned prompt) stops the install before anything is installed", async () => {
		for (const setup of [(world: FactoryWorld) => { world.harness.terminal.stdinText = "  \n"; }, (world: FactoryWorld) => { world.harness.terminal.interactive = true; world.harness.terminal.answers.push("  "); }, (world: FactoryWorld) => { world.harness.terminal.interactive = true; }]) {
			const { world, machine, runtime } = server();
			setup(world);
			const outcome = await run(runtime, ["install", "--join"]);
			expect(outcome.code).not.toBe(0);
			expect(outcome.value).toMatchObject({ error: { code: "factory-join" } });
			expect(machine.calls).toEqual([]);
			expect(world.harness.fs.files.has(layoutOf(runtime).current)).toBe(false);
		}
	});

	test("--join <code> still works, and warns once, without the code, that it is in the shell history", async () => {
		const { world, machine, runtime } = server();
		const outcome = await run(runtime, ["install", "--join", JOIN_CODE]);
		expect(outcome.code).toBe(0);
		expect(machine.joinStdin).toEqual([`${JOIN_CODE}\n`]);
		expect(outcome.progress.filter((event) => event.code === PROGRESS_CODE_SECRET_IN_ARGUMENTS)).toHaveLength(1);
		expect(JSON.stringify(outcome.progress)).not.toContain(JOIN_CODE);
		expect(JSON.stringify(outcome.progress)).toContain("history");
		expect(world.harness.terminal.asked).toEqual([]);
	});

	test("a code given as an argument is not asked again, and the typed one is never taken from the arguments", async () => {
		const { world, runtime } = server();
		world.harness.terminal.interactive = true;
		world.harness.terminal.answers.push("afj_TYPED");
		const outcome = await run(runtime, ["install", "--join", JOIN_CODE]);
		expect(outcome.code).toBe(0);
		expect(world.harness.terminal.asked).toEqual([]);
		expect(world.harness.terminal.answers).toEqual(["afj_TYPED"]);
	});
});

describe("install --server asks for the owner's name", () => {
	test("on a terminal, with no owner yet, it asks with the account name as the default, and passes the answer as a name that never makes a second owner", async () => {
		const { world, machine, runtime } = server(Object.assign(newMachine(), { db: true }));
		world.harness.environment.set("USERNAME", "mikhail");
		world.harness.terminal.interactive = true;
		world.harness.terminal.answers.push("Ada");
		const outcome = await run(runtime, [...INSTALL_SERVER]);
		expect(outcome.code).toBe(0);
		expect(world.harness.terminal.asked).toHaveLength(1);
		expect(world.harness.terminal.asked[0]).toMatchObject({ hidden: false, defaultValue: "mikhail" });
		expect(serverCalls(machine)).toEqual([["server", "--factory-root", WORLD_ROOT, "--default-owner-name", "Ada"]]);
		expect(outcome.value).toMatchObject({ provisioning: { status: "done", owner: { name: "Ada", created: true, token: OWNER_TOKEN } } });
	});

	test("just Enter takes the account name", async () => {
		const { world, machine, runtime } = server(Object.assign(newMachine(), { db: true }));
		world.harness.environment.set("USERNAME", "mikhail");
		world.harness.terminal.interactive = true;
		world.harness.terminal.answers.push(ENTER_KEY);
		await run(runtime, [...INSTALL_SERVER]);
		expect(serverCalls(machine)).toEqual([["server", "--factory-root", WORLD_ROOT, "--default-owner-name", "mikhail"]]);
	});

	test("a name the database would refuse is asked again, up to three times, then the install stops", async () => {
		const { world, machine, runtime } = server(Object.assign(newMachine(), { db: true }));
		world.harness.terminal.interactive = true;
		world.harness.terminal.answers.push("../x", "", "Bo");
		world.harness.environment.delete("USERNAME");
		await run(runtime, [...INSTALL_SERVER]);
		expect(world.harness.terminal.asked.map((asked) => asked.question)).toHaveLength(3);
		expect(serverCalls(machine)).toEqual([["server", "--factory-root", WORLD_ROOT, "--default-owner-name", "Bo"]]);

		const again = server(Object.assign(newMachine(), { db: true }));
		again.world.harness.terminal.interactive = true;
		again.world.harness.terminal.answers.push("../x", "../y", "../z");
		const refused = await run(again.runtime, [...INSTALL_SERVER]);
		expect(refused.value).toMatchObject({ error: { code: "factory-provision" } });
		expect(serverCalls(again.machine)).toEqual([]);
	});

	test("giving up at the prompt stops the install without a setup call", async () => {
		const { world, machine, runtime } = server(Object.assign(newMachine(), { db: true }));
		world.harness.terminal.interactive = true;
		const outcome = await run(runtime, [...INSTALL_SERVER]);
		expect(outcome.value).toMatchObject({ error: { code: "factory-provision" } });
		expect(serverCalls(machine)).toEqual([]);
	});

	test("with no terminal it takes the account name silently", async () => {
		const { world, machine, runtime } = server(Object.assign(newMachine(), { db: true }));
		world.harness.environment.set("USERNAME", "mikhail");
		const outcome = await run(runtime, [...INSTALL_SERVER]);
		expect(outcome.code).toBe(0);
		expect(world.harness.terminal.asked).toEqual([]);
		expect(serverCalls(machine)).toEqual([["server", "--factory-root", WORLD_ROOT, "--default-owner-name", "mikhail"]]);
	});

	test("a server that already has an owner keeps it and asks nothing, terminal or not", async () => {
		const { world, machine, runtime } = server(Object.assign(newMachine(), { db: true, ownerExists: true }));
		world.harness.environment.set("USERNAME", "mikhail");
		world.harness.terminal.interactive = true;
		const outcome = await run(runtime, [...INSTALL_SERVER]);
		expect(outcome.code).toBe(0);
		expect(world.harness.terminal.asked).toEqual([]);
		expect(serverCalls(machine)).toEqual([["server", "--factory-root", WORLD_ROOT, "--default-owner-name", "mikhail"]]);
		expect(outcome.value).toMatchObject({ provisioning: { owner: { created: false, token: null } } });
	});

	test("--owner-name is used as given with no question and no probe", async () => {
		const { world, machine, runtime } = server(Object.assign(newMachine(), { db: true }));
		world.harness.terminal.interactive = true;
		await run(runtime, [...INSTALL_SERVER, "--owner-name", "Ada"]);
		expect(world.harness.terminal.asked).toEqual([]);
		expect(machine.calls.map((call) => call.args[1])).toEqual(["server"]);
		expect(serverCalls(machine)).toEqual([["server", "--factory-root", WORLD_ROOT, "--owner-name", "Ada"]]);
		const bad = server(Object.assign(newMachine(), { db: true }));
		expect((await run(bad.runtime, [...INSTALL_SERVER, "--owner-name", "../x"])).value).toMatchObject({ error: { code: "factory-provision" } });
		expect(bad.machine.calls).toEqual([]);
	});

	test("with the database down the name is still asked (the server may be new), and it is kept for the supervisor", async () => {
		const { world, machine, runtime } = server();
		world.harness.environment.set("USERNAME", "mikhail");
		world.harness.terminal.interactive = true;
		world.harness.terminal.answers.push("Ada");
		const outcome = await run(runtime, [...INSTALL_SERVER, "--telegram-user-id", "4242"]);
		expect(outcome.code).toBe(0);
		expect(outcome.value).toMatchObject({ provisioning: { status: "pending", completion: "supervisor" } });
		expect(serverCalls(machine)).toEqual([]);
		expect(JSON.parse(world.harness.fs.files.get(PENDING_FILE)!)).toMatchObject({ ownerName: "Ada", ownerNameGiven: false, telegramUserId: "4242" });
	});
});

describe("a pending setup", () => {
	test("install --server with the database down stays installed and writes the setup for the supervisor; running it again with the database up does it and drops the file", async () => {
		const { world, machine, runtime } = server();
		const first = await run(runtime, [...INSTALL_SERVER, "--owner-name", "Ada"]);
		expect(first.code).toBe(0);
		expect(first.value).toMatchObject({ role: "server", provisioning: { status: "pending" } });
		expect(world.harness.fs.files.has(layoutOf(runtime).current)).toBe(true);
		expect(JSON.parse(world.harness.fs.files.get(PENDING_FILE)!)).toMatchObject({ ownerName: "Ada", ownerNameGiven: true, telegramUserId: null });
		machine.db = true;
		const second = await run(runtime, ["install", "--server", "--owner-name", "Ada"]);
		expect(second.value).toMatchObject({ provisioning: { status: "done", owner: { token: OWNER_TOKEN } } });
		expect(world.harness.fs.files.has(PENDING_FILE)).toBe(false);
	});
});

// ---- the supervisor finishes it ------------------------------------------------------------------------------------------

type Deps = { docker: boolean; postgres: boolean; temporal: boolean };
type Driven = { runtime: RuntimePorts; run: { sleeps: number[]; infoTimes: number[]; elapsed: () => number }; supervise: (script: (tick: number, deps: Deps) => void) => Promise<number> };

// The supervisor's runtime: a fake clock (`sleep` only moves it and calls the test's script) and Docker answering from `deps`.
const driven = (base: RuntimePorts, deps: Deps): Driven => {
	const start = Date.parse("2026-12-02T00:00:00.000Z");
	let time = start;
	let script: (tick: number, deps: Deps) => void = () => undefined;
	const sleeps: number[] = [];
	const infoTimes: number[] = [];
	const runtime: RuntimePorts = {
		...base,
		clock: {
			...base.clock,
			now: () => new Date(time),
			nowText: () => new Date(time).toISOString(),
			sleep: async (milliseconds) => {
				if (sleeps.length >= 5000) throw new Error("the supervisor did not end");
				sleeps.push(milliseconds);
				await base.clock.sleep(milliseconds);
				time += milliseconds;
				script(sleeps.length, deps);
			},
		},
		process: {
			...base.process,
			run: async (command, args, options) => {
				if (command !== "docker") return await base.process.run(command, args, options);
				if (args[0] === "info") { infoTimes.push(time - start); return ok({ stdout: deps.docker ? "27.0\n" : "", stderr: "", exitCode: deps.docker ? 0 : 1 }); }
				const healthy = args[args.length - 1] === POSTGRES_CONTAINER ? deps.postgres : args[args.length - 1] === TEMPORAL_CONTAINER ? deps.temporal : false;
				return ok({ stdout: healthy ? "healthy\n" : "starting\n", stderr: "", exitCode: 0 });
			},
		},
	};
	return { runtime, run: { sleeps, infoTimes, elapsed: () => time - start }, supervise: async (next) => { script = next; return await superviseFactory(runtime); } };
};

// A server machine whose three processes were stopped on purpose (stop files), so the loop is about the setup alone.
const pendingServer = async (options: { stopProcesses: boolean }) => {
	const { world, machine, runtime } = server();
	world.makeServer();
	const installed = await installRelease(runtime);
	if (!installed.ok) throw new Error(installed.error.message);
	if (options.stopProcesses) for (const name of ["executor", "api", "control"]) world.harness.fs.seed(`${WORLD_ROOT}/${name}.stop`, "stop\n");
	const marked = await run(runtime, ["install", "--owner-name", "Ada", "--server"]);
	expect(marked.value).toMatchObject({ provisioning: { status: "pending" } });
	// What the install itself asked of the scripts is not the supervisor's: the tests below count the supervisor's calls from here.
	machine.calls.length = 0;
	machine.statuses.length = 0;
	return { world, machine, runtime };
};
const stopSupervisor = (world: FactoryWorld): void => world.harness.fs.seed(`${WORLD_ROOT}/supervisor.stop`, "stop\n");
const stateOf = (world: FactoryWorld): Record<string, unknown> => JSON.parse(world.harness.fs.files.get(STATE_FILE) as string) as Record<string, unknown>;
const ready: Deps = { docker: true, postgres: true, temporal: true };

describe("the supervisor finishes a pending setup", () => {
	test("once the database is up it runs the setup with the owner token kept, drops the pending file, and the owner token is in the store only", async () => {
		const { world, machine, runtime } = await pendingServer({ stopProcesses: true });
		const deps: Deps = { docker: true, postgres: false, temporal: true };
		const { supervise, run: timing } = driven(runtime, deps);
		machine.db = false;
		await supervise((tick, current) => {
			if (tick === 4) { expect(serverCalls(machine)).toEqual([]); current.postgres = true; machine.db = true; }
			if (tick === 6) stopSupervisor(world);
		});
		expect(timing.sleeps.length).toBeLessThanOrEqual(6);
		expect(serverCalls(machine)).toEqual([["server", "--factory-root", WORLD_ROOT, "--owner-name", "Ada", "--keep-owner-token"]]);
		expect(machine.calls.find((call) => call.args[1] === "server")!.options?.environment).toEqual({ AF_PG_PORT: "55433", AF_SECRETS_DIR: SECRETS_DIR });
		expect(world.harness.fs.files.has(PENDING_FILE)).toBe(false);
		expect(stateOf(world)).toMatchObject({ setup: "done", setupError: null });
		expect(machine.vault.get(OWNER_CREDENTIAL)).toBe(OWNER_TOKEN);
		expect(world.harness.fs.files.get(FLAG_FILE)).toBe("1\n");
		expect(holdersOf(world, machine, [OWNER_TOKEN])).toEqual([]);
	});

	test("a database that is not answering is looked at again after doubling pauses, never more than 30 s apart, and the setup is given up after the dependency limit with its file kept", async () => {
		const { world, machine, runtime } = await pendingServer({ stopProcesses: true });
		const { supervise, run: timing } = driven(runtime, { docker: true, postgres: false, temporal: true });
		await supervise(() => { if (timing.elapsed() > DEPENDENCY_LIMIT_MS + 5 * SUPERVISOR_POLL_MS) stopSupervisor(world); });
		const gaps = timing.infoTimes.slice(1).map((at, index) => at - timing.infoTimes[index]!);
		expect(gaps.length).toBeGreaterThan(5);
		gaps.forEach((gap, index) => expect(gap).toBeGreaterThanOrEqual(Math.min(2000 * 2 ** index, 30_000)));
		expect(Math.max(...gaps)).toBeLessThanOrEqual(30_000 + SUPERVISOR_POLL_MS);
		expect(timing.infoTimes.at(-1)!).toBeLessThan(DEPENDENCY_LIMIT_MS);
		expect(serverCalls(machine)).toEqual([]);
		expect(stateOf(world)).toMatchObject({ setup: "gave-up" });
		expect(world.harness.fs.files.has(PENDING_FILE)).toBe(true);
	});

	test("a database that is up while Temporal is not is enough: the setup is finished while the processes are still waiting", async () => {
		const { world, machine, runtime } = await pendingServer({ stopProcesses: false });
		machine.db = true;
		const { supervise } = driven(runtime, { docker: true, postgres: true, temporal: false });
		await supervise((tick) => { if (tick === 4) stopSupervisor(world); });
		expect(serverCalls(machine)).toHaveLength(1);
		expect(world.harness.fs.files.has(PENDING_FILE)).toBe(false);
		expect(world.spawned).toEqual([]);
		expect(stateOf(world)).toMatchObject({ setup: "done", phase: "stopped" });
	});

	test("a script that is up but not set up yet (exit 3) is tried again later, with the reason in the report", async () => {
		const { world, machine, runtime } = await pendingServer({ stopProcesses: true });
		const { supervise } = driven(runtime, ready);
		let seen: unknown = null;
		await supervise((tick) => {
			if (tick === 3) { seen = stateOf(world); machine.db = true; }
			if (tick === 12) stopSupervisor(world);
		});
		expect(seen).toMatchObject({ setup: "pending", setupError: expect.stringContaining("not reachable") });
		// Tried at 0, 5 and 10 s (pauses of 2, 4, 8 s are shorter than the 5 s look, then 8 s from the third), and at 20 s, when it answers.
		expect(machine.statuses).toEqual([3, 3, 3, 0]);
		expect(stateOf(world)).toMatchObject({ setup: "done", setupError: null });
	});

	test("a refusal is final for that request: it is reported, not repeated, and a new request is tried", async () => {
		const { world, machine, runtime } = await pendingServer({ stopProcesses: true });
		machine.db = true;
		machine.refuse = "owner_telegram_conflict";
		const { supervise } = driven(runtime, ready);
		await supervise((tick) => {
			if (tick === 8) {
				expect(stateOf(world)).toMatchObject({ setup: "failed", setupError: "refused: owner_telegram_conflict" });
				expect(serverCalls(machine)).toHaveLength(1);
				machine.refuse = null;
				const request = JSON.parse(world.harness.fs.files.get(PENDING_FILE)!) as Record<string, unknown>;
				world.harness.fs.seed(PENDING_FILE, `${JSON.stringify({ ...request, writtenAt: "later" })}\n`);
			}
			if (tick === 12) stopSupervisor(world);
		});
		expect(serverCalls(machine)).toHaveLength(2);
		expect(stateOf(world)).toMatchObject({ setup: "done" });
	});

	test("a pending file that is not one is reported and run with nothing", async () => {
		const { world, machine, runtime } = await pendingServer({ stopProcesses: true });
		machine.db = true;
		world.harness.fs.seed(PENDING_FILE, JSON.stringify({ ownerName: "../../x", ownerNameGiven: true, telegramUserId: null, writtenAt: "t" }));
		const { supervise } = driven(runtime, ready);
		await supervise((tick) => { if (tick === 3) stopSupervisor(world); });
		expect(serverCalls(machine)).toEqual([]);
		expect(stateOf(world)).toMatchObject({ setup: "failed", setupError: "setup-pending.json:ownerName" });
	});

	test("a machine that is not the server runs no setup, whatever file is there", async () => {
		const { world, machine, runtime } = server();
		const installed = await installRelease(runtime);
		expect(installed.ok).toBe(true);
		world.harness.fs.seed(`${WORLD_ROOT}/executor.stop`, "stop\n");
		world.harness.fs.seed(PENDING_FILE, `${JSON.stringify({ ownerName: "Ada", ownerNameGiven: true, telegramUserId: null, writtenAt: "t" })}\n`);
		machine.db = true;
		const { supervise } = driven(runtime, ready);
		await supervise((tick) => { if (tick === 3) stopSupervisor(world); });
		expect(serverCalls(machine)).toEqual([]);
	});
});

describe("the owner token is shown once by status", () => {
	const finished = async () => {
		const made = await pendingServer({ stopProcesses: true });
		made.machine.db = true;
		const { supervise } = driven(made.runtime, ready);
		await supervise((tick) => { if (tick === 3) stopSupervisor(made.world); });
		expect(made.machine.vault.get(OWNER_CREDENTIAL)).toBe(OWNER_TOKEN);
		return made;
	};
	const takes = (machine: Machine): number => machine.calls.filter((call) => call.args[1] === "owner-token-take").length;

	test("the first status shows it and drops the marker, the second shows nothing and does not even ask the store", async () => {
		const { world, machine, runtime } = await finished();
		const first = await run(runtime, ["status"]);
		expect(first.value).toMatchObject({ role: "server", setup: { pending: false, supervisor: "done", ownerToken: OWNER_TOKEN } });
		expect(world.harness.fs.files.has(FLAG_FILE)).toBe(false);
		expect(machine.vault.has(OWNER_CREDENTIAL)).toBe(false);
		const second = await run(runtime, ["status"]);
		expect((second.value.setup as Record<string, unknown>).ownerToken).toBeNull();
		expect(second.lines.join("\n")).not.toContain(OWNER_TOKEN);
		expect(takes(machine)).toBe(1);
	});

	test("until status is run the token is only in the store: not in an argument, an environment, a file or a log of Rig", async () => {
		const { world, machine, runtime } = await finished();
		expect(holdersOf(world, machine, [OWNER_TOKEN])).toEqual([]);
		expect(world.harness.fs.files.get(STATE_FILE)).not.toContain(OWNER_TOKEN);
		const shown = await run(runtime, ["status"]);
		// After it is shown, Rig keeps it nowhere either: the output is the one place.
		expect(holdersOf(world, machine, [OWNER_TOKEN])).toEqual([]);
		expect(shown.lines.join("\n").split(OWNER_TOKEN)).toHaveLength(2);
		const diagnose = await run(runtime, ["diagnose"]);
		expect(diagnose.lines.join("\n")).not.toContain(OWNER_TOKEN);
	});

	test("a store that cannot hand it over shows no token, keeps the marker, says so, and the next status shows it", async () => {
		const { world, machine, runtime } = await finished();
		machine.takeExit = 1;
		const failed = await run(runtime, ["status"]);
		expect(failed.value).toMatchObject({ setup: { ownerToken: null, ownerTokenError: expect.stringContaining("locked") } });
		expect(failed.lines.join("\n")).not.toContain(OWNER_TOKEN);
		expect(world.harness.fs.files.has(FLAG_FILE)).toBe(true);
		machine.takeExit = null;
		expect((await run(runtime, ["status"])).value).toMatchObject({ setup: { ownerToken: OWNER_TOKEN } });
	});

	test("a marker with no token behind it (already shown) is dropped without a word", async () => {
		const { world, machine, runtime } = await finished();
		machine.vault.delete(OWNER_CREDENTIAL);
		const status = await run(runtime, ["status"]);
		expect(status.value).toMatchObject({ setup: { ownerToken: null } });
		expect(status.value.setup).not.toHaveProperty("ownerTokenError");
		expect(world.harness.fs.files.has(FLAG_FILE)).toBe(false);
	});

	test("a worker machine with nothing pending has no setup entry in its status", async () => {
		const { runtime } = server();
		await run(runtime, ["install"]);
		expect((await run(runtime, ["status"])).value).not.toHaveProperty("setup");
	});
});
