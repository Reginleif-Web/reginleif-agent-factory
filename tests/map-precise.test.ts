import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { MapStore } from "../src/map/store.js";
import type { LanguageParser, ParseOutput } from "../src/map/parser.js";
import type { CompilerLoader, PreciseResult } from "../src/map/precise.js";
import type { MapWorld } from "./helpers/map-world.js";

import { ensureFresh } from "../src/map/fresh.js";
import { createPreciseResolver, loadTypeScript } from "../src/map/precise.js";
import { createMapWorld, useMapTestTimeout } from "./helpers/map-world.js";

useMapTestTimeout();

// A parser for these tests: `[export ]function name(` opens a symbol that ends at the next line starting with `}`, and every
// `name(` that is not a declaration is a by-name call edge from the symbol it sits in. The compiler decides the rest.
const FUNCTION_LINE = /^(export )?function (\w+)\(/u;
const CALL = /\b(\w+)\(/gu;
const KEYWORDS = new Set(["function", "if", "for", "while", "return", "switch"]);

const testParser: LanguageParser = {
	version: "precise-test-1",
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
			if (line.startsWith("import ")) return;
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
const USE_A = 'import { process } from "./a";\nexport function useA(): number {\n  return process(1);\n}\n';
const USE_B = 'import { process } from "./b";\nexport function useB(): number {\n  return process(2);\n}\n';

let world: MapWorld;
let store: MapStore | undefined;

beforeEach(async () => { world = await createMapWorld(); });
afterEach(async () => {
	store = undefined;
	await world.dispose();
});

const refresh = async (): Promise<MapStore> => {
	const result = await ensureFresh(world.runtime, world.repo, { parser: testParser });
	if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
	// Closing the previous connection: one open store per test is enough.
	store?.close();
	store = world.track(result.value);
	return store;
};

const counting = (): { loader: CompilerLoader; loads: () => number } => {
	let loads = 0;
	return {
		loader: async () => {
			loads += 1;
			return loadTypeScript();
		},
		loads: () => loads,
	};
};

const symbolId = (db: MapStore, path: string, name: string): number => {
	const row = db.db.query("SELECT s.id AS id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.name = ?").get(path, name) as { id: number } | null;
	if (row === null) throw new Error(`no symbol ${name} in ${path}`);
	return row.id;
};

const sites = (result: PreciseResult | null): string[] => (result?.references ?? []).map((reference) => `${reference.path}:${reference.line}:${reference.kind}:${reference.enclosing?.name ?? "-"}`);

const preciseEdges = (db: MapStore): { path: string; line: number; to: number | null }[] =>
	db.db.query("SELECT f.path AS path, e.line AS line, e.to_symbol_id AS to_symbol_id FROM edges e JOIN files f ON f.id = e.file_id WHERE e.precise = 1 ORDER BY f.path, e.line").all().map((row) => {
		const edge = row as { path: string; line: number; to_symbol_id: number | null };
		return { path: edge.path, line: edge.line, to: edge.to_symbol_id };
	});

const seedTwoModules = async (): Promise<void> => {
	await world.write("a.ts", A_TS);
	await world.write("b.ts", B_TS);
	await world.write("use-a.ts", USE_A);
	await world.write("use-b.ts", USE_B);
};

describe("map precise references (TypeScript compiler)", () => {
	test("a function with the same name in another module is not a caller", async () => {
		await seedTwoModules();
		const db = await refresh();
		const resolver = createPreciseResolver();

		const ofA = await resolver.references(db, world.runtime, symbolId(db, "a.ts", "process"));
		const ofB = await resolver.references(db, world.runtime, symbolId(db, "b.ts", "process"));

		expect(ofA?.precision).toBe("precise");
		expect(sites(ofA).filter((site) => site.includes(":call:"))).toEqual(["use-a.ts:3:call:useA"]);
		expect(sites(ofB).filter((site) => site.includes(":call:"))).toEqual(["use-b.ts:3:call:useB"]);
		// The import line is a use too, kept apart from the calls.
		expect(sites(ofA)).toContain("use-a.ts:1:import:-");
		// The map's edges: the by-name edge of each call is now tied to its own symbol and nothing else.
		expect(preciseEdges(db)).toEqual([
			{ path: "use-a.ts", line: 3, to: symbolId(db, "a.ts", "process") },
			{ path: "use-b.ts", line: 3, to: symbolId(db, "b.ts", "process") },
		]);
		resolver.dispose();
	});

	test("an uncommitted edit that adds a call is seen; a repeat question is answered from the cache; a changed file invalidates it", async () => {
		await seedTwoModules();
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "base"]);
		const counter = counting();
		const resolver = createPreciseResolver({ loader: counter.loader });
		let db = await refresh();
		const target = (): number => symbolId(db, "a.ts", "process");

		const first = await resolver.references(db, world.runtime, target());
		expect(first?.cached).toBe(false);
		expect(sites(first).filter((site) => site.includes(":call:"))).toEqual(["use-a.ts:3:call:useA"]);

		const again = await resolver.references(db, world.runtime, target());
		expect(again?.cached).toBe(true);
		expect(sites(again)).toEqual(sites(first));
		expect(counter.loads()).toBe(1);

		// Not committed, not even added to git: a new file with a call.
		await world.write("more.ts", 'import { process } from "./a";\nexport function more(): number {\n  return process(3) + process(4);\n}\n');
		db = await refresh();
		const edited = await resolver.references(db, world.runtime, target());
		expect(edited?.cached).toBe(false);
		expect(sites(edited).filter((site) => site.includes(":call:"))).toEqual(["more.ts:3:call:more", "more.ts:3:call:more", "use-a.ts:3:call:useA"]);

		// The caller changes: its call goes away, the answer follows.
		await world.write("use-a.ts", 'import { process } from "./a";\nexport function useA(): number {\n  return 0;\n}\n');
		db = await refresh();
		const changed = await resolver.references(db, world.runtime, target());
		expect(changed?.cached).toBe(false);
		expect(sites(changed).filter((site) => site.includes(":call:"))).toEqual(["more.ts:3:call:more", "more.ts:3:call:more"]);
		expect(preciseEdges(db).filter((edge) => edge.to === target()).map((edge) => edge.path)).toEqual(["more.ts", "more.ts"]);
		// One compiler load served every question.
		expect(counter.loads()).toBe(1);
		resolver.dispose();
	});

	test("a stored answer outlives the process and is not tied to a program: no compiler load, and edges the core reset are written again", async () => {
		await seedTwoModules();
		let db = await refresh();
		const first = createPreciseResolver();
		const before = await first.references(db, world.runtime, symbolId(db, "a.ts", "process"));
		first.dispose();

		// The parser changes its version: every file is parsed again with the same content, so the symbols are new rows and the
		// edges that pointed into them stop being precise, while the content (and so the stored answer) stays the same.
		const reparsed = { ...testParser, version: "precise-test-2" };
		store?.close();
		const result = await ensureFresh(world.runtime, world.repo, { parser: reparsed });
		if (!result.ok) throw new Error(result.error.message);
		store = world.track(result.value);
		db = store;
		expect(preciseEdges(db)).toEqual([]);

		const counter = counting();
		const second = createPreciseResolver({ loader: counter.loader });
		const after = await second.references(db, world.runtime, symbolId(db, "a.ts", "process"));
		expect(after?.cached).toBe(true);
		expect(sites(after)).toEqual(sites(before));
		// The compiler is loaded once (its version is part of the key), but no program is built.
		expect(counter.loads()).toBe(1);
		expect(preciseEdges(db).map((edge) => `${edge.path}:${edge.line}`)).toEqual(["use-a.ts:3"]);
	});

	test("a stored answer is not reused after the compiler's version changes", async () => {
		await seedTwoModules();
		const db = await refresh();
		const withVersion = (version: string): CompilerLoader => async () => ({ ...(await loadTypeScript()), version });
		const target = symbolId(db, "a.ts", "process");

		const old = createPreciseResolver({ loader: withVersion("5.0.0-test") });
		expect((await old.references(db, world.runtime, target))?.cached).toBe(false);
		expect((await old.references(db, world.runtime, target))?.cached).toBe(true);
		old.dispose();

		const same = createPreciseResolver({ loader: withVersion("5.0.0-test") });
		expect((await same.references(db, world.runtime, target))?.cached).toBe(true);
		same.dispose();

		const upgraded = createPreciseResolver({ loader: withVersion("5.0.1-test") });
		expect((await upgraded.references(db, world.runtime, target))?.cached).toBe(false);
		upgraded.dispose();
	});

	test("a question about a symbol of another language never loads the compiler", async () => {
		await world.write("tool.py", "def helper():\n    return 1\n");
		const db = await refresh();
		const worktree = db.findWorktree();
		if (worktree === null) throw new Error("no worktree");
		const file = db.db.query("INSERT INTO files (worktree_id, path, kind, language, size, mtime_ms, indexed_ms, hash) VALUES (?, 'tool.py', 'text', 'python', 1, 1, 1, 'h') ON CONFLICT (worktree_id, path) DO UPDATE SET language = 'python' RETURNING id").get(worktree.id) as { id: number };
		const symbol = db.db.query("INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'helper', 'function', 1, 2, 1) RETURNING id").get(file.id) as { id: number };
		const counter = counting();
		const resolver = createPreciseResolver({ loader: counter.loader });

		const result = await resolver.references(db, world.runtime, symbol.id);

		expect(result?.precision).toBe("by-name");
		expect(result?.reason).toBe("language");
		expect(counter.loads()).toBe(0);
	});

	test("an unknown symbol id has no answer", async () => {
		await world.write("a.ts", A_TS);
		const db = await refresh();
		expect(await createPreciseResolver().references(db, world.runtime, 987654)).toBeNull();
	});

	test("the tsconfig of the repository is honoured: a path alias resolves", async () => {
		await world.write("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["lib/*"] } } }));
		await world.write("lib/a.ts", A_TS);
		await world.write("lib/b.ts", B_TS);
		await world.write("use-a.ts", 'import { process } from "@lib/a";\nexport function useA(): number {\n  return process(1);\n}\n');
		await world.write("use-b.ts", 'import { process } from "@lib/b";\nexport function useB(): number {\n  return process(1);\n}\n');
		const db = await refresh();
		const resolver = createPreciseResolver();

		const result = await resolver.references(db, world.runtime, symbolId(db, "lib/a.ts", "process"));

		expect(sites(result).filter((site) => site.includes(":call:"))).toEqual(["use-a.ts:3:call:useA"]);
		resolver.dispose();
	});

	test("a JavaScript caller is found", async () => {
		await world.write("a.ts", A_TS);
		await world.write("caller.js", 'import { process } from "./a.ts";\nexport function run() {\n  return process(1);\n}\n');
		const db = await refresh();
		const resolver = createPreciseResolver();

		const result = await resolver.references(db, world.runtime, symbolId(db, "a.ts", "process"));

		expect(sites(result).filter((site) => site.includes(":call:"))).toEqual(["caller.js:3:call:run"]);
		resolver.dispose();
	});

	test("over the time budget the answer falls back to by-name edges and says so; the stop is remembered for that content", async () => {
		await seedTwoModules();
		const db = await refresh();
		let clock = 0;
		const counter = counting();
		const slow = createPreciseResolver({ loader: counter.loader, budgetMs: 50, now: () => (clock += 100) });

		const result = await slow.references(db, world.runtime, symbolId(db, "a.ts", "process"));

		expect(result?.precision).toBe("by-name");
		expect(result?.reason).toBe("budget");
		// By name: the namesake's caller is in the list, which is exactly what a precise answer never does.
		expect(sites(result)).toEqual(["use-a.ts:3:call:useA", "use-b.ts:3:call:useB"]);
		expect(preciseEdges(db)).toEqual([]);

		// The same content is not tried again by another process with the same budget.
		const loadsBefore = counter.loads();
		const again = createPreciseResolver({ loader: counter.loader, budgetMs: 50 });
		expect((await again.references(db, world.runtime, symbolId(db, "a.ts", "process")))?.reason).toBe("budget");
		// The new resolver loads the compiler once (for the version in the key) and builds no program.
		expect(counter.loads()).toBe(loadsBefore + 1);

		// A larger budget is another question and succeeds.
		const roomy = createPreciseResolver();
		expect((await roomy.references(db, world.runtime, symbolId(db, "a.ts", "process")))?.precision).toBe("precise");
		roomy.dispose();
	});

	test("a program over the source size limit is not built at all", async () => {
		await seedTwoModules();
		const db = await refresh();
		const counter = counting();
		const resolver = createPreciseResolver({ loader: counter.loader, maxSourceBytes: 10 });

		const result = await resolver.references(db, world.runtime, symbolId(db, "a.ts", "process"));

		expect(result?.reason).toBe("budget");
		// Loaded once for the version in the key; no program is built.
		expect(counter.loads()).toBe(1);
	});
});
