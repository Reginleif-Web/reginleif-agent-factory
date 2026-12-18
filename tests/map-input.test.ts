import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { RuntimePorts } from "../src/ports.js";
import type { PreciseResolver, PreciseResult } from "../src/map/precise.js";
import type { MapRuntime } from "../src/map/runtime.js";
import type { MapStore } from "../src/map/store.js";
import type { MapWorld } from "./helpers/map-world.js";

import { runCli } from "../src/cli.js";
import { messagesFor } from "../src/messages.js";
import { callersAnswer, CAPS, definitionsOf } from "../src/map/answers.js";
import { ensureFresh } from "../src/map/fresh.js";
import { listWorktreeFiles, readContent } from "../src/map/files.js";
import { HISTORY_SCOPE } from "../src/map/history.js";
import { worktreeScope } from "../src/map/history-ingest.js";
import { pathHistory, symbolHistory } from "../src/map/history-query.js";
import { renderCallers } from "../src/map/render.js";
import { createCountingParser, createMapWorld, useMapTestTimeout } from "./helpers/map-world.js";

useMapTestTimeout();

// The three classes of the final review of `raf map`: input from the repository is read safely and per file, git runs without
// network and with its output in one form whatever the user's configuration, and every list is bounded.

let world: MapWorld;

beforeEach(async () => { world = await createMapWorld(); });
afterEach(async () => { await world.dispose(); });

const update = async (runtime: MapRuntime = world.runtime, cwd: string = world.repo) => {
	const parser = createCountingParser();
	const result = await ensureFresh(runtime, cwd, { parser });
	if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
	return { store: world.track(result.value), parser };
};

type Row = { kind: string; size: number; hash: string | null; parseError: string | null };
const rowOf = (store: MapStore, path: string): Row | null =>
	store.db.query("SELECT kind, size, hash, parse_error AS parseError FROM files WHERE worktree_id = ? AND path = ?").get(store.worktree?.id ?? -1, path) as Row | null;
const symbolNames = (store: MapStore): string[] => (store.db.query("SELECT name FROM symbols ORDER BY name").all() as { name: string }[]).map((row) => row.name);

// A runtime whose file system fails one operation for the paths ending in `suffix`, the way the operating system does.
type FsOperation = "lstat" | "readRange";
const failingRuntime = (operation: FsOperation, code: string, suffix: string): MapRuntime => {
	const real = world.runtime.fs;
	const fail = (path: string): Error => Object.assign(new Error(`${code}: operation refused, '${path}'`), { code });
	const fs = { ...real };
	if (operation === "lstat") fs.lstat = async (path) => (path.endsWith(suffix) ? Promise.reject(fail(path)) : real.lstat(path));
	else fs.readRange = async (path, start, length) => (path.endsWith(suffix) ? Promise.reject(fail(path)) : real.readRange(path, start, length));
	return { ...world.runtime, fs };
};

describe("map input: a file of the repository is read safely and on its own", () => {
	test("an untracked symbolic link is recorded as a link, never read, and what it points to is not parsed", async () => {
		await world.write("keep.ts", "function kept\n");
		const outside = join(world.folder, "outside");
		await mkdir(outside, { recursive: true });
		await writeFile(join(outside, "secret.ts"), "function leaked\n", "utf8");
		await symlink(join(outside, "secret.ts"), join(world.repo, "link.ts"), "file");

		const { store, parser } = await update();

		expect(parser.calls).toEqual(["keep.ts"]);
		expect(rowOf(store, "link.ts")).toMatchObject({ kind: "link", size: 0, hash: null });
		expect(symbolNames(store)).toEqual(["kept"]);
	});

	test("a symbolic link that points to itself does not stop the update", async () => {
		await world.write("keep.ts", "function kept\n");
		await symlink("loop.ts", join(world.repo, "loop.ts"), "file");

		const { store } = await update();

		expect(rowOf(store, "loop.ts")).toMatchObject({ kind: "link" });
		expect(rowOf(store, "keep.ts")).toMatchObject({ kind: "text" });
	});

	test("a folder of the tree replaced by a link to the outside is not entered", async () => {
		await world.write("dir/inner.ts", "function inner\n");
		await world.write("keep.ts", "function kept\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "add"]);
		const outside = join(world.folder, "outside");
		await mkdir(outside, { recursive: true });
		await writeFile(join(outside, "inner.ts"), "function leaked\n", "utf8");
		await rm(join(world.repo, "dir"), { recursive: true, force: true });
		await symlink(outside, join(world.repo, "dir"), "junction");

		const { store, parser } = await update();

		expect(parser.calls).toEqual(["keep.ts"]);
		expect(rowOf(store, "dir/inner.ts")).toBeNull();
		expect(symbolNames(store)).toEqual(["kept"]);
	});

	for (const operation of ["lstat", "readRange"] as const) {
		for (const code of ["EACCES", "EBUSY", "EPERM", "ELOOP"]) {
			test(`a file that fails with ${code} when it is ${operation === "lstat" ? "looked at" : "read"} is listed and the others are indexed`, async () => {
				await world.write("bad.ts", "function bad\n");
				await world.write("good.ts", "function good\n");

				const { store, parser } = await update(failingRuntime(operation, code, "bad.ts"));

				expect(parser.calls).toEqual(["good.ts"]);
				expect(rowOf(store, "bad.ts")).not.toBeNull();
				expect(rowOf(store, "good.ts")).toMatchObject({ kind: "text" });
				expect(symbolNames(store)).toEqual(["good"]);
			});
		}
	}

	test("a listed path that leaves the tree is never taken into the map", async () => {
		const nul = (entries: string[]): string => entries.map((entry) => `${entry}\0`).join("");
		const tracked = nul(["100644 abc 0\t../outside.ts", "100644 abc 0\tok.ts", "100644 abc 0\ta/../../b.ts"]);
		const untracked = nul(["/etc/passwd", "C:/Windows/win.ini", "a\\..\\..\\c.ts", "fine.ts"]);
		const runtime: MapRuntime = { ...world.runtime, process: { ...world.runtime.process, run: async (command, args, options) => (args[0] === "ls-files" ? { ok: true as const, value: { stdout: args.includes("--cached") ? tracked : untracked, stderr: "", exitCode: 0 } } : world.runtime.process.run(command, args, options)) } };

		const listed = await listWorktreeFiles(runtime, world.repo);

		expect(listed.ok && listed.value.map((file) => file.path)).toEqual(["ok.ts", "fine.ts"]);
	});

	test("readContent returns the error of a file it cannot read, and null for one that vanished", async () => {
		const file = { path: "bad.ts", kind: "file" as const, size: 3, mtimeMs: 1 };

		const locked = await readContent(failingRuntime("readRange", "EBUSY", "bad.ts"), world.repo, file);
		const gone = await readContent(failingRuntime("readRange", "ENOENT", "bad.ts"), world.repo, file);

		expect(locked).toMatchObject({ kind: "binary", error: expect.stringContaining("EBUSY") });
		expect(gone).toBeNull();
	});

	// Needs the update (fresh.ts) to store `content.error` as the row's parse_error: the file is then listed with its error.
	test("the error of an unreadable file is kept in its row", async () => {
		await world.write("bad.ts", "function bad\n");

		const { store } = await update(failingRuntime("readRange", "EACCES", "bad.ts"));

		expect(rowOf(store, "bad.ts")?.parseError).toContain("EACCES");
	});
});

describe("map git: no network and one output form", () => {
	test("every git call of the map runs with lazy fetching and prompts switched off", async () => {
		await world.write("a.ts", "function a\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "one"]);
		const seen: { args: readonly string[]; environment: Record<string, string> | undefined }[] = [];
		const watching: MapRuntime = { ...world.runtime, process: { ...world.runtime.process, run: async (command, args, options) => { if (command === "git") seen.push({ args, environment: options?.environment }); return world.runtime.process.run(command, args, options); } } };

		const { store } = await update(watching);
		await symbolHistory(watching, store, { path: "a.ts", name: "a", startLine: 1, endLine: 1 });

		expect(seen.length).toBeGreaterThan(4);
		for (const call of seen) {
			expect({ args: call.args[0], lazy: call.environment?.GIT_NO_LAZY_FETCH, prompt: call.environment?.GIT_TERMINAL_PROMPT }).toEqual({ args: call.args[0], lazy: "1", prompt: "0" });
		}
	});

	// A clone that holds the commits and trees but not the old blobs, the shape of `git clone --filter=blob:none`.
	const bloblessClone = async (): Promise<{ clone: string; remote: string; missing: () => number }> => {
		for (const [index, text] of ["function a\n", "function a\nfunction b\n", "function a\nfunction b\nfunction c\n"].entries()) {
			await world.write("a.ts", text);
			world.git(["add", "-A"]);
			world.git(["commit", "-m", `change ${index + 1}`]);
		}
		const remote = `${world.folder}/remote.git`;
		world.git(["clone", "--bare", world.repo, remote], world.folder);
		world.git(["config", "uploadpack.allowFilter", "true"], remote);
		world.git(["config", "uploadpack.allowAnySHA1InWant", "true"], remote);
		const clone = `${world.folder}/clone`;
		world.git(["clone", "--filter=blob:none", `file:///${remote}`, clone], world.folder);
		world.git(["config", "user.name", "Rig Test"], clone);
		world.git(["config", "user.email", "rig-test@example.invalid"], clone);
		const missing = (): number => world.git(["rev-list", "--objects", "--all", "--missing=print"], clone).split(/\r?\n/u).filter((line) => line.startsWith("?")).length;
		return { clone, remote, missing };
	};

	test("the history of a partial clone is built without fetching a blob", async () => {
		const { clone, missing } = await bloblessClone();
		const before = missing();
		expect(before).toBeGreaterThan(0);

		const { store } = await update(world.runtime, clone);

		expect(missing()).toBe(before);
		expect(pathHistory(store, "a.ts", 10).commits.map((commit) => commit.subject)).toEqual(["change 3", "change 2", "change 1"]);
		expect(store.anyUnfinished([HISTORY_SCOPE, worktreeScope(HISTORY_SCOPE, store.repo.worktreeKey)])).toBe(false);
	});

	test("with the remote gone the history of a partial clone is still built, and the next update has nothing left to do", async () => {
		const { clone, remote } = await bloblessClone();
		await rm(remote, { recursive: true, force: true });

		const first = await update(world.runtime, clone);
		const second = await update(world.runtime, clone);

		expect(pathHistory(first.store, "a.ts", 10).total).toBe(3);
		expect(pathHistory(second.store, "a.ts", 10).total).toBe(3);
		expect(first.store.anyUnfinished([HISTORY_SCOPE, worktreeScope(HISTORY_SCOPE, first.store.repo.worktreeKey)])).toBe(false);
	});

	test("a user's colour setting does not change what the map reads from `git diff`", async () => {
		const source = (extra: string): string => `${extra}export function alpha() {\n\treturn 1;\n}\n`;
		await world.write("m.ts", source(""));
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "alpha"]);
		world.git(["config", "color.ui", "always"]);
		world.git(["config", "color.diff", "always"]);
		await world.write("m.ts", source("// one\n// two\n"));
		const { store } = await update();

		const result = await symbolHistory(world.runtime, store, { path: "m.ts", name: "alpha", startLine: 3, endLine: 5 });

		if (!result.ok) throw new Error(result.error.message);
		expect(result.value.commits.map((commit) => commit.subject)).toEqual(["alpha"]);
		expect(result.value.uncommittedInRange).toBe(false);
	});
});

describe("map answers: every list is bounded", () => {
	const NAMESAKES = 200;

	const seedNamesakes = async (): Promise<MapStore> => {
		for (let index = 0; index < NAMESAKES; index += 1) await world.write(`src/m${String(index).padStart(3, "0")}.ts`, "function render\n");
		return (await update()).store;
	};

	const stubResolver = (precision: PreciseResult["precision"]): PreciseResolver & { calls: number[] } => {
		const calls: number[] = [];
		return {
			calls,
			references: async (_store, _runtime, symbolId) => {
				calls.push(symbolId);
				return { symbol: { id: symbolId, name: "render", path: "", startLine: 1 }, precision, reason: precision === "precise" ? null : "language", references: [], cached: false };
			},
			sawStaleText: () => false,
			dispose: () => undefined,
		};
	};

	for (const precision of ["by-name", "precise"] as const) {
		test(`callers of a name defined in ${NAMESAKES} files asks the resolver a bounded number of times (${precision})`, async () => {
			const store = await seedNamesakes();
			const rows = definitionsOf(store, "render", null);
			expect(rows).toHaveLength(NAMESAKES);
			const resolver = stubResolver(precision);

			const answer = await callersAnswer(store, world.runtime, resolver, rows, null);

			expect(resolver.calls.length).toBeLessThanOrEqual(CAPS.callerNamesakes);
			expect(answer.groups.length).toBeLessThanOrEqual(CAPS.callerGroups);
			for (const group of answer.groups) expect(group.targets.length).toBeLessThanOrEqual(CAPS.callerNamesakes);
			expect(answer.unresolved.items.length).toBeLessThanOrEqual(CAPS.callerUnresolved);
			expect(answer.unresolved.total + resolver.calls.length).toBe(NAMESAKES);
			expect(answer.unresolved.items[0]).toMatchObject({ name: "render", line: 1 });
			expect(JSON.stringify(answer).length).toBeLessThan(12_000);
			const text = renderCallers(messagesFor("en").map, answer);
			expect(text.split("\n").length).toBeLessThan(60);
			expect(text).toContain(`${answer.unresolved.total} more definitions`);
		});
	}

	test("--limit shortens the list of definitions that were not asked about, and never the number of questions", async () => {
		const store = await seedNamesakes();
		const resolver = stubResolver("by-name");

		const answer = await callersAnswer(store, world.runtime, resolver, definitionsOf(store, "render", null), 3);

		expect(answer.unresolved.items).toHaveLength(3);
		expect(resolver.calls.length).toBeLessThanOrEqual(CAPS.callerNamesakes);
	});

	test("the commands print bounded text and JSON for a name defined in many files", async () => {
		const count = 120;
		for (let index = 0; index < count; index += 1) await world.write(`pkg/m${String(index).padStart(3, "0")}.py`, "def render():\n    return 1\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "many"]);
		const ports: RuntimePorts = world.ports;
		const run = async (args: string[]): Promise<string> => {
			const lines: string[] = [];
			const code = await runCli(args, (line) => lines.push(line), ports);
			expect(code).toBe(0);
			return lines.join("\n");
		};

		for (const command of ["callers", "symbol"]) {
			const json = await run(["map", command, "render", "--json"]);
			const text = await run(["map", command, "render"]);
			expect(json.length).toBeLessThan(20_000);
			expect(text.split("\n").length).toBeLessThan(80);
		}
		const callers = JSON.parse(await run(["map", "callers", "render", "--json"])) as { unresolved: { total: number; items: unknown[] } };
		expect(callers.unresolved.items.length).toBeLessThanOrEqual(CAPS.callerUnresolved);
		expect(callers.unresolved.total).toBeGreaterThan(CAPS.callerUnresolved);
	}, 60_000);
});
