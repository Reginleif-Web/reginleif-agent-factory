import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import type { MapStore } from "../src/map/store.js";
import type { LanguageParser, ParseOutput } from "../src/map/parser.js";
import type { PreciseResult } from "../src/map/precise.js";
import type { MapWorld } from "./helpers/map-world.js";

import { MAP_UNKNOWN_SYMBOL, runMapCommand } from "../src/commands/map.js";
import { ensureFresh } from "../src/map/fresh.js";
import { createPreciseResolver, loadTypeScript } from "../src/map/precise.js";
import { createCountingParser, createMapWorld, useMapTestTimeout } from "./helpers/map-world.js";

useMapTestTimeout();

// One principle: every stored derived fact is invalidated by every input it depends on, and an answer is computed from one consistent
// state of the map. Each test names a stored fact (or an answer) and changes one of its inputs.

let world: MapWorld;

beforeEach(async () => { world = await createMapWorld(); });
afterEach(async () => { await world.dispose(); });

const open = async (options: Parameters<typeof ensureFresh>[2] = {}, cwd: string = world.repo): Promise<MapStore> => {
	const result = await ensureFresh(world.runtime, cwd, options);
	if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
	return world.track(result.value);
};

const commitAll = (message = "commit"): void => {
	world.git(["add", "-A"]);
	world.git(["commit", "-m", message]);
};

// ---- a worktree re-created at the same path ---------------------------------------------------------------------------------------

describe("per-worktree state dies with the worktree", () => {
	test("a worktree removed, pruned and added again at the same path reads its history again", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		commitAll("first");
		const second = `${world.folder}/second`;
		world.git(["worktree", "add", second, "-b", "other"]);
		const parser = createCountingParser();
		const before = await open({ parser }, second);
		const key = before.repo.worktreeKey;
		const members = (store: MapStore): number => (store.db.query("SELECT COUNT(*) AS n FROM commit_members m JOIN worktrees w ON w.id = m.worktree_id WHERE w.key = ?").get(key) as { n: number }).n;
		expect(members(before)).toBe(1);
		world.git(["worktree", "remove", "--force", second]);

		await world.write("b.ts", "function bravo() {}\n");
		const main = await open({ parser });

		// Nothing keyed on the removed worktree survives its row: build states and meta alike.
		expect(main.db.query("SELECT scope FROM build_state WHERE scope LIKE ?").all(`%:${key}`)).toEqual([]);
		expect(main.db.query("SELECT key FROM meta WHERE key LIKE ?").all(`%:${key}`)).toEqual([]);

		world.git(["worktree", "add", second, "-b", "other-again"]);
		const again = await open({ parser }, second);

		expect(again.repo.worktreeKey).toBe(key);
		expect(members(again)).toBe(1);
		expect((again.db.query("SELECT COUNT(*) AS n FROM file_history fh JOIN worktrees w ON w.id = fh.worktree_id WHERE w.key = ?").get(key) as { n: number }).n).toBe(1);
	});

	test("state left behind for a key whose worktree row is gone is not inherited by a new row", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		commitAll();
		const parser = createCountingParser();
		const store = await open({ parser });
		const key = store.repo.worktreeKey;
		// A worktree row removed by anything else than the prune (an older version, a crash between two statements).
		store.db.query("DELETE FROM worktrees").run();
		expect(store.db.query("SELECT scope FROM build_state WHERE scope LIKE ?").all(`%:${key}`).length).toBeGreaterThan(0);

		const rebuilt = await open({ parser });

		expect((rebuilt.db.query("SELECT COUNT(*) AS n FROM commit_members").get() as { n: number }).n).toBe(1);
		expect((rebuilt.db.query("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n).toBe(1);
	});
});

// ---- resolved edges follow their inputs -------------------------------------------------------------------------------------------

describe("resolved import edges are re-resolved when their inputs change", () => {
	const resolved = (store: MapStore): Record<string, string | null> =>
		Object.fromEntries((store.db.query("SELECT f.path AS from_path, e.target AS target, t.path AS resolved FROM edges e JOIN files f ON f.id = e.file_id LEFT JOIN files t ON t.id = e.to_file_id WHERE e.kind = 'import' ORDER BY f.path, e.target").all() as { from_path: string; target: string; resolved: string | null }[]).map((row) => [`${row.from_path} ${row.target}`, row.resolved]));

	test("`./a` that resolved to a/index.ts follows a new a.ts, and back when it goes", async () => {
		await world.write("src/main.ts", 'import { x } from "./a";\nexport function f(): number {\n  return x();\n}\n');
		await world.write("src/a/index.ts", "export function x(): number {\n  return 1;\n}\n");
		let store = await open();
		expect(resolved(store)).toEqual({ "src/main.ts ./a": "src/a/index.ts" });

		await world.write("src/a.ts", "export function x(): number {\n  return 2;\n}\n");
		store = await open();
		expect(resolved(store)["src/main.ts ./a"]).toBe("src/a.ts");

		await world.remove("src/a.ts");
		store = await open();
		expect(resolved(store)["src/main.ts ./a"]).toBe("src/a/index.ts");
	});

	test('an include that resolved up the tree follows a header added beside the file', async () => {
		await world.write("util.h", "int util(void);\n");
		await world.write("src/main.c", '#include "util.h"\nint main(void) {\n  return util();\n}\n');
		let store = await open();
		expect(resolved(store)).toEqual({ "src/main.c util.h": "util.h" });

		await world.write("src/util.h", "int util(void);\n");
		store = await open();

		expect(resolved(store)["src/main.c util.h"]).toBe("src/util.h");
	});

	test("a Go import follows the module path of go.mod when go.mod changes", async () => {
		await world.write("go.mod", "module example.com/m\n\ngo 1.22\n");
		await world.write("main.go", 'package main\n\nimport "example.com/m/pkg"\n\nfunc main() { pkg.P() }\n');
		await world.write("pkg/p.go", "package pkg\n\nfunc P() {}\n");
		let store = await open();
		expect(resolved(store)).toEqual({ "main.go example.com/m/pkg": "pkg/p.go" });

		await world.write("go.mod", "module example.com/other\n\ngo 1.22\n");
		store = await open();

		expect(resolved(store)["main.go example.com/m/pkg"]).toBeNull();
	});
});

// ---- precise edges and the program they were computed under -----------------------------------------------------------------------

const FUNCTION_LINE = /^(export )?function (\w+)\(/u;
const CALL = /\b(\w+)\(/gu;
const KEYWORDS = new Set(["function", "if", "for", "while", "return", "switch"]);

const testParser: LanguageParser = {
	version: "consistency-test-1",
	supports: (language) => language === "typescript" || language === "javascript",
	parse: async ({ text }): Promise<ParseOutput> => {
		const lines = text.split("\n");
		const output: ParseOutput = { symbols: [], edges: [] };
		let current = -1;
		lines.forEach((line, index) => {
			const declared = FUNCTION_LINE.exec(line);
			if (declared?.[2] !== undefined) {
				let end = index;
				while (end < lines.length - 1 && !(lines[end] ?? "").startsWith("}")) end += 1;
				output.symbols.push({ name: declared[2], kind: "function", startLine: index + 1, endLine: end + 1, parent: null, exported: declared[1] !== undefined });
				current = output.symbols.length - 1;
			}
			if (line.startsWith("import ") || line.startsWith("export {")) return;
			for (const match of line.matchAll(CALL)) {
				const name = match[1];
				if (name === undefined || KEYWORDS.has(name) || (declared !== null && declared[2] === name)) continue;
				output.edges.push({ kind: "call", from: current >= 0 && index + 1 <= (output.symbols[current]?.endLine ?? 0) ? current : null, target: name, line: index + 1 });
			}
		});
		return output;
	},
};

const A_TS = "export function process(x: number): number {\n  return x + 1;\n}\n";
const B_TS = "export function process(x: number): number {\n  return x * 2;\n}\n";

const symbolId = (db: MapStore, path: string, name: string): number => {
	const row = db.db.query("SELECT s.id AS id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.name = ?").get(path, name) as { id: number } | null;
	if (row === null) throw new Error(`no symbol ${name} in ${path}`);
	return row.id;
};
const preciseEdges = (db: MapStore): { path: string; line: number; to: number | null }[] =>
	(db.db.query("SELECT f.path AS path, e.line AS line, e.to_symbol_id AS to_symbol_id FROM edges e JOIN files f ON f.id = e.file_id WHERE e.precise = 1 ORDER BY f.path, e.line").all() as { path: string; line: number; to_symbol_id: number | null }[]).map((edge) => ({ path: edge.path, line: edge.line, to: edge.to_symbol_id }));
const sites = (result: PreciseResult | null): string[] => (result?.references ?? []).map((reference) => `${reference.path}:${reference.line}:${reference.kind}`);

describe("precise edges and answers follow the program they were computed under", () => {
	test("a precise edge is dropped when a file it does not touch, but that decides what it resolves to, changes", async () => {
		await world.write("a.ts", A_TS);
		await world.write("b.ts", B_TS);
		await world.write("lib.ts", 'export { process } from "./a";\n');
		await world.write("use.ts", 'import { process } from "./lib";\nexport function use(): number {\n  return process(1);\n}\n');
		let db = await open({ parser: testParser });
		const resolver = createPreciseResolver();
		await resolver.references(db, world.runtime, symbolId(db, "a.ts", "process"));
		expect(preciseEdges(db)).toEqual([{ path: "use.ts", line: 3, to: symbolId(db, "a.ts", "process") }]);

		// The barrel now re-exports the other module: `use.ts` and `a.ts` are untouched, yet the edge into a.ts is no longer true.
		await world.write("lib.ts", 'export { process } from "./b";\n');
		db = await open({ parser: testParser });

		expect(preciseEdges(db)).toEqual([]);
		const ofB = await resolver.references(db, world.runtime, symbolId(db, "b.ts", "process"));
		expect(sites(ofB).filter((site) => site.includes(":call"))).toEqual(["use.ts:3:call"]);
		expect(preciseEdges(db)).toEqual([{ path: "use.ts", line: 3, to: symbolId(db, "b.ts", "process") }]);
		resolver.dispose();
	});

	test("an edge written for a program that changed while the question ran is not written", async () => {
		await world.write("a.ts", A_TS);
		await world.write("use.ts", 'import { process } from "./a";\nexport function use(): number {\n  return process(1);\n}\n');
		await world.write("other.ts", "export const one = 1;\n");
		const db = await open({ parser: testParser });
		const other = new Database(db.path);
		other.run("PRAGMA busy_timeout = 5000");
		// Another process's update lands after the compiler answered and before the edges are written: a third file is replaced.
		const resolver = createPreciseResolver({ beforeWrite: () => { other.run("UPDATE files SET hash = 'changed-elsewhere' WHERE path = 'other.ts'"); } });

		const result = await resolver.references(db, world.runtime, symbolId(db, "a.ts", "process"));

		expect(result?.precision).toBe("precise");
		expect(preciseEdges(db)).toEqual([]);
		other.close();
		resolver.dispose();
	});

	test("edges are written with the ids of their own transaction: a use-site symbol that vanished does not break the write", async () => {
		await world.write("a.ts", A_TS);
		await world.write("use.ts", 'import { process } from "./a";\nexport function use(): number {\n  const f = process;\n  return f(1);\n}\n');
		const db = await open({ parser: testParser });
		const other = new Database(db.path);
		other.run("PRAGMA busy_timeout = 5000");
		other.run("PRAGMA foreign_keys = ON");
		// The reference at use.ts:3 is one the parser did not report, so it becomes a new edge from the enclosing symbol `use`.
		let hooked = 0;
		const resolver = createPreciseResolver({ beforeWrite: () => { hooked += 1; other.run("DELETE FROM symbols WHERE file_id = (SELECT id FROM files WHERE path = 'use.ts')"); } });

		const result = await resolver.references(db, world.runtime, symbolId(db, "a.ts", "process"));

		expect(hooked).toBe(1);
		expect(result?.precision).toBe("precise");
		// The use the parser did not see is an edge of the map, from no symbol (its enclosing symbol is gone).
		expect(db.db.query("SELECT e.line AS line, e.from_symbol_id AS fromSymbol, e.inferred AS inferred FROM edges e JOIN files f ON f.id = e.file_id WHERE f.path = 'use.ts' AND e.precise = 1").all()).toEqual([{ line: 3, fromSymbol: null, inferred: 1 }]);
		expect(db.db.query("SELECT COUNT(*) AS n FROM edges WHERE from_symbol_id IS NOT NULL AND from_symbol_id NOT IN (SELECT id FROM symbols)").get()).toEqual({ n: 0 });
		other.close();
		resolver.dispose();
	});

	test("text on disk that differs from the hash the map holds is neither cached under that hash nor answered as precise", async () => {
		await world.write("a.ts", A_TS);
		await world.write("use.ts", 'import { process } from "./a";\nexport function use(): number {\n  return process(1);\n}\n');
		const db = await open({ parser: testParser });
		// An edit after the map was brought up to date.
		await world.write("use.ts", 'import { process } from "./a";\n\nexport function use(): number {\n  return process(1) + process(2);\n}\n');
		const resolver = createPreciseResolver();

		const result = await resolver.references(db, world.runtime, symbolId(db, "a.ts", "process"));

		expect(result?.precision).toBe("by-name");
		expect(db.db.query("SELECT COUNT(*) AS n FROM precise_results").get()).toEqual({ n: 0 });
		expect(preciseEdges(db)).toEqual([]);
		expect(resolver.sawStaleText()).toBe(true);

		// Once the map has seen the edit, the same question is precise and is cached under the new content.
		const refreshed = await open({ parser: testParser });
		const second = createPreciseResolver();
		const after = await second.references(refreshed, world.runtime, symbolId(refreshed, "a.ts", "process"));
		expect(after?.precision).toBe("precise");
		expect(sites(after).filter((site) => site.includes(":call"))).toEqual(["use.ts:4:call", "use.ts:4:call"]);
		expect(refreshed.db.query("SELECT COUNT(*) AS n FROM precise_results").get()).toEqual({ n: 1 });
		resolver.dispose();
		second.dispose();
	});
});

// ---- an answer is one state of the map --------------------------------------------------------------------------------------------

describe("the program never reads the repository outside the map", () => {
	test("a file under the worktree that the map does not list (ignored by git, or reached through a link) is not part of the program", async () => {
		await world.write(".gitignore", "ignored.ts\n");
		await world.write("a.ts", A_TS);
		await world.write("use.ts", 'import { process } from "./a";\nimport { other } from "./ignored";\nexport function use(): number {\n  return process(1) + other();\n}\n');
		// On disk, in the worktree, but not in the map.
		await world.write("ignored.ts", 'import { process } from "./a";\nexport function other(): number {\n  return process(7);\n}\n');
		const db = await open({ parser: testParser });
		const resolver = createPreciseResolver();

		const result = await resolver.references(db, world.runtime, symbolId(db, "a.ts", "process"));

		expect(result?.precision).toBe("precise");
		expect(sites(result).filter((site) => site.includes(":call"))).toEqual(["use.ts:4:call"]);
		expect(sites(result).some((site) => site.startsWith("ignored.ts"))).toBe(false);
		resolver.dispose();
	});
});

describe("the generation of the map", () => {
	test("every transaction advances it, from any connection; a derived write does not", async () => {
		await world.write("a.ts", A_TS);
		const db = await open({ parser: testParser });
		const other = new Database(db.path);
		other.run("PRAGMA busy_timeout = 5000");
		const before = db.generation();

		db.derivedTransaction(() => { db.db.query("INSERT INTO meta (key, value) VALUES ('probe', '1')").run(); });
		expect(db.generation()).toBe(before);

		other.run("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'generation'");
		expect(db.generation()).toBe(before + 1);
		db.transaction(() => { db.db.query("UPDATE meta SET value = 'probe' WHERE key = 'probe'").run(); });
		expect(db.generation()).toBe(before + 2);
		other.close();
	});
});

describe("an answer is computed from one consistent state", () => {
	const UTIL_TS = "export function process(x: number): number {\n  return x + 1;\n}\n";
	const A_USE = 'import { process } from "./util";\nexport function useA(): number {\n  return process(1);\n}\n';

	test("an update that lands during a warm answer is not mixed into it: the answer is recomputed from the new map", async () => {
		await world.write("util.ts", UTIL_TS);
		await world.write("a.ts", A_USE);
		commitAll();
		(await open()).close();
		let updated = 0;
		const duringAnswer = {
			precise: {
				loader: async () => {
					// The compiler is about to be loaded, so the answer is mid-way and the map was fresh when it started.
					if (updated === 0) {
						updated += 1;
						await world.write("util.ts", "export function renamed(x: number): number {\n  return x + 1;\n}\n");
						const result = await ensureFresh(world.runtime, world.repo);
						if (!result.ok) throw new Error(result.error.message);
						result.value.close();
					}
					return loadTypeScript();
				},
			},
		};

		const answer = await runMapCommand(world.ports, "callers", { args: ["process"], json: true, limit: null }, () => undefined, duringAnswer);

		// From the new map `process` is not a symbol any more; the old answer (callers of a function that is gone, or an empty list of
		// groups) must not be what comes back.
		expect(updated).toBe(1);
		expect(answer.ok).toBe(false);
		if (!answer.ok) expect(answer.error.code).toBe(MAP_UNKNOWN_SYMBOL);
	}, 60_000);

	test("an edit on disk that the map has not seen when a precise answer starts is brought into the map first", async () => {
		await world.write("util.ts", UTIL_TS);
		await world.write("a.ts", A_USE);
		commitAll();
		(await open()).close();
		let edited = false;
		const deps = {
			precise: {
				loader: async () => {
					if (!edited) {
						edited = true;
						await world.write("a.ts", `${A_USE}export function useA2(): number {\n  return process(2);\n}\n`);
					}
					return loadTypeScript();
				},
			},
		};

		const answer = await runMapCommand(world.ports, "callers", { args: ["process"], json: true, limit: null }, () => undefined, deps);

		expect(answer.ok).toBe(true);
		if (!answer.ok || answer.value.kind !== "json") return;
		const groups = (answer.value.value as unknown as { groups: { precision: string; uses: { items: { path: string; line: number }[] } }[] }).groups;
		expect(groups).toHaveLength(1);
		expect(groups[0]?.precision).toBe("precise");
		expect(groups[0]?.uses.items.map((use) => `${use.path}:${use.line}`)).toEqual(["a.ts:3", "a.ts:6"]);
	}, 60_000);
});
