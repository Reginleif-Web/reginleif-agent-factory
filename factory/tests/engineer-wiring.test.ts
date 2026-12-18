import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { CommandRunner } from "../adapters/api.ts";
import { CHECK_ACCOUNT, CHECK_EXECUTABLE, CHECK_MODEL } from "../adapters/claude/adapter.ts";
import type { SettingsReader } from "../db/repo/settings.ts";
import { ENGINEER_MAX_SECONDS_KEY, ENGINEER_MODEL_KEY, engineerSettingsProblems, loadEngineerWiring, type EngineerWiringPorts } from "../control/engineer-wiring.ts";
import { checkStart } from "../control/main.ts";
import { ControlSettingsError } from "../control/worker.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { ENGINEER_TEST_MODEL, machineSettings, writeMachineFile } from "./engineer-machine-fixture.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { stubSettings } from "./temporal/task-stub.ts";

// The chief engineer's adapter is built from the settings of the machine (worker.json: how Claude runs here) and of the database (the model
// and the time limit, no defaults); a machine or a database that cannot give one makes the Control Worker refuse to start, naming everything.
const readerOf = (snapshot: Record<string, unknown>): SettingsReader => ({ snapshot: async (keys: readonly string[]) => Object.fromEntries(keys.filter((key) => key in snapshot).map((key) => [key, snapshot[key]])) }) as SettingsReader;
const SET = { [ENGINEER_MODEL_KEY]: ENGINEER_TEST_MODEL, [ENGINEER_MAX_SECONDS_KEY]: 600 };

let scratch: OwnedDir | undefined;
afterEach(async () => { await disposeScratch(scratch); scratch = undefined; });

const machine = async (overrides: Record<string, unknown> = {}): Promise<{ base: string; root: string; release: string }> => {
	scratch = await makeScratch("af-engineer-wiring-");
	const base = scratch.path;
	const root = join(base, "factory");
	await writeMachineFile(root, base, overrides);
	return { base, root, release: join(base, "release") };
};

const REFUSED = /Chief engineer does not start/;
const refusal = async (promise: Promise<unknown>): Promise<string> => {
	try { await promise; } catch (error) { assert.ok(error instanceof ControlSettingsError, String(error)); return error.message; }
	throw new assert.AssertionError({ message: "the start was not refused" });
};

describe("the engineer's own settings", () => {
	it("the model and the time limit have no default: unset, empty, zero or the wrong type are all named together", () => {
		assert.deepEqual(engineerSettingsProblems({}), [`unset or invalid settings: ${ENGINEER_MODEL_KEY}, ${ENGINEER_MAX_SECONDS_KEY}`]);
		assert.deepEqual(engineerSettingsProblems({ [ENGINEER_MODEL_KEY]: "  ", [ENGINEER_MAX_SECONDS_KEY]: 0 }), [`unset or invalid settings: ${ENGINEER_MODEL_KEY}, ${ENGINEER_MAX_SECONDS_KEY}`]);
		assert.deepEqual(engineerSettingsProblems({ [ENGINEER_MODEL_KEY]: 5, [ENGINEER_MAX_SECONDS_KEY]: "600" }), [`unset or invalid settings: ${ENGINEER_MODEL_KEY}, ${ENGINEER_MAX_SECONDS_KEY}`]);
		assert.deepEqual(engineerSettingsProblems({ [ENGINEER_MODEL_KEY]: ENGINEER_TEST_MODEL }), [`unset or invalid settings: ${ENGINEER_MAX_SECONDS_KEY}`]);
		assert.deepEqual(engineerSettingsProblems(SET), []);
	});
});

describe("the wiring", () => {
	it("is built from the settings: the model and the limit of the database, the claude block of worker.json for the adapter, a folder per run under the worktrees root", async () => {
		const { base, root, release } = await machine();
		const claude = resolve(base, "bin", "claude");
		const raf = resolve(base, "bin", "raf");
		await mkdir(resolve(base, "bin"), { recursive: true });
		await writeFile(claude, "");
		await writeFile(raf, "");
		const ran: string[] = [];
		const commands: CommandRunner = {
			run: async (file, args) => {
				ran.push(file);
				if (file === raf) return { code: 0, stdout: JSON.stringify({ runs: [] }), stderr: "" };
				if (file === claude && args[0] === "auth") return { code: 0, stdout: JSON.stringify({ email: "owner@example.test" }), stderr: "" };
				if (file === claude) return { code: 0, stdout: "1.0.0", stderr: "" };
				return { code: 0, stdout: "git version 2.50.0", stderr: "" };
			},
		};
		const made: string[] = [];
		const ports: EngineerWiringPorts = { commands, freeDiskBytes: async () => 100 * 1024 ** 3, makeFolder: (path) => { made.push(path); } };
		const wiring = await loadEngineerWiring({ settings: readerOf(SET), factoryRoot: root, releaseDir: release, ports });

		assert.equal(wiring.model, ENGINEER_TEST_MODEL);
		assert.equal(wiring.maxSeconds, 600);
		const folder = wiring.scratchDir("run-1");
		assert.equal(folder, join(resolve(base, "worktrees"), "chief-engineer", "run-1"));
		assert.deepEqual(made, [folder]);

		// The adapter runs the programs and allows the account and model of worker.json: nothing else could make these checks pass.
		const checks = await wiring.adapter.validateEnvironment({ model: ENGINEER_TEST_MODEL });
		const status = Object.fromEntries(checks.map((check) => [check.name, check.status]));
		assert.deepEqual([status[CHECK_EXECUTABLE], status[CHECK_ACCOUNT], status[CHECK_MODEL]], ["pass", "pass", "pass"], JSON.stringify(checks));
		assert.ok(ran.includes(claude) && ran.includes(raf), `the programs of worker.json ran: ${ran.join(", ")}`);
		const other = await wiring.adapter.validateEnvironment({ model: "some-other-model" });
		assert.equal(other.find((check) => check.name === CHECK_MODEL)?.status, "fail");
	});

	it("a model from the database changes the model of the runs, a time limit changes their limit", async () => {
		const { root, release } = await machine({ claude: { ...(machineSettings("/x").claude as object), allowedModels: ["a-model", "b-model"], claudePath: resolve("/x/bin/claude"), rigPath: resolve("/x/bin/raf") } });
		const wiring = await loadEngineerWiring({ settings: readerOf({ [ENGINEER_MODEL_KEY]: "b-model", [ENGINEER_MAX_SECONDS_KEY]: 90 }), factoryRoot: root, releaseDir: release });
		assert.deepEqual([wiring.model, wiring.maxSeconds], ["b-model", 90]);
	});

	it("refuses with both keys named when they are unset, however good worker.json is", async () => {
		const { root, release } = await machine();
		const message = await refusal(loadEngineerWiring({ settings: readerOf({}), factoryRoot: root, releaseDir: release }));
		assert.match(message, REFUSED);
		assert.ok(message.includes(ENGINEER_MODEL_KEY) && message.includes(ENGINEER_MAX_SECONDS_KEY), message);
	});

	it("refuses without worker.json, without a claude block, with an invalid one and with a model the machine does not allow", async () => {
		const missing = await machine();
		const absent = join(missing.base, "no-such-root");
		assert.match(await refusal(loadEngineerWiring({ settings: readerOf(SET), factoryRoot: absent, releaseDir: missing.release })), /worker\.json cannot be read/);
		await disposeScratch(scratch);

		const none = await machine({ claude: null });
		assert.match(await refusal(loadEngineerWiring({ settings: readerOf(SET), factoryRoot: none.root, releaseDir: none.release })), /no claude block/);
		await disposeScratch(scratch);

		const broken = await machine({ claude: { claudePath: "relative/claude" } });
		assert.match(await refusal(loadEngineerWiring({ settings: readerOf(SET), factoryRoot: broken.root, releaseDir: broken.release })), /claude block is invalid/);
		await disposeScratch(scratch);

		const unlisted = await machine();
		const message = await refusal(loadEngineerWiring({ settings: readerOf({ ...SET, [ENGINEER_MODEL_KEY]: "not-listed" }), factoryRoot: unlisted.root, releaseDir: unlisted.release }));
		assert.match(message, /not-listed is not in claude\.allowedModels/);
	});

	it("the start check reports the settings of the parts and the engineer together, and hands back the wiring when all is well", async () => {
		const { root, release } = await machine();
		const options = { factoryRoot: root, releaseDir: release };
		const message = await refusal(checkStart(readerOf({}), { settings: readerOf({}), ...options }));
		assert.ok(message.includes("Control Worker does not start") && message.includes("Chief engineer does not start") && message.includes(ENGINEER_MODEL_KEY) && message.includes("act."), message);
		const all = readerOf({ ...stubSettings(), ...SET });
		const wiring = await checkStart(all, { settings: all, ...options });
		assert.equal(wiring.model, ENGINEER_TEST_MODEL);
	});
});
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";

describe("owner-selected internal engineer", () => {
	it("reads the shared Codex selection instead of hardcoding Claude", async () => {
		const { base, root, release } = await machine({ chiefEngineerCodex: { codexPath: resolve("/bin/codex"), rigPath: resolve("/bin/raf"), modelsCachePath: resolve("/models-cache.json"), allowedModels: ["owner-codex-model"], model: "owner-codex-model" } });
		await writeFile(join(base, "chief-engineer.json"), JSON.stringify({ version: 1, provider: "codex" }));
		const wiring = await loadEngineerWiring({ settings: readerOf(SET), factoryRoot: root, releaseDir: release });
		assert.equal(wiring.model, "owner-codex-model");
	});
	it("refuses a malformed saved selection instead of silently running Claude", async () => {
		const { base, root, release } = await machine();
		await writeFile(join(base, "chief-engineer.json"), "{}");
		assert.match(await refusal(loadEngineerWiring({ settings: readerOf(SET), factoryRoot: root, releaseDir: release })), /chief-engineer.json.*invalid/);
	});
	it("switches new runs in both directions and keeps every started execution on its pinned adapter after restart", async () => {
		const codexModel = "owner-codex-model"; // Invented explicit owner fixture, never a production default.
		const { base, root, release } = await machine({ chiefEngineerCodex: { codexPath: resolve("/bin/codex"), rigPath: resolve("/bin/raf"), modelsCachePath: resolve("/models-cache.json"), allowedModels: [codexModel], model: codexModel } });
		const claude = new FakeEngineerAdapter();
		const codex = new FakeEngineerAdapter();
		const ports: EngineerWiringPorts = { adapterFor: (choice) => choice === "claude" ? claude : codex };
		const options = { settings: readerOf(SET), factoryRoot: root, releaseDir: release, ports };
		const first = await loadEngineerWiring(options);
		const input = (id: string) => ({ executionId: id, role: "decide_right" as const, agentId: "engineer", worktreePath: first.scratchDir(id), prompt: "invented decision request", model: first.model, rights: [], maxSeconds: first.maxSeconds });
		await first.adapter.start(input("claude-first"));
		await writeFile(join(base, "chief-engineer.json"), JSON.stringify({ version: 1, provider: "codex" }));
		await first.adapter.start(input("codex-next"));
		assert.deepEqual(claude.starts.map((run) => [run.executionId, run.model]), [["claude-first", ENGINEER_TEST_MODEL]]);
		assert.deepEqual(codex.starts.map((run) => [run.executionId, run.model]), [["codex-next", codexModel]]);
		const restarted = await loadEngineerWiring(options);
		claude.say({ answer: "refuse", reason: "fixture" });
		codex.say({ answer: "call_owner", reason: "fixture" });
		assert.equal((await restarted.adapter.collectResult("claude-first")).outcome.status, "decision");
		await writeFile(join(base, "chief-engineer.json"), JSON.stringify({ version: 1, provider: "claude" }));
		await restarted.adapter.start(input("claude-return"));
		await restarted.adapter.start(input("codex-next"));
		await restarted.adapter.cleanup("codex-next");
		assert.deepEqual(codex.cleaned, ["codex-next"]);
		assert.equal(codex.starts.length, 1, "retry must remain on the initial provider, without a second run");
		assert.deepEqual(claude.starts.map((run) => run.executionId), ["claude-first", "claude-return"]);
	});
	it("uses the injectable reader for the shared selection and refuses later corruption before starting another run", async () => {
		const { base, root, release } = await machine();
		let selected = JSON.stringify({ version: 1, provider: "claude" });
		const fake = new FakeEngineerAdapter();
		const selectedPath = join(base, "chief-engineer.json");
		const wiring = await loadEngineerWiring({ settings: readerOf(SET), factoryRoot: root, releaseDir: release, ports: {
			readText: (file) => file === selectedPath ? Promise.resolve(selected) : readFile(file, "utf8"), adapterFor: () => fake,
		} });
		selected = "not-json";
		await assert.rejects(wiring.adapter.start({ executionId: "bad-selection", role: "decide_block", agentId: "engineer", worktreePath: base, prompt: "fixture", model: wiring.model, rights: [], maxSeconds: 30 }), /chief-engineer.json.*invalid/);
		assert.equal(fake.starts.length, 0);
	});
	it("does not map the Claude model into Codex and rejects a Codex model outside the owner's allowlist", async () => {
		const { base, root, release } = await machine({ chiefEngineerCodex: { codexPath: resolve("/bin/codex"), rigPath: resolve("/bin/raf"), modelsCachePath: resolve("/models-cache.json"), allowedModels: ["allowed-owner-model"], model: "not-allowed" } });
		await writeFile(join(base, "chief-engineer.json"), JSON.stringify({ version: 1, provider: "codex" }));
		assert.match(await refusal(loadEngineerWiring({ settings: readerOf(SET), factoryRoot: root, releaseDir: release })), /not-allowed.*allowedModels/);
	});
	it("wires native Codex independently of Claude's block and database model", async () => {
		const { base, root, release } = await machine({ claude: null, chiefEngineerCodex: { codexPath: resolve("/bin/codex"), rigPath: resolve("/bin/raf"), modelsCachePath: resolve("/models-cache.json"), allowedModels: ["explicit-codex-model"], model: "explicit-codex-model" } });
		await writeFile(join(base, "chief-engineer.json"), JSON.stringify({ version: 1, provider: "codex" }));
		const wiring = await loadEngineerWiring({ settings: readerOf({ [ENGINEER_MAX_SECONDS_KEY]: 90 }), factoryRoot: root, releaseDir: release });
		assert.equal(wiring.model, "explicit-codex-model");
		assert.deepEqual((await wiring.adapter.getCapabilities()).tools, []);
	});
	it("continues a legacy Claude intent after a switch and refuses a damaged provider binding", async () => {
		const { base, root, release } = await machine({ chiefEngineerCodex: { codexPath: resolve("/bin/codex"), rigPath: resolve("/bin/raf"), modelsCachePath: resolve("/models-cache.json"), allowedModels: ["explicit-codex-model"], model: "explicit-codex-model" } });
		await writeFile(join(base, "chief-engineer.json"), JSON.stringify({ version: 1, provider: "codex" }));
		const legacy = join(root, "executions", "legacy");
		await mkdir(legacy, { recursive: true });
		await writeFile(join(legacy, "spec.json"), "{}");
		const claude = new FakeEngineerAdapter();
		const codex = new FakeEngineerAdapter();
		const wiring = await loadEngineerWiring({ settings: readerOf(SET), factoryRoot: root, releaseDir: release, ports: { adapterFor: (provider) => provider === "claude" ? claude : codex } });
		await wiring.adapter.start({ executionId: "legacy", role: "decide_right", agentId: "engineer", worktreePath: base, prompt: "invented legacy decision", model: wiring.model, rights: [], maxSeconds: 30 });
		assert.equal(claude.starts.length, 1);
		assert.equal(codex.starts.length, 0);
		await writeFile(join(legacy, "chief-engineer-provider.json"), "not-json");
		await assert.rejects(wiring.adapter.getStatus("legacy"), /binding/);
	});
	it("freezes the principal's provider before launch even if selection changes, and recovers an original row before its pin was written", async () => {
		const { base, root, release } = await machine({ chiefEngineerCodex: { codexPath: resolve("/bin/codex"), rigPath: resolve("/bin/raf"), modelsCachePath: resolve("/models-cache.json"), allowedModels: ["explicit-codex-model"], model: "explicit-codex-model" } });
		const claude = new FakeEngineerAdapter();
		const codex = new FakeEngineerAdapter();
		const wiring = await loadEngineerWiring({ settings: readerOf(SET), factoryRoot: root, releaseDir: release, ports: { adapterFor: (choice) => choice === "claude" ? claude : codex } });
		const chosen = await wiring.providerForExecution!("frozen");
		await writeFile(join(base, "chief-engineer.json"), JSON.stringify({ version: 1, provider: "codex" }));
		await wiring.pinProviderForExecution!("frozen", chosen);
		await wiring.adapter.start({ executionId: "frozen", role: "decide_right", agentId: "original-claude", worktreePath: base, prompt: "invented decision", model: wiring.model, rights: [], maxSeconds: 30 });
		assert.equal(claude.starts.length, 1);
		assert.equal(codex.starts.length, 0);
		assert.equal(await wiring.providerForExecution!("frozen"), "claude");
		assert.equal(await wiring.providerForExecution!("row-before-pin", "claude"), "claude");
		await assert.rejects(wiring.pinProviderForExecution!("frozen", "codex"), /binding disagrees/);
	});
});
