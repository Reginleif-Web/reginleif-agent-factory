import { afterAll, setDefaultTimeout } from "bun:test";

import type { RuntimePorts } from "../../src/ports.js";
import type { MapRuntime } from "../../src/map/runtime.js";
import type { MapStore } from "../../src/map/store.js";
import type { LanguageParser, ParseOutput } from "../../src/map/parser.js";

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRealRuntime } from "../../src/commands/real-runtime.js";
import { spawnSyncHidden as spawnSync } from "../../src/hidden-process.js";
import { removeWithRetry } from "./isolated-home.js";

// Fixtures for the map tests: a real git repository in a temporary folder with its own data root, removed by `dispose`.
// The runtime is the real one (real git, real files) with the data root moved into the temporary folder and a sleep that only
// yields, so a wait for the update lock costs a timer tick, not the lock's polling interval.

const YIELD_MS = 1;

// A map test builds a real repository and calls real git many times; every call is a process start of about 0.2 s on the owner's
// machine while other runs are going (measured: `git init` 183 ms, `git commit` 476 ms with its add and write), so one test of a
// couple of dozen calls passes bun's 5 s default only on an idle machine. When a test does time out, the next test's cleanup removes
// the folder under it and the failure shows as "git failed" or "unable to open database". 60 s is the bound the map's CLI tests
// already use. The default is put back after the file, so other files keep bun's.
const MAP_TEST_TIMEOUT_MS = 60_000;
const BUN_DEFAULT_TIMEOUT_MS = 5_000;

export const useMapTestTimeout = (): void => {
	setDefaultTimeout(MAP_TEST_TIMEOUT_MS);
	afterAll(() => { setDefaultTimeout(BUN_DEFAULT_TIMEOUT_MS); });
};

export const runGit = (directory: string, args: readonly string[]): string => {
	const result = spawnSync("git", [...args], { cwd: directory, encoding: "utf8" });
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
	return result.stdout.trim();
};

// A folder guaranteed to lie outside any git repository, whatever the temporary folder is: on a machine where TEMP points inside a
// project's working tree (this one does: `.tmp/` of the project), git walks up from the folder and finds that project's repository.
// GIT_CEILING_DIRECTORIES names the folder's parent, so git stops before leaving the folder; the production runner passes the
// process environment on to git, so every git call under test obeys it. `restore` puts the previous value back and is called in
// a `finally`. The guarantee is checked here, not assumed: when git still finds a repository, the helper throws.
export const outsideAnyRepository = async (prefix = "rig-map-nogit-"): Promise<{ folder: string; restore: () => void }> => {
	const folder = (await mkdtemp(join(tmpdir(), prefix))).replaceAll("\\", "/");
	return { folder, restore: ensureOutsideAnyRepository(folder) };
};

// The same guarantee for a folder a test already made (it must hold no `.git` of its own).
export const ensureOutsideAnyRepository = (folder: string): (() => void) => {
	const previous = process.env.GIT_CEILING_DIRECTORIES;
	process.env.GIT_CEILING_DIRECTORIES = join(folder, "..").replaceAll("\\", "/");
	const restore = (): void => {
		if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
		else process.env.GIT_CEILING_DIRECTORIES = previous;
	};
	try {
		runGit(folder, ["rev-parse", "--git-dir"]);
	} catch {
		return restore;
	}
	restore();
	throw new Error(`${folder} is inside a git repository even with the ceiling set`);
};

export type MapWorld = {
	// The temporary folder everything of the world lives in.
	folder: string;
	// The repository's working tree (slash form).
	repo: string;
	runtime: MapRuntime;
	// The same runtime as the full ports a command runs on, its current directory at the repository's root.
	ports: RuntimePorts;
	// Stores to close at dispose: pass every store a test opens through `track`.
	track(store: MapStore): MapStore;
	write(path: string, text: string, root?: string): Promise<void>;
	remove(path: string, root?: string): Promise<void>;
	git(args: readonly string[], root?: string): string;
	dispose(): Promise<void>;
};

const sleepYield = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, YIELD_MS));

// Building the real runtime reads the machine's state (about a second); it is built once per test file and each world copies it.
let realRuntime: ReturnType<typeof createRealRuntime> | undefined;

export const createMapWorld = async (): Promise<MapWorld> => {
	realRuntime ??= createRealRuntime();
	const real = await realRuntime;
	if (!real.ok) throw new Error(real.error);
	const folder = (await mkdtemp(join(tmpdir(), "rig-map-"))).replaceAll("\\", "/");
	const repo = `${folder}/repo`;
	await mkdir(repo, { recursive: true });
	const runtime: MapRuntime = { ...real.value, language: "en", dataRoot: `${folder}/data`, clock: { ...real.value.clock, sleep: sleepYield } };
	const stores: MapStore[] = [];
	const world: MapWorld = {
		folder,
		repo,
		runtime,
		ports: { ...real.value, ...runtime, currentDirectory: repo },
		track: (store) => { stores.push(store); return store; },
		write: async (path, text, root = repo) => {
			const target = join(root, path);
			await mkdir(join(target, ".."), { recursive: true });
			await writeFile(target, text, "utf8");
		},
		remove: async (path, root = repo) => { await rm(join(root, path), { force: true }); },
		git: (args, root = repo) => runGit(root, args),
		dispose: async () => {
			for (const store of stores) {
				try { store.close(); } catch { /* already closed */ }
			}
			await removeWithRetry(folder, (target) => rm(target, { recursive: true, force: true }), { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
		},
	};
	initRepository(repo);
	return world;
};

export const initRepository = (directory: string): void => {
	runGit(directory, ["init", "--initial-branch=main"]);
	runGit(directory, ["config", "user.name", "Rig Test"]);
	runGit(directory, ["config", "user.email", "rig-test@example.invalid"]);
	// Exact bytes whatever the owner's global conversion policy is.
	runGit(directory, ["config", "core.autocrlf", "false"]);
	runGit(directory, ["config", "commit.gpgsign", "false"]);
};

// A parser for the tests: a `function name` in a TypeScript or JavaScript file is a symbol, an `import "x"` line an import, every
// file whose text contains `BROKEN` fails to parse. `calls` counts the parse calls by path.
export type CountingParser = LanguageParser & { calls: string[] };

export const createCountingParser = (version = "test-1", hooks: { beforeParse?: (path: string) => Promise<void> } = {}): CountingParser => {
	const calls: string[] = [];
	return {
		version,
		calls,
		supports: (language) => language === "typescript" || language === "javascript",
		parse: async ({ path, text }): Promise<ParseOutput> => {
			calls.push(path);
			await hooks.beforeParse?.(path);
			if (text.includes("BROKEN")) throw new Error("cannot parse this file");
			const lines = text.split("\n");
			const output: ParseOutput = { symbols: [], edges: [] };
			lines.forEach((line, index) => {
				const symbol = /^function (\w+)/u.exec(line);
				if (symbol?.[1] !== undefined) output.symbols.push({ name: symbol[1], kind: "function", startLine: index + 1, endLine: index + 1, parent: null, exported: true });
				const imported = /^import "([^"]+)"/u.exec(line);
				if (imported?.[1] !== undefined) output.edges.push({ kind: "import", from: null, target: imported[1], line: index + 1 });
				const call = /\bcall (\w+)/u.exec(line);
				if (call?.[1] !== undefined) output.edges.push({ kind: "call", from: output.symbols.length > 0 ? output.symbols.length - 1 : null, target: call[1], line: index + 1 });
			});
			return output;
		},
		// `./x` resolves to `x.ts` when the tree has it.
		resolveImport: (from, specifier, files) => {
			if (!specifier.startsWith("./")) return null;
			const base = from.path.includes("/") ? from.path.slice(0, from.path.lastIndexOf("/") + 1) : "";
			const candidate = `${base}${specifier.slice(2)}.ts`;
			return files.has(candidate) ? candidate : null;
		},
	};
};
