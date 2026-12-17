import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ProgressEvent } from "../src/output.js";
import type { RuntimePorts } from "../src/ports.js";
import type { MapWorld } from "./helpers/map-world.js";

import { parseCommand, runCli } from "../src/cli.js";
import { CAPS } from "../src/map/answers.js";
import { databasePaths } from "../src/map/store.js";
import { discoverRepository } from "../src/map/git.js";
import { createMapWorld, outsideAnyRepository, useMapTestTimeout } from "./helpers/map-world.js";

useMapTestTimeout();

// `raf map` end to end through runCli on real git repositories in temporary folders, with the real tree-sitter parser and the real
// TypeScript compiler. One shared world holds the fixture most tests read; the tests that change a repository make their own.

const TIMEOUT_MS = 60_000;

const UTIL_TS = "export function process(x: number): number {\n  return x + 1;\n}\n\nexport class Box {\n  open(): number {\n    return process(2);\n  }\n}\n";
const A_TS = 'import { process } from "./util";\nexport function useA(): number {\n  return process(1);\n}\n';
const OTHER_TS = 'function process(y: string): string {\n  return y;\n}\nexport function useOther(): string {\n  return process("x");\n}\n';
const SCRIPT_PY = "def helper():\n    return 1\n\n\ndef run():\n    return helper()\n";

type Run = { code: number; lines: string[]; text: string; progress: ProgressEvent[] };

const run = async (ports: RuntimePorts, args: string[]): Promise<Run> => {
	const lines: string[] = [];
	const progress: ProgressEvent[] = [];
	const code = await runCli(args, (line) => lines.push(line), ports, undefined, (event) => progress.push(event));
	return { code, lines, text: lines.join("\n"), progress };
};

// The `--json` answer of a command: the one JSON object on stdout.
const asJson = async (ports: RuntimePorts, args: string[]): Promise<any> => {
	const result = await run(ports, [...args, "--json"]);
	expect(result.code).toBe(0);
	expect(result.lines).toHaveLength(1);
	return JSON.parse(result.lines[0] ?? "null");
};

const commit = (world: MapWorld, message: string): void => {
	world.git(["add", "-A"]);
	world.git(["commit", "-m", message]);
};

const seedFixture = async (world: MapWorld): Promise<void> => {
	await world.write("src/util.ts", UTIL_TS);
	await world.write("src/a.ts", A_TS);
	commit(world, "add util and a");
	await world.write("src/util.ts", `${UTIL_TS}// v2\n`);
	await world.write("src/a.ts", `${A_TS}// v2\n`);
	commit(world, "restore session after reboot");
	await world.write("src/util.ts", `${UTIL_TS}// v3\n`);
	await world.write("src/a.ts", `${A_TS}// v3\n`);
	commit(world, "tune process");
	await world.write("src/other.ts", OTHER_TS);
	await world.write("script.py", SCRIPT_PY);
	commit(world, "add other and a python script");
};

let shared: MapWorld;
const extraWorlds: MapWorld[] = [];
const extraFolders: string[] = [];

const freshWorld = async (): Promise<MapWorld> => {
	const world = await createMapWorld();
	extraWorlds.push(world);
	return world;
};

beforeAll(async () => {
	shared = await createMapWorld();
	await seedFixture(shared);
}, TIMEOUT_MS);

afterAll(async () => {
	await shared.dispose();
	for (const world of extraWorlds) await world.dispose();
	for (const folder of extraFolders) await rm(folder, { recursive: true, force: true });
});

describe("raf map: arguments", () => {
	test("every subcommand parses, and a wrong argument list is the usage error", async () => {
		expect(parseCommand(["map", "find", "session", "restore", "--limit", "5", "--json"])).toMatchObject({ ok: true, command: { name: "map", subcommand: "find", args: ["session", "restore"], limit: 5, json: true } });
		expect(parseCommand(["map", "status"])).toMatchObject({ ok: true, command: { subcommand: "status", args: [], json: false, limit: null } });
		for (const bad of [["map"], ["map", "bogus"], ["map", "find"], ["map", "file"], ["map", "file", "a", "b"], ["map", "status", "x"], ["map", "find", "x", "--limit"], ["map", "find", "x", "--limit", "0"], ["map", "find", "x", "--limit", "abc"], ["map", "find", "x", "--bogus"], ["map", "find", "x", "--json", "--json"]]) {
			expect({ args: bad, ok: parseCommand(bad).ok }).toEqual({ args: bad, ok: false });
			const result = await run(shared.ports, bad);
			expect(result.code).not.toBe(0);
			expect(JSON.parse(result.lines[0] ?? "null")).toMatchObject({ error: { code: "usage" } });
		}
	});
});

describe("raf map: text and --json carry the same data", () => {
	test("find: one ranked list of symbols, files and commits; the text has a line per hit in the same order", async () => {
		const data = await asJson(shared.ports, ["map", "find", "process"]);
		const text = (await run(shared.ports, ["map", "find", "process"])).text.split("\n");
		expect(text.length).toBe(data.hits.length);
		expect(data.hits.map((hit: { kind: string }) => hit.kind)).toContain("symbol");
		expect(data.hits.map((hit: { kind: string }) => hit.kind)).toContain("commit");
		data.hits.forEach((hit: any, index: number) => {
			const line = text[index] ?? "";
			if (hit.kind === "symbol") expect(line.startsWith(`${hit.path}:${hit.line}`) && line.includes(hit.name)).toBe(true);
			else if (hit.kind === "file") expect(line.startsWith(hit.path)).toBe(true);
			else expect(line.includes(hit.hash.slice(0, 7)) && line.includes(hit.subject)).toBe(true);
		});
		// The namesake functions come before the commit that only mentions the word.
		const kinds: string[] = data.hits.map((hit: { kind: string }) => hit.kind);
		expect(kinds.lastIndexOf("symbol")).toBeLessThan(kinds.indexOf("commit"));
	}, TIMEOUT_MS);

	test("find ranks a symbol that matches every word above one that matches a word, and finds a file by its path", async () => {
		const data = await asJson(shared.ports, ["map", "find", "use other"]);
		expect(data.hits[0]).toMatchObject({ kind: "symbol", name: "useOther", path: "src/other.ts", line: 4 });
		const byPath = await asJson(shared.ports, ["map", "find", "script"]);
		expect(byPath.hits).toContainEqual({ kind: "file", path: "script.py" });
	}, TIMEOUT_MS);

	test("file: symbols nested with ranges, imports resolved or by name, importers, commits and co-changed files", async () => {
		const data = await asJson(shared.ports, ["map", "file", "src/util.ts"]);
		expect(data.symbols.items.map((symbol: any) => `${symbol.depth}:${symbol.kind}:${symbol.name}:${symbol.line}-${symbol.endLine}`)).toEqual(["0:function:process:1-3", "0:class:Box:5-9", "1:method:open:6-8"]);
		expect(data.importers.items).toEqual([{ path: "src/a.ts", line: 1 }]);
		expect(data.commits.total).toBe(3);
		expect(data.related.items.map((file: any) => file.path)).toEqual(["src/a.ts"]);
		const text = (await run(shared.ports, ["map", "file", "src/util.ts"])).text;
		expect(text).toContain("1-3 function process");
		expect(text).toContain("  5-9 class Box");
		expect(text).toContain("    6-8 method open");
		expect(text).toContain("src/a.ts:1");
		expect(text).toContain("src/a.ts  3 of 3 commits");
		const importing = await asJson(shared.ports, ["map", "file", "src/a.ts"]);
		expect(importing.imports.items).toEqual([{ target: "./util", line: 1, path: "src/util.ts" }]);
		expect((await run(shared.ports, ["map", "file", "src/a.ts"])).text).toContain("src/util.ts  :1");
	}, TIMEOUT_MS);

	test("symbol: every namesake with kind and place, and callers and calls of each", async () => {
		const data = await asJson(shared.ports, ["map", "symbol", "process"]);
		expect(data.definitions.items.map((symbol: any) => `${symbol.path}:${symbol.line}`)).toEqual(["src/other.ts:1", "src/util.ts:1"]);
		const [other, util] = data.details;
		expect(other.precision).toBe("precise");
		expect(other.callers.items.map((use: any) => `${use.path}:${use.line}:${use.in?.name}`)).toEqual(["src/other.ts:5:useOther"]);
		expect(util.callers.items.map((use: any) => `${use.path}:${use.line}:${use.in?.name}`)).toEqual(["src/a.ts:3:useA", "src/util.ts:7:open"]);
		const text = (await run(shared.ports, ["map", "symbol", "process"])).text;
		expect(text).toContain("process: 2 definitions");
		expect(text).toContain("src/other.ts:1-3  function process");
		expect(text).toContain("src/a.ts:3  call  in useA");
		// A chosen namesake: path:name.
		const chosen = await asJson(shared.ports, ["map", "symbol", "src/util.ts:process"]);
		expect(chosen.definitions.total).toBe(1);
		expect(chosen.details).toHaveLength(1);
	}, TIMEOUT_MS);

	test("symbol: the calls of a TypeScript symbol are precise where the compiler knows the definition", async () => {
		const data = await asJson(shared.ports, ["map", "symbol", "src/a.ts:useA"]);
		const [detail] = data.details;
		expect(detail.callees.items).toEqual([{ name: "process", kind: "call", line: 3, precision: "precise", definitions: [expect.objectContaining({ path: "src/util.ts", line: 1 })], definitionsTotal: 1 }]);
		expect((await run(shared.ports, ["map", "symbol", "src/a.ts:useA"])).text).toContain("src/util.ts:1-3  process  (precise)");
	}, TIMEOUT_MS);

	test("callers: precise for TypeScript, a namesake in another module is not a caller", async () => {
		const data = await asJson(shared.ports, ["map", "callers", "process"]);
		expect(data.groups.map((group: any) => group.precision)).toEqual(["precise", "precise"]);
		const uses = data.groups.map((group: any) => group.uses.items.map((use: any) => `${use.path}:${use.line}`));
		expect(uses).toEqual([["src/other.ts:5"], ["src/a.ts:3", "src/util.ts:7"]]);
		const text = (await run(shared.ports, ["map", "callers", "process"])).text;
		expect(text).toContain("(callers, precise, 2)");
		expect(text).toContain("  src/other.ts:5  call  in useOther");
		expect(text).not.toContain("by name");
	}, TIMEOUT_MS);

	test("callers: an edge of a language without a precise resolver is labelled by name, in text and in JSON", async () => {
		const data = await asJson(shared.ports, ["map", "callers", "helper"]);
		expect(data.groups).toHaveLength(1);
		expect(data.groups[0]).toMatchObject({ precision: "by-name", reason: "language" });
		expect(data.groups[0].uses.items).toEqual([{ path: "script.py", line: 6, kind: "call", in: { name: "run", kind: "function" } }]);
		const text = (await run(shared.ports, ["map", "callers", "helper"])).text;
		expect(text).toContain("by name");
		expect(text).toContain("script.py:6  call  in run");
		const symbol = await asJson(shared.ports, ["map", "symbol", "run"]);
		expect(symbol.details[0].callees.items[0]).toMatchObject({ name: "helper", precision: "by-name", definitionsTotal: 1 });
		expect((await run(shared.ports, ["map", "symbol", "run"])).text).toContain("helper  script.py:1-2  (by name)");
	}, TIMEOUT_MS);

	test("callers: uses in the code come before uses in tests, so the cap cuts tests first", async () => {
		const world = await freshWorld();
		await world.write("src/lib.ts", "export function lib(): number {\n  return 1;\n}\n");
		await world.write("src/user.ts", 'import { lib } from "./lib";\nexport function user(): number {\n  return lib();\n}\n');
		await world.write("__tests__/lib.test.ts", 'import { lib } from "../src/lib";\nexport function check(): number {\n  return lib();\n}\n');
		commit(world, "lib, user and a test");
		const data = await asJson(world.ports, ["map", "callers", "lib"]);
		expect(data.groups[0].uses.items.map((use: any) => use.path)).toEqual(["src/user.ts", "__tests__/lib.test.ts"]);
		const capped = await asJson(world.ports, ["map", "callers", "lib", "--limit", "1"]);
		expect(capped.groups[0].uses).toMatchObject({ total: 2, more: 1, items: [{ path: "src/user.ts" }] });
		// `find` puts the same code ahead of its test file for the same words.
		const found = await asJson(world.ports, ["map", "find", "lib"]);
		expect(found.hits[0]).toMatchObject({ kind: "symbol", path: "src/lib.ts" });
		const files = found.hits.filter((hit: { kind: string }) => hit.kind === "file").map((hit: { path: string }) => hit.path);
		expect(files).toEqual(["src/lib.ts", "__tests__/lib.test.ts"]);
	}, TIMEOUT_MS);

	test("history: a file's commits, and a symbol's commits over its current range", async () => {
		const file = await asJson(shared.ports, ["map", "history", "src/util.ts"]);
		expect(file.target).toBe("file");
		expect(file.commits.items.map((item: any) => item.subject)).toEqual(["tune process", "restore session after reboot", "add util and a"]);
		const text = (await run(shared.ports, ["map", "history", "src/util.ts"])).text.split("\n");
		expect(text[0]).toBe("src/util.ts: 3 commits");
		expect(text[1]).toContain(file.commits.items[0].hash.slice(0, 7));
		expect(text[1]).toContain("tune process");
		const symbol = await asJson(shared.ports, ["map", "history", "src/util.ts:process"]);
		expect(symbol.target).toBe("symbol");
		expect(symbol.entries[0].commits.items.map((item: any) => item.subject)).toEqual(["add util and a"]);
		expect((await run(shared.ports, ["map", "history", "src/util.ts:process"])).text).toContain("process src/util.ts:1-3: 1 commit");
	}, TIMEOUT_MS);

	test("related: files that change with the path, with counts", async () => {
		const data = await asJson(shared.ports, ["map", "related", "src/a.ts"]);
		expect(data).toMatchObject({ path: "src/a.ts", commits: 3, files: { total: 1, more: 0 } });
		expect(data.files.items[0]).toMatchObject({ path: "src/util.ts", commits: 3, fileCommits: 3 });
		const text = (await run(shared.ports, ["map", "related", "src/a.ts"])).text.split("\n");
		expect(text[0]).toBe("src/a.ts changed in 3 commits; changed together with:");
		expect(text[1]).toMatch(/^ {2}src\/util\.ts {2}3 of 3 commits, last \d{4}-\d{2}-\d{2}$/u);
	}, TIMEOUT_MS);

	test("the default output is text on stdout in one write, and the failure is always the JSON error object", async () => {
		const result = await run(shared.ports, ["map", "find", "process"]);
		expect(result.lines).toHaveLength(1);
		expect(() => JSON.parse(result.text)).toThrow();
		const missing = await run(shared.ports, ["map", "file", "no/such/file.ts"]);
		expect(missing.code).not.toBe(0);
		expect(JSON.parse(missing.text)).toMatchObject({ error: { code: "map-unknown-path" } });
		const noSymbol = await run(shared.ports, ["map", "callers", "nothingByThisName"]);
		expect(JSON.parse(noSymbol.text)).toMatchObject({ error: { code: "map-unknown-symbol" } });
		const noSymbolInFile = await run(shared.ports, ["map", "symbol", "src/a.ts:nothingByThisName"]);
		expect(JSON.parse(noSymbolInFile.text)).toMatchObject({ error: { code: "map-unknown-symbol" } });
	}, TIMEOUT_MS);
});

describe("raf map: lists are capped and say how many they left out", () => {
	test("a default cap cuts a long list with '… N more', and --limit overrides it", async () => {
		const world = await freshWorld();
		const total = CAPS.find + 7;
		await world.write("many.ts", Array.from({ length: total }, (_, index) => `export function fn${index}(): number {\n  return ${index};\n}\n`).join("\n"));
		commit(world, "many functions");
		const capped = await run(world.ports, ["map", "find", "fn"]);
		const lines = capped.text.split("\n");
		expect(lines).toHaveLength(CAPS.find + 1);
		expect(lines.at(-1)).toBe("… 7 more");
		expect(await asJson(world.ports, ["map", "find", "fn"])).toMatchObject({ total, more: 7 });
		const limited = (await run(world.ports, ["map", "find", "fn", "--limit", "3"])).text.split("\n");
		expect(limited).toHaveLength(4);
		expect(limited.at(-1)).toBe(`… ${total - 3} more`);
		const all = (await run(world.ports, ["map", "find", "fn", "--limit", String(total + 5)])).text.split("\n");
		expect(all).toHaveLength(total);
		expect(all.some((line) => line.startsWith("…"))).toBe(false);
		// The sections of `file` are capped the same way.
		const file = await run(world.ports, ["map", "file", "many.ts", "--limit", "2"]);
		expect(file.text).toContain(`  … ${total - 2} more`);
		expect((await asJson(world.ports, ["map", "file", "many.ts", "--limit", "2"])).symbols).toMatchObject({ total, more: total - 2 });
	}, TIMEOUT_MS);

	test("each default cap is a positive number, so no list is unbounded", () => {
		for (const [name, value] of Object.entries(CAPS)) expect({ name, ok: Number.isInteger(value) && value > 0 }).toEqual({ name, ok: true });
	});
});

describe("raf map: path arguments", () => {
	test("a path is accepted repo-relative or absolute, with forward or back slashes, from the root or from a folder", async () => {
		const expected = await asJson(shared.ports, ["map", "file", "src/util.ts"]);
		const forms = ["./src/util.ts", "src\\util.ts", `${shared.repo}/src/util.ts`, "src/../src/util.ts"];
		if (process.platform === "win32") forms.push(`${shared.repo.replaceAll("/", "\\")}\\src\\util.ts`, `${shared.repo.toUpperCase()}/src/util.ts`);
		for (const form of forms) expect({ form, data: await asJson(shared.ports, ["map", "file", form]) }).toEqual({ form, data: expected });
		// From a folder of the repository a path relative to that folder names the file too.
		const fromFolder: RuntimePorts = { ...shared.ports, currentDirectory: `${shared.repo}/src` };
		expect(await asJson(fromFolder, ["map", "file", "util.ts"])).toEqual(expected);
		expect(await asJson(fromFolder, ["map", "history", "src/util.ts"])).toEqual(await asJson(shared.ports, ["map", "history", "src/util.ts"]));
		// `path:name` takes the same forms, and an absolute path's drive colon does not confuse it.
		const byAbsolute = await asJson(shared.ports, ["map", "history", `${shared.repo}/src/util.ts:process`]);
		expect(byAbsolute.entries[0].symbol).toMatchObject({ path: "src/util.ts", name: "process" });
	}, TIMEOUT_MS);
});

describe("raf map: status", () => {
	test("before any build it says so and creates nothing; after one it counts files, languages and the last commit", async () => {
		const world = await freshWorld();
		await seedFixture(world);
		const before = await asJson(world.ports, ["map", "status"]);
		expect(before).toMatchObject({ built: false, files: { total: 0 }, lastCommit: null });
		const repo = await discoverRepository(world.runtime, world.repo);
		if (!repo.ok) throw new Error(repo.error.message);
		expect(await world.runtime.fs.modifiedAt(databasePaths(world.runtime, repo.value).database)).toBeNull();
		expect((await run(world.ports, ["map", "status"])).text).toContain("not built yet");

		await run(world.ports, ["map", "find", "process"]);
		const after = await asJson(world.ports, ["map", "status"]);
		expect(after).toMatchObject({ built: true, worktree: world.repo, database: databasePaths(world.runtime, repo.value).database, unfinished: false, withoutGrammar: [], commits: 4 });
		expect(after.files).toEqual({ total: 4, indexed: 4, parseErrors: 0, binary: 0, large: 0, other: 0, pending: 0 });
		expect(after.languages).toEqual([{ language: "typescript", files: 3, grammar: true }, { language: "python", files: 1, grammar: true }]);
		expect(after.lastCommit).toBe(world.git(["rev-parse", "HEAD"]));
		const text = (await run(world.ports, ["map", "status"])).text;
		expect(text).toContain("languages: typescript 3, python 1");
		expect(text).toContain(`last commit seen: ${after.lastCommit.slice(0, 7)}`);
		expect(text).toContain("build: complete");

		// An edit nobody has asked about yet is pending; status does not update the map.
		await world.write("src/new.ts", "export const fresh = 1;\n");
		expect((await asJson(world.ports, ["map", "status"])).files).toMatchObject({ total: 4, pending: 1 });
		await run(world.ports, ["map", "find", "fresh"]);
		expect((await asJson(world.ports, ["map", "status"])).files).toMatchObject({ total: 5, pending: 0 });

		// A build that did not end (its writer died) is shown as such, and the next query finishes it.
		const database = new Database(databasePaths(world.runtime, repo.value).database);
		try { database.run("UPDATE build_state SET unfinished = 1"); } finally { database.close(); }
		const unfinished = await asJson(world.ports, ["map", "status"]);
		expect(unfinished.unfinished).toBe(true);
		expect((await run(world.ports, ["map", "status"])).text).toContain("build: unfinished");
		await run(world.ports, ["map", "find", "fresh"]);
		expect((await asJson(world.ports, ["map", "status"])).unfinished).toBe(false);
	}, TIMEOUT_MS);

	test("a file that does not parse is counted, and a file of an unknown language is not a language", async () => {
		const world = await freshWorld();
		await world.write("ok.ts", "export const ok = 1;\n");
		await world.write("notes.txt", "plain notes\n");
		commit(world, "files");
		await run(world.ports, ["map", "find", "ok"]);
		const status = await asJson(world.ports, ["map", "status"]);
		expect(status.files).toMatchObject({ total: 2, indexed: 1 });
		expect(status.languages).toEqual([{ language: "typescript", files: 1, grammar: true }]);
		const file = await asJson(world.ports, ["map", "file", "notes.txt"]);
		expect(file).toMatchObject({ language: null, noGrammar: false });
		expect((await run(world.ports, ["map", "file", "notes.txt"])).text).toContain("A language the map does not know");
	}, TIMEOUT_MS);
});

describe("raf map: outside a repository and progress", () => {
	test("outside a git repository every command fails with the map's error in the JSON error form", async () => {
		const { folder, restore } = await outsideAnyRepository();
		extraFolders.push(folder);
		try {
			const ports: RuntimePorts = { ...shared.ports, currentDirectory: folder };
			for (const args of [["map", "find", "x"], ["map", "file", "a.ts"], ["map", "status"], ["map", "find", "x", "--json"]]) {
				const result = await run(ports, args);
				expect(result.code).not.toBe(0);
				expect(result.lines).toHaveLength(1);
				expect(JSON.parse(result.text)).toEqual({ error: { code: "map-not-git-repository", message: expect.stringContaining(folder) } });
			}
		} finally { restore(); }
	}, TIMEOUT_MS);

	test("a large first build reports its counts on stderr as progress events and writes nothing else to stdout", async () => {
		const world = await freshWorld();
		const files = 250;
		for (let index = 0; index < files; index += 1) await world.write(`gen/f${index}.ts`, `export const v${index} = ${index};\n`);
		commit(world, "generated files");
		const first = await run(world.ports, ["map", "find", "v7"]);
		const events = first.progress.filter((event) => event.code === "map-files");
		expect(events.length).toBeGreaterThan(0);
		expect(events.at(-1)).toEqual({ code: "map-files", data: { done: files, total: files } });
		expect(first.text).not.toContain("progress");
		expect(first.lines).toHaveLength(1);
	}, TIMEOUT_MS);

	test("a small repository builds without progress lines", async () => {
		const world = await freshWorld();
		await seedFixture(world);
		const result = await run(world.ports, ["map", "find", "process"]);
		expect(result.code).toBe(0);
		expect(result.progress).toEqual([]);
	}, TIMEOUT_MS);
});
