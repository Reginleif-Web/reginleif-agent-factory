import { describe, expect, test } from "bun:test";

import { commandNames, parseCommand, runCli } from "../src/cli.js";
import { ensureClaudeImports } from "../src/rules/assemble-rules.js";
import { baseManifest, createMemoryRuntime, seedFeature } from "./fakes/memory-runtime.js";

const HOME = "/home/test";
const REPO = "/repo";
const SETTINGS_PATH = `${HOME}/.claude/settings.json`;

// One argument vector per line of `raf help`, in the same order: a new command without a vector fails the length check.
const VECTORS: string[][] = [
	["install", "--dev", "--hub", "/hub"], ["install", "--check", "--dev"], ["install", "--rollback"], ["apply"], ["feature", "--json"], ["feature", "demo", "enable"], ["update", "--pending"], ["status", "--json"], ["check"],
	["language", "en", "--json"], ["engineer", "--json"], ["info", "--session", "s1"], ["session", "list"], ["session", "compact"], ["session", "compact", "s1", "--instructions", "x"], ["session", "renew", "--handoff", "handoff.md"],
	["session", "rename", "s1", "a", "b"], ["session", "autocompact", "s1", "auto"], ["session", "stop", "s1"], ["session", "cleanup", "s1"],
	["session", "run", "s1", "--mode", "plan", "--account", "1"], ["session", "start", "s1", "--cwd", "/work"], ["session", "mode", "s1", "plan"],
	["session", "restore", "--dry-run", "--force"], ["gap", "add", "text"], ["gap", "list"], ["gap", "close", "g1", "fixed"], ["map", "find", "session", "restore", "--limit", "5"], ["map", "file", "src/cli.ts", "--json"], ["map", "symbol", "src/cli.ts:runCli"], ["map", "callers", "runCli", "--json"], ["map", "history", "src/cli.ts"], ["map", "related", "src/cli.ts", "--limit", "3"], ["map", "status", "--json"], ["station", "lock-at-boot"], ["station", "install"], ["station", "uninstall"], ["station", "status"], ["station", "setup-autologon", "--undo"], ["station", "allow-channel", "--undo"],["station", "checklist", "ru"],
	["exec", "start", "bash", "--cwd", "/work"], ["exec", "start", "raf", "--", "status"], ["exec", "status", "id1", "--from", "0", "--wait", "5"],
	["exec", "stop", "id1"], ["exec", "list"], ["factory", "install", "--rollback", "--no-autostart"], ["factory", "machine", "add", "laptop"], ["factory", "owner", "token"], ["factory", "start"], ["factory", "stop", "--kill-agents"],
	["factory", "status"], ["factory", "diagnose"], ["factory", "registry", "find", "p", "c"], ["factory", "registry", "verdict", "i", "r", "v"],
	["factory", "registry", "propose", "{}"], ["factory", "registry", "import", "f.json"],
];

const usageLines = async (): Promise<string[]> => {
	const output: string[] = [];
	await runCli(["help"], (line) => output.push(line));
	return (JSON.parse(output[0] ?? "{}") as { usage: string[] }).usage;
};

describe("the command is raf, and rig is the same program under the old name", () => {
	test("engineer usage accepts status and both provider choices with the optional JSON flag", () => {
		for (const provider of [null, "claude", "codex"] as const) {
			const args = provider === null ? [] : [provider];
			for (const vector of [["engineer", ...args], ["engineer", ...args, "--json"], ["engineer", "--json", ...args]]) {
				expect(parseCommand(vector)).toEqual({ ok: true, command: { name: "engineer", provider } });
			}
		}
	});
	test("usage speaks only raf, and every usage line has a vector that parses", async () => {
		const usage = await usageLines();
		expect(usage.length).toBe(VECTORS.length);
		for (const [index, line] of usage.entries()) {
			expect(line.startsWith("raf ")).toBe(true);
			expect(line).not.toMatch(/\brig\b/);
			// What follows the program name is what the CLI parses: the name itself is never an argument, so `rig` and `raf` parse the same.
			expect(line.slice("raf ".length).split(" ")[0]).toBe(VECTORS[index]?.[0]);
			expect(parseCommand(VECTORS[index] ?? []).ok).toBe(true);
		}
	});

	test("every command name of the dispatcher is reached by some vector", () => {
		const reached = new Set<string>(VECTORS.map((vector) => { const parsed = parseCommand(vector); return parsed.ok ? parsed.command.name : "invalid"; }));
		const internal = new Set(["help", "exec-runner", "update-step"]);
		for (const name of commandNames) expect(reached.has(name) || internal.has(name)).toBe(true);
	});

	test("the exec shell `rig` is accepted as an alias of `raf` and starts the same run", async () => {
		const shapes: unknown[] = [];
		for (const shell of ["raf", "rig"]) {
			const harness = createMemoryRuntime();
			harness.fs.seed(`${HOME}/.raf/state.json`, JSON.stringify({ mode: "dev", paths: { repo: REPO, hub: "/hub" }, features: {}, records: {}, badPairs: [], pendingHubRestart: null }));
			const output: string[] = [];
			expect(await runCli(["exec", "start", shell, "--", "status"], (line) => output.push(line), harness.runtime)).toBe(0);
			shapes.push(JSON.parse(output[0] ?? ""));
			expect(JSON.parse(harness.fs.files.get(`${HOME}/.raf/exec/event-1/record.json`) ?? "")).toMatchObject({ shell: "raf", args: ["status"] });
		}
		expect(shapes[0]).toEqual(shapes[1]);
	});

	test("install writes both shims with the same content, on POSIX and on Windows", async () => {
		for (const platform of ["linux", "windows"] as const) {
			const harness = createMemoryRuntime(platform);
			seedFeature(harness.fs, REPO, baseManifest());
			harness.fs.seed(SETTINGS_PATH, "{}\n");
			expect(await runCli(["install", "--dev", "--hub", "/hub"], () => undefined, harness.runtime)).toBe(0);
			const suffixes = platform === "windows" ? ["", ".cmd"] : [""];
			for (const suffix of suffixes) {
				const raf = harness.fs.files.get(`${HOME}/.local/bin/raf${suffix}`);
				expect(raf).toBeDefined();
				expect(harness.fs.files.get(`${HOME}/.local/bin/rig${suffix}`)).toBe(raf);
			}
		}
	});

	test("the import line of the generated rules follows the data folder: the old line is replaced in place, not duplicated", () => {
		const imports = ensureClaudeImports("@../.codex/AGENTS.md\n@../.agent-rig/generated/CLAUDE.md\nmine\n", "@../.raf/generated/CLAUDE.md");
		expect(imports).toBe("@../.codex/AGENTS.md\n@../.raf/generated/CLAUDE.md\nmine\n");
		expect(ensureClaudeImports(imports, "@../.raf/generated/CLAUDE.md")).toBe(imports);
		// Until the folder has moved, the old line is the right one and stays.
		expect(ensureClaudeImports("mine", "@../.agent-rig/generated/CLAUDE.md")).toBe("@../.codex/AGENTS.md\n@../.agent-rig/generated/CLAUDE.md\nmine");
	});
});
