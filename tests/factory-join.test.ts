import { describe, expect, test } from "bun:test";

import type { ProcessOptions, RuntimePorts } from "../src/ports.js";

import { runCli } from "../src/cli.js";
import { releaseDirOf, layoutOf } from "../src/factory-release.js";
import { readProvisionRequest } from "../src/factory-provision.js";
import { createFactoryWorld, COMMIT_A, SECRETS_DIR, WORLD_ROOT } from "./fakes/factory-world.js";
import type { FactoryWorld } from "./fakes/factory-world.js";

// Owner's decision of 1 Dec: `install --server` sets up the first owner and this machine's worker, `machine add <name>` makes a join code,
// `install --join <code>` registers the machine. Rig starts the release's scripts and shows what they answer; the scripts' own logic is
// proved against a real database in factory/tests/machine-join.test.ts. Here the scripts are scripted, and what is checked is what Rig does
// with them: the command lines, where a secret may and may not travel, and what each exit status becomes.
const OWNER_TOKEN = "afk_0123456789ab_OWNERSECRETOWNERSECRETOWNERSECRET0123";
const JOIN_CODE = "afj_JOINCODEJOINCODEJOINCODEJOINCODE0123";
const WORKER_TOKEN = "afk_ba9876543210_WORKERSECRETWORKERSECRETWORKER0123";

type Call = { command: string; args: readonly string[]; options: ProcessOptions | undefined };
type Script = { exitCode: number; stdout?: string; stderr?: string };

const scripted = (world: FactoryWorld, answers: { provision?: (args: readonly string[]) => Script; join?: Script }) => {
	const calls: Call[] = [];
	const runtime: RuntimePorts = {
		...world.runtime,
		process: {
			...world.runtime.process,
			run: async (command, args, options) => {
				const script = args[0] ?? "";
				if (command === "node" && script.endsWith("/deploy/provision.ts")) {
					calls.push({ command, args, options });
					const answer = (answers.provision ?? ((): Script => ({ exitCode: 0 })))(args);
					return { ok: true, value: { stdout: answer.stdout ?? "", stderr: answer.stderr ?? "", exitCode: answer.exitCode } };
				}
				if (command === "node" && script.endsWith("/deploy/join.ts")) {
					calls.push({ command, args, options });
					const answer = answers.join ?? { exitCode: 0 };
					return { ok: true, value: { stdout: answer.stdout ?? "", stderr: answer.stderr ?? "", exitCode: answer.exitCode } };
				}
				return await world.runtime.process.run(command, args, options);
			},
		},
	};
	return { runtime, calls };
};

type Outcome = { code: number; lines: string[]; value: Record<string, unknown> };
const run = async (runtime: RuntimePorts, args: string[]): Promise<Outcome> => {
	const lines: string[] = [];
	const code = await runCli(["factory", ...args], (line) => lines.push(line), runtime);
	return { code, lines, value: JSON.parse(lines[0] ?? "{}") as Record<string, unknown> };
};

const serverAnswer = (created = true): Script => ({
	exitCode: 0,
	stdout: `${JSON.stringify({ owner: { id: "o1", name: "Ada", created, token: created ? OWNER_TOKEN : null }, worker: { id: "w1", name: "server", created, tokenStored: true, certificateId: null } })}\n`,
});
const provisionDir = `${releaseDirOf(layoutOf(createFactoryWorld().runtime), COMMIT_A)}/factory/deploy`;

// Every place a secret must not be: the arguments and environment of every child process, and every file the fake machine holds.
const secretsOutsideOutput = (world: FactoryWorld, calls: Call[], secrets: string[]): string[] => {
	const holders: string[] = [];
	for (const call of calls) {
		for (const secret of secrets) {
			if (call.args.some((argument) => argument.includes(secret))) holders.push(`argument of ${call.args[0]}`);
			if (Object.values(call.options?.environment ?? {}).some((value) => value.includes(secret))) holders.push(`environment of ${call.args[0]}`);
		}
	}
	for (const [path, text] of world.harness.fs.files) for (const secret of secrets) if (text.includes(secret)) holders.push(path);
	return holders;
};

describe("install --server sets up the first owner and this machine's worker", () => {
	test("starts the release's script with the owner's name, the Telegram id and the server's settings, and shows the owner token once", async () => {
		const world = createFactoryWorld();
		const { runtime, calls } = scripted(world, { provision: () => serverAnswer() });
		const outcome = await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--env", "AF_PG_PORT=55433", "--owner-name", "Ada", "--telegram-user-id", "4242"]);
		expect(outcome.code).toBe(0);
		expect(calls).toHaveLength(1);
		expect(calls[0]!.args).toEqual([`${provisionDir}/provision.ts`, "server", "--factory-root", WORLD_ROOT, "--owner-name", "Ada", "--telegram-user-id", "4242"]);
		expect(calls[0]!.options?.environment).toEqual({ AF_PG_PORT: "55433", AF_SECRETS_DIR: SECRETS_DIR });
		expect(outcome.value).toMatchObject({ role: "server", server: "written", provisioning: { status: "done", owner: { name: "Ada", created: true, token: OWNER_TOKEN }, worker: { tokenStored: true } } });
		expect(outcome.lines.join("\n").split(OWNER_TOKEN)).toHaveLength(2);
		expect(secretsOutsideOutput(world, calls, [OWNER_TOKEN, WORKER_TOKEN])).toEqual([]);
	});

	test("without a name the account name is a default that never makes a second owner; the owner token is shown only when one was made", async () => {
		const world = createFactoryWorld();
		world.harness.environment.set("USERNAME", "mikhail");
		const { runtime, calls } = scripted(world, { provision: (args) => (args[1] === "owner-exists" ? { exitCode: 0, stdout: `${JSON.stringify({ exists: true })}\n` } : serverAnswer(false)) });
		const outcome = await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR]);
		expect(outcome.code).toBe(0);
		expect(calls.map((call) => call.args[1])).toEqual(["owner-exists", "server"]);
		expect(calls[1]!.args.slice(1)).toEqual(["server", "--factory-root", WORLD_ROOT, "--default-owner-name", "mikhail"]);
		expect(outcome.value).toMatchObject({ provisioning: { owner: { created: false, token: null } } });
	});

	test("with no name and no account name the install stops before anything is written to the database", async () => {
		const world = createFactoryWorld();
		world.harness.environment.delete("USERNAME");
		const { runtime, calls } = scripted(world, { provision: () => ({ exitCode: 0, stdout: `${JSON.stringify({ exists: false })}\n` }) });
		const outcome = await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR]);
		expect(outcome.code).not.toBe(0);
		expect(outcome.value).toMatchObject({ error: { code: "factory-provision" } });
		expect(calls.filter((call) => call.args[1] === "server")).toHaveLength(0);
	});

	test("a database that is not up yet is pending, the install stays done, and the same command later finishes it", async () => {
		const world = createFactoryWorld();
		let up = false;
		const { runtime, calls } = scripted(world, { provision: () => (up ? serverAnswer() : { exitCode: 3, stderr: "the database is not reachable or not set up: connection refused\n" }) });
		const first = await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--owner-name", "Ada"]);
		expect(first.code).toBe(0);
		expect(first.value).toMatchObject({ role: "server", provisioning: { status: "pending" } });
		expect(world.harness.fs.files.has(`${WORLD_ROOT}/server.json`)).toBe(true);
		up = true;
		const second = await run(runtime, ["install", "--server", "--owner-name", "Ada"]);
		expect(second.value).toMatchObject({ server: "unchanged", provisioning: { status: "done" } });
		expect(calls).toHaveLength(2);
	});

	test("a refusal is an error that names the reason; a token or code in the script's error text is cut out", async () => {
		const world = createFactoryWorld();
		const { runtime } = scripted(world, { provision: () => ({ exitCode: 4, stderr: `refused: owner_telegram_conflict ${OWNER_TOKEN}\n` }) });
		const outcome = await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--owner-name", "Ada"]);
		expect(outcome.code).not.toBe(0);
		const text = outcome.lines.join("\n");
		expect(text).toContain("owner_telegram_conflict");
		expect(text).not.toContain(OWNER_TOKEN);
	});

	test("a machine that is not the server is not provisioned by --owner-name alone", async () => {
		const world = createFactoryWorld();
		const { runtime, calls } = scripted(world, {});
		expect((await run(runtime, ["install", "--owner-name", "Ada"])).code).not.toBe(0);
		expect(calls).toHaveLength(0);
	});
});

describe("install --join registers this machine with a one-time code", () => {
	test("the code goes to the script on standard input only, and the worker token is never in Rig's output, arguments, environment or files", async () => {
		const world = createFactoryWorld();
		const { runtime, calls } = scripted(world, { join: { exitCode: 0, stdout: `${JSON.stringify({ joined: true, alreadyJoined: false, workerId: "w2", status: "online", certificateId: "worker-2" })}\n` } });
		const outcome = await run(runtime, ["install", "--join", JOIN_CODE]);
		expect(outcome.code).toBe(0);
		expect(calls).toHaveLength(1);
		expect(calls[0]!.args).toEqual([`${provisionDir}/join.ts`, "--factory-root", WORLD_ROOT]);
		expect(calls[0]!.options?.input).toBe(`${JOIN_CODE}\n`);
		expect(calls[0]!.options?.environment).toBeUndefined();
		expect(outcome.value).toMatchObject({ join: { joined: true, workerId: "w2", certificateId: "worker-2" } });
		expect(outcome.lines.join("\n")).not.toContain(JOIN_CODE);
		expect(secretsOutsideOutput(world, calls.map((call) => ({ ...call, options: { ...call.options, input: undefined } })), [JOIN_CODE, WORKER_TOKEN])).toEqual([]);
	});

	test("a code the server refused, and a machine that is not ready, are errors whose text does not hold the code", async () => {
		for (const [exitCode, stderr] of [[5, `the server refused the join code ${JOIN_CODE}: wrong, already used or expired\n`], [3, "this machine has no worker.json\n"], [6, "the server refused this machine: queue_isolation_required\n"], [7, "the server could not be reached\n"]] as const) {
			const world = createFactoryWorld();
			const { runtime } = scripted(world, { join: { exitCode, stderr } });
			const outcome = await run(runtime, ["install", "--join", JOIN_CODE]);
			expect(outcome.code).not.toBe(0);
			expect(outcome.value).toMatchObject({ error: { code: "factory-join" } });
			expect(outcome.lines.join("\n")).not.toContain(JOIN_CODE);
		}
	});

	test("repeating the install on a machine that has joined shows alreadyJoined and runs the same script once more", async () => {
		const world = createFactoryWorld();
		const { runtime, calls } = scripted(world, { join: { exitCode: 0, stdout: `${JSON.stringify({ joined: false, alreadyJoined: true })}\n` } });
		await run(runtime, ["install", "--join", JOIN_CODE]);
		const again = await run(runtime, ["install", "--join", JOIN_CODE]);
		expect(again.value).toMatchObject({ join: { alreadyJoined: true } });
		expect(calls).toHaveLength(2);
	});
});

describe("machine add", () => {
	test("on the server it starts the script with the server's settings and shows the code once", async () => {
		const world = createFactoryWorld();
		const { runtime, calls } = scripted(world, { provision: (args) => (args[1] === "machine-add" ? { exitCode: 0, stdout: `${JSON.stringify({ workerId: "w2", name: "laptop", created: true, code: JOIN_CODE, expiresAt: "2031-01-01T01:00:00.000Z" })}\n` } : serverAnswer()) });
		await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--env", "AF_PG_PORT=55433", "--owner-name", "Ada"]);
		const outcome = await run(runtime, ["machine", "add", "laptop"]);
		expect(outcome.code).toBe(0);
		expect(calls[1]!.args).toEqual([`${provisionDir}/provision.ts`, "machine-add", "--name", "laptop"]);
		expect(calls[1]!.options?.environment).toEqual({ AF_PG_PORT: "55433", AF_SECRETS_DIR: SECRETS_DIR });
		expect(outcome.value).toMatchObject({ name: "laptop", code: JOIN_CODE, expiresAt: "2031-01-01T01:00:00.000Z" });
		expect(secretsOutsideOutput(world, calls, [JOIN_CODE])).toEqual([]);
	});

	test("not on a machine that is not the server, and not before the release is installed", async () => {
		const worker = createFactoryWorld();
		const { runtime, calls } = scripted(worker, {});
		await run(runtime, ["install"]);
		expect((await run(runtime, ["machine", "add", "laptop"])).value).toMatchObject({ error: { code: "factory-machine" } });
		const bare = createFactoryWorld("linux", { state: true });
		const scriptedBare = scripted(bare, {});
		expect((await run(scriptedBare.runtime, ["machine", "add", "laptop"])).value).toMatchObject({ error: { code: "factory-not-installed" } });
		expect(calls).toHaveLength(0);
		expect(scriptedBare.calls).toHaveLength(0);
	});

	test("the server's refusals (a taken name, no owner, a database not up) are errors with their reason", async () => {
		const world = createFactoryWorld();
		let answer: Script = serverAnswer();
		const { runtime } = scripted(world, { provision: () => answer });
		await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--owner-name", "Ada"]);
		answer = { exitCode: 4, stderr: "refused: machine_exists\n" };
		expect((await run(runtime, ["machine", "add", "laptop"])).lines.join("\n")).toContain("machine_exists");
		answer = { exitCode: 3, stderr: "the database is not reachable or not set up\n" };
		const down = await run(runtime, ["machine", "add", "laptop"]);
		expect(down.code).not.toBe(0);
		expect(down.lines.join("\n")).toContain("not reachable");
	});
});

describe("owner token", () => {
	const NEW_OWNER_TOKEN = "afk_aaaaaaaaaaaa_NEWOWNERSECRETNEWOWNERSECRETNEWOWNER01";
	// What the real script does (factory/deploy/provision.ts): the preview changes nothing; the reissue checks the typed name itself (exit 4,
	// `confirmation_mismatch`) and revokes nothing on a wrong one.
	const PREVIEW = { owner: { name: "Ada" }, count: 2, created: ["2031-01-02T03:04:05.000Z", "2031-02-03T04:05:06.000Z"] };
	const reissued = (args: readonly string[]): Script => {
		if (args[1] === "owner-token-preview") return { exitCode: 0, stdout: `${JSON.stringify(PREVIEW)}\n` };
		if (args[1] === "owner-token") {
			return args[2] === "--confirm-owner-name" && args[3] === "Ada"
				? { exitCode: 0, stdout: `${JSON.stringify({ owner: { id: "o1", name: "Ada" }, token: NEW_OWNER_TOKEN, revoked: 2 })}\n` }
				: { exitCode: 4, stderr: "refused: confirmation_mismatch\n" };
		}
		return serverAnswer();
	};
	const revokes = (calls: Call[]): Call[] => calls.filter((call) => call.args[1] === "owner-token");

	test("on the server it shows what it revokes, asks for the owner's name, then starts the script and shows the new token once, in no argument but the name, environment or file", async () => {
		const world = createFactoryWorld();
		const { runtime, calls } = scripted(world, { provision: reissued });
		await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--env", "AF_PG_PORT=55433", "--owner-name", "Ada"]);
		world.harness.terminal.interactive = true;
		world.harness.terminal.answers.push("Ada");
		const outcome = await run(runtime, ["owner", "token"]);
		expect(outcome.code).toBe(0);
		expect(calls[1]!.args).toEqual([`${provisionDir}/provision.ts`, "owner-token-preview"]);
		expect(calls[2]!.args).toEqual([`${provisionDir}/provision.ts`, "owner-token", "--confirm-owner-name", "Ada"]);
		expect(calls[2]!.options?.environment).toEqual({ AF_PG_PORT: "55433", AF_SECRETS_DIR: SECRETS_DIR });
		const shown = world.harness.terminal.asked[0]!.question;
		expect(shown).toContain("Ada");
		expect(shown).toContain("2031-01-02T03:04:05.000Z");
		expect(shown).toContain("2031-02-03T04:05:06.000Z");
		expect(outcome.value).toMatchObject({ token: NEW_OWNER_TOKEN, revoked: 2 });
		expect(outcome.lines.join("\n").split(NEW_OWNER_TOKEN)).toHaveLength(2);
		expect(secretsOutsideOutput(world, calls, [NEW_OWNER_TOKEN])).toEqual([]);
	});

	test("a wrong name, an empty line or a given-up prompt changes nothing: the revoking script is never started", async () => {
		const world = createFactoryWorld();
		const { runtime, calls } = scripted(world, { provision: reissued });
		await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--owner-name", "Ada"]);
		world.harness.terminal.interactive = true;
		for (const typed of ["Bob", "", "ada"]) {
			world.harness.terminal.answers.push(typed);
			const outcome = await run(runtime, ["owner", "token"]);
			expect(outcome.code).not.toBe(0);
			expect(outcome.value).toMatchObject({ error: { code: "factory-owner" } });
		}
		expect(revokes(calls)).toHaveLength(0);
		expect(world.harness.terminal.asked).toHaveLength(3);
	});

	test("with no terminal it is refused and no script runs", async () => {
		const world = createFactoryWorld();
		const { runtime, calls } = scripted(world, { provision: reissued });
		await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--owner-name", "Ada"]);
		const before = calls.length;
		world.harness.terminal.stdinText = "Ada\n";
		const outcome = await run(runtime, ["owner", "token"]);
		expect(outcome.code).not.toBe(0);
		expect(outcome.value).toMatchObject({ error: { code: "factory-owner" } });
		expect(calls).toHaveLength(before);
		expect(world.harness.terminal.asked).toHaveLength(0);
	});

	test("no flag skips the confirmation: every flag spelling is a usage error, the script's own usage has none, and the source names none", async () => {
		const world = createFactoryWorld();
		const { runtime, calls } = scripted(world, { provision: reissued });
		world.harness.terminal.interactive = true;
		for (const flag of ["--yes", "-y", "--force", "--no-confirm", "--confirm", "--skip-confirmation", "--assume-yes", "--confirm-owner-name"]) {
			expect((await run(runtime, ["owner", "token", flag])).value).toMatchObject({ error: { code: "usage" } });
		}
		expect(calls).toHaveLength(0);
		const { readFileSync } = await import("node:fs");
		const sources = ["../src/factory-provision.ts", "../factory/deploy/provision.ts", "../src/commands/factory.ts"].map((path) => readFileSync(new URL(path, import.meta.url), "utf8")).join("\n");
		expect(sources).not.toMatch(/"--(yes|force|no-confirm|assume-yes|skip-confirm\w*|non-interactive)"|"-y"/u);
		// The only flag of the reissue is the typed name.
		expect(readFileSync(new URL("../factory/deploy/provision.ts", import.meta.url), "utf8")).toMatch(/owner-token --confirm-owner-name <owner name>/u);
	});

	test("a machine that is not the server is refused and no script runs; so is a machine with no release", async () => {
		const worker = createFactoryWorld();
		const { runtime, calls } = scripted(worker, { provision: reissued });
		await run(runtime, ["install"]);
		worker.harness.terminal.interactive = true;
		expect((await run(runtime, ["owner", "token"])).value).toMatchObject({ error: { code: "factory-owner" } });
		const bare = createFactoryWorld("linux", { state: true });
		const scriptedBare = scripted(bare, { provision: reissued });
		expect((await run(scriptedBare.runtime, ["owner", "token"])).value).toMatchObject({ error: { code: "factory-not-installed" } });
		expect(calls).toHaveLength(0);
		expect(scriptedBare.calls).toHaveLength(0);
	});

	test("the server's refusals are errors with their reason, and a secret in the error text is cut out", async () => {
		const world = createFactoryWorld();
		let answer: Script = serverAnswer();
		const { runtime } = scripted(world, { provision: () => answer });
		await run(runtime, ["install", "--server", "--secrets-dir", SECRETS_DIR, "--owner-name", "Ada"]);
		world.harness.terminal.interactive = true;
		answer = { exitCode: 4, stderr: `refused: no_owner ${NEW_OWNER_TOKEN}\n` };
		const refused = await run(runtime, ["owner", "token"]);
		expect(refused.code).not.toBe(0);
		expect(refused.lines.join("\n")).toContain("no_owner");
		expect(refused.lines.join("\n")).not.toContain(NEW_OWNER_TOKEN);
		answer = { exitCode: 0, stdout: "{}\n" };
		expect((await run(runtime, ["owner", "token"])).code).not.toBe(0);
	});

	test("only `owner token` is a valid form", async () => {
		const world = createFactoryWorld();
		const { runtime, calls } = scripted(world, { provision: reissued });
		for (const args of [["owner"], ["owner", "show"], ["owner", "token", "extra"], ["owner", "token", "--token", "x"]]) expect((await run(runtime, args)).value).toMatchObject({ error: { code: "usage" } });
		expect(calls).toHaveLength(0);
	});
});

describe("the arguments", () => {
	test("combinations that make no sense are usage errors and start nothing", async () => {
		const bad: string[][] = [
			["install", "--join", JOIN_CODE, "--server", "--secrets-dir", SECRETS_DIR],
			["install", "--join", JOIN_CODE, "--rollback"],
			["install", "--join", JOIN_CODE, "--owner-name", "Ada"],
			["install", "--join", JOIN_CODE, "extra"],
			["install", "--join", JOIN_CODE, "--join", JOIN_CODE],
			["install", "--join", "--server", "--secrets-dir", SECRETS_DIR],
			["install", "--server", "--secrets-dir", SECRETS_DIR, "--telegram-user-id", "not-a-number"],
			["install", "--telegram-user-id", "4242"],
			["machine"], ["machine", "add"], ["machine", "remove", "laptop"], ["machine", "add", "a", "b"], ["machine", "add", "--name"],
		];
		for (const args of bad) {
			const world = createFactoryWorld();
			const { runtime, calls } = scripted(world, {});
			const outcome = await run(runtime, args);
			expect(outcome.code, args.join(" ")).not.toBe(0);
			expect(outcome.value, args.join(" ")).toMatchObject({ error: { code: "usage" } });
			expect(calls).toHaveLength(0);
		}
	});

	test("the provisioning flags are read as one request", () => {
		expect(readProvisionRequest(["--server", "--secrets-dir", "/s", "--owner-name", "Ada", "--telegram-user-id", "7"])).toEqual({ kind: "owner", ownerName: "Ada", telegramUserId: "7" });
		expect(readProvisionRequest(["--server"])).toEqual({ kind: "owner", ownerName: null, telegramUserId: null });
		expect(readProvisionRequest(["--no-server"])).toEqual({ kind: "none" });
		expect(readProvisionRequest(["--join", "afj_x"])).toEqual({ kind: "join", code: "afj_x" });
		expect(readProvisionRequest(["--join"])).toEqual({ kind: "join", code: null });
		expect(readProvisionRequest(["--join", "--no-autostart"])).toEqual({ kind: "join", code: null });
		expect(readProvisionRequest([])).toEqual({ kind: "none" });
	});
});
