import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { MapStore } from "../src/map/store.js";
import type { FileIndex, ParseOutput } from "../src/map/parser.js";
import type { LanguageId } from "../src/map/language.js";
import type { MapWorld } from "./helpers/map-world.js";

import { ensureFresh } from "../src/map/fresh.js";
import { detectLanguage, LANGUAGE_IDS } from "../src/map/language.js";
import { createDefaultParser } from "../src/map/parser.js";
import { resolveImport } from "../src/map/resolve.js";
import { createTreeSitterParser, TREE_SITTER_PARSER_VERSION } from "../src/map/tree-sitter-parser.js";
import { createMapWorld, useMapTestTimeout } from "./helpers/map-world.js";

useMapTestTimeout();

// One fixture per language (tests/fixtures/map-languages, small real-looking files; the `.txt` keeps the type checker and the editors
// from treating them as code of this repository). Symbols are compared whole: kind, `Parent.name`, line range, exported.

const FIXTURES = join(import.meta.dir, "fixtures", "map-languages");
const parser = createTreeSitterParser();

const parseFixture = async (name: string): Promise<ParseOutput> => {
	const language = detectLanguage(name);
	if (language === null) throw new Error(`no language for ${name}`);
	return parser.parse({ path: name, language, text: readFileSync(join(FIXTURES, `${name}.txt`), "utf8") });
};

const symbolsOf = (output: ParseOutput): string[] => output.symbols.map((symbol) => `${symbol.kind} ${symbol.parent === null ? "" : `${output.symbols[symbol.parent]?.name ?? "?"}.`}${symbol.name} ${symbol.startLine}-${symbol.endLine}${symbol.exported ? " exported" : ""}`);
const edgesOf = (output: ParseOutput, kind: "import" | "call" | "reference"): string[] => output.edges.filter((edge) => edge.kind === kind).map((edge) => `${edge.from === null ? "-" : (output.symbols[edge.from]?.name ?? "?")} > ${edge.target}`);

describe("symbols, imports and calls per language", () => {
	test("typescript", async () => {
		const out = await parseFixture("service.ts");
		expect(symbolsOf(out)).toEqual([
			"interface Options 6-9 exported",
			"method Options.load 8-8 exported",
			"type Handler 11-11 exported",
			"enum Level 13-16 exported",
			"constant MAX_RETRIES 18-18 exported",
			"variable counter 19-19",
			"function createService 21-23 exported",
			"function helper 25-25",
			"class Base 27-29 exported",
			"method Base.run 28-28",
			"class Service 31-45 exported",
			"method Service.constructor 33-35 exported",
			"method Service.load 36-40 exported",
			"method Service.log 41-43",
			"method Service.run 44-44 exported",
			"function internal 47-49 exported",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > node:fs/promises", "- > ./config", "- > ./store", "- > ./util"]);
		expect(edgesOf(out, "call")).toEqual(["createService > Service", "helper > format", "load > readFile", "load > log", "load > helper", "log > log", "internal > open"]);
		expect(edgesOf(out, "reference")).toEqual(["load > Promise", "createService > Config", "createService > Service", "Service > Base", "Service > Options", "constructor > Config", "load > Promise"]);
	});

	test("tsx", async () => {
		const out = await parseFixture("view.tsx");
		expect(symbolsOf(out)).toEqual(["interface ViewProps 4-6 exported", "function View 8-14 exported", "class Page 16-20 exported", "method Page.render 17-19 exported"]);
		expect(edgesOf(out, "import")).toEqual(["- > react", "- > ./button"]);
		// A capitalised JSX element is a use of the component; `div` is not.
		expect(edgesOf(out, "reference")).toEqual(["View > ViewProps", "View > Button", "Page > Component", "Page > ViewProps", "render > View"]);
	});

	test("javascript", async () => {
		const out = await parseFixture("loader.js");
		// `module.exports = { load, Loader }` exports them; `require` is an import, not a variable.
		expect(symbolsOf(out)).toEqual([
			"constant LIMIT 5-5",
			"variable cache 6-6",
			"function load 8-11 exported",
			"class Loader 13-23 exported",
			"method Loader.constructor 14-16 exported",
			"method Loader.run 17-19 exported",
			"method Loader.create 20-22 exported",
			"function fast 25-27",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > node:path", "- > ./parser", "- > ./render.js"]);
		expect(edgesOf(out, "call")).toEqual(["cache > Map", "load > join", "load > parse", "run > render", "run > load", "create > Loader", "fast > load"]);
	});

	test("python", async () => {
		const out = await parseFixture("app.py");
		expect(symbolsOf(out)).toEqual([
			"constant MAX_USERS 8-8 exported",
			"variable registry 9-9 exported",
			"variable _private_state 10-10",
			"function load_users 13-16 exported",
			"function _helper 19-20",
			"class Repository 23-38 exported",
			"method Repository.__init__ 26-27 exported",
			"method Repository.find 29-31 exported",
			"method Repository.size 33-35 exported",
			"class Repository.Meta 37-38 exported",
			"function serve 41-44 exported",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > os", "- > json", "- > .config", "- > .models", "- > ..shared.util", "- > pkg.tools"]);
		expect(edgesOf(out, "call")).toEqual(["load_users > open", "load_users > User", "load_users > load", "_helper > slug", "find > load_users", "size > len", "size > find", "serve > run", "serve > getcwd"]);
		expect(edgesOf(out, "reference")).toEqual(["Repository > Base", "Repository > property", "- > decorator"]);
		// A decorated definition starts at its decorator.
		expect(out.symbols.find((symbol) => symbol.name === "size")?.startLine).toBe(33);
	});

	test("go", async () => {
		const out = await parseFixture("main.go");
		expect(symbolsOf(out)).toEqual([
			"constant Version 9-9 exported",
			"constant modeFast 12-12",
			"constant modeSlow 13-13",
			"variable counter 16-16",
			"class Server 18-20 exported",
			"interface Handler 22-24 exported",
			"method Handler.Serve 23-23 exported",
			"type ID 26-26 exported",
			"function NewServer 28-30 exported",
			"method Server.Start 32-36 exported",
			"method Server.check 38-40",
			"function main 42-44",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > fmt", "- > example.com/app/internal/store"]);
		expect(edgesOf(out, "call")).toEqual(["Start > Open", "Start > Println", "Start > check", "main > Start", "main > NewServer"]);
	});

	test("rust", async () => {
		const out = await parseFixture("lib.rs");
		// Methods of an impl block hang under their type; a trait impl's methods are as visible as the trait.
		expect(symbolsOf(out)).toEqual([
			"function nested 8-8 exported",
			"constant MAX 11-11 exported",
			"variable GREETING 12-12",
			"type Id 13-13 exported",
			"class Server 15-17 exported",
			"enum Level 19-22 exported",
			"interface Handler 24-26 exported",
			"method Handler.serve 25-25 exported",
			"method Server.new 29-31 exported",
			"method Server.check 33-36",
			"method Server.serve 40-43 exported",
			"function run 46-49 exported",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > std::collections::HashMap", "- > crate::store::Db", "- > crate::store::open", "- > self::util::slug", "- > mod store", "- > mod util"]);
		expect(edgesOf(out, "call")).toEqual(["check > open", "check > is_empty", "serve > make_slug", "serve > check", "run > new", "run > println"]);
		expect(edgesOf(out, "reference")).toEqual(["- > Handler"]);
	});

	test("java", async () => {
		const out = await parseFixture("Server.java");
		expect(symbolsOf(out)).toEqual([
			"class Server 7-29 exported",
			"constant Server.MAX 8-8 exported",
			"method Server.Server 11-13 exported",
			"method Server.start 15-18 exported",
			"method Server.helper 20-22",
			"enum Server.Mode 24-24 exported",
			"interface Server.Callback 26-28",
			"method Callback.done 27-27",
			"interface Handler 31-33",
			"method Handler.serve 32-32",
			"enum Level 35-35",
			"class Point 37-37",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > java.util.List", "- > java.lang.Math.max", "- > com.example.app.store.*"]);
		expect(edgesOf(out, "call")).toEqual(["start > open", "start > name", "start > helper", "helper > ArrayList"]);
		expect(edgesOf(out, "reference")).toEqual(["Server > BaseServer", "Server > Handler", "Server > Closeable"]);
	});

	test("csharp", async () => {
		const out = await parseFixture("Service.cs");
		// Namespaces are transparent; `internal` types are not exported; properties and instance fields are not symbols.
		expect(symbolsOf(out)).toEqual([
			"interface IService 8-11 exported",
			"method IService.Start 10-10 exported",
			"enum State 13-13 exported",
			"type Callback 15-15 exported",
			"class Service 17-40 exported",
			"constant Service.Max 19-19 exported",
			"method Service.Service 24-27 exported",
			"method Service.Start 29-34 exported",
			"method Service.Helper 36-39",
			"class Point 42-45",
			"class Person 47-47 exported",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > System", "- > System.Collections.Generic", "- > System.Math", "- > Newtonsoft.Json.JsonConvert"]);
		expect(edgesOf(out, "call")).toEqual(["Start > Helper", "Start > List", "Start > Log", "Start > Serialize"]);
		expect(edgesOf(out, "reference")).toEqual(["Service > MonoBehaviour", "Service > IService"]);
	});

	test("cpp", async () => {
		const out = await parseFixture("engine.cpp");
		// `Engine::start` defined outside the class is a method of Engine; the namespace is transparent.
		expect(symbolsOf(out)).toEqual([
			"constant MAX_ITEMS 5-5 exported",
			"enum Mode 9-9 exported",
			"class Point 11-13 exported",
			"class Engine 15-22 exported",
			"method Engine.Engine 17-17 exported",
			"method Engine.start 18-18 exported",
			"method Engine.count 19-19 exported",
			"method Engine.Engine 24-24 exported",
			"method Engine.start 26-29 exported",
			"function helper 31-31",
			"function compute 34-34 exported",
			"constant kLimit 36-36 exported",
			"variable total 37-37 exported",
			"function main 41-45 exported",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > engine.h", "- > core/util.h", "- > <vector>"]);
		expect(edgesOf(out, "call")).toEqual(["count > size", "start > helper", "start > push_back", "start > compute", "main > start"]);
		expect(edgesOf(out, "reference")).toEqual(["Engine > Base"]);
	});

	test("c", async () => {
		const out = await parseFixture("util.c");
		// The prototype of `sum` at the end is the function defined above: one symbol.
		expect(symbolsOf(out)).toEqual([
			"constant BUFFER_SIZE 4-4 exported",
			"constant SQUARE 5-5 exported",
			"type uint 7-7 exported",
			"class node 9-12 exported",
			"enum color 14-14 exported",
			"variable counter 16-16",
			"constant name 17-17 exported",
			"function bump 19-21",
			"function sum 23-32 exported",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > <stdio.h>", "- > util.h"]);
		expect(edgesOf(out, "call")).toEqual(["sum > bump", "sum > printf"]);
	});

	test("dart", async () => {
		const out = await parseFixture("main.dart");
		expect(symbolsOf(out)).toEqual([
			"constant maxUsers 7-7 exported",
			"constant _title 8-8",
			"variable counter 9-9 exported",
			"function load 39-42 exported",
			"function main 44-46 exported",
			"enum Mode 11-11 exported",
			"type Callback 13-13 exported",
			"class Logger 15-19 exported",
			"method Logger.log 16-18 exported",
			"class Repository 21-33 exported",
			"method Repository.Repository 22-22 exported",
			"method Repository.find 25-28 exported",
			"method Repository._reset 30-30",
			"method Repository.create 32-32 exported",
			"class Slug 35-37 exported",
			"method Slug.slug 36-36 exported",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > dart:io", "- > package:app/models/user.dart", "- > src/helper.dart", "- > src/api.dart", "- > main.g.dart"]);
		expect(edgesOf(out, "call")).toEqual(["log > print", "find > load", "find > where", "find > toList", "create > MemoryRepository", "slug > toLowerCase", "load > read", "main > print", "main > load"]);
		expect(edgesOf(out, "reference")).toEqual(["Repository > Base", "Repository > Store"]);
	});

	test("shell", async () => {
		const out = await parseFixture("deploy.sh");
		expect(symbolsOf(out)).toEqual([
			"variable TARGET 5-5 exported",
			"variable retries 6-6 exported",
			"constant LIMIT 7-7 exported",
			"function log 9-11 exported",
			"function deploy 13-18 exported",
			"function _cleanup 20-22",
		]);
		expect(edgesOf(out, "import")).toEqual(["- > ./lib/common.sh", "- > ./lib/log.sh"]);
		// `echo`, `git` and `rm` are not calls into the repository.
		expect(edgesOf(out, "call")).toEqual(["deploy > log", "deploy > build_image", "- > deploy"]);
	});
});

describe("reading text", () => {
	test("every language of the map has a grammar and parses a small file", async () => {
		const samples: Record<LanguageId, string> = {
			typescript: "export const a = 1;\n",
			tsx: "export const a = <div />;\n",
			javascript: "const a = 1;\n",
			python: "a = 1\n",
			csharp: "class A {}\n",
			cpp: "class A {};\n",
			c: "int a = 1;\n",
			dart: "class A {}\n",
			go: "package main\nvar a = 1\n",
			rust: "const A: u32 = 1;\n",
			java: "class A {}\n",
			shell: "a=1\n",
		};
		for (const [language, text] of Object.entries(samples) as [LanguageId, string][]) {
			expect(parser.supports(language)).toBe(true);
			const out = await parser.parse({ path: "x", language, text });
			expect(out.symbols.length).toBeGreaterThan(0);
		}
	});

	test("every function a grammar imports from the runtime is one the runtime provides", async () => {
		// A grammar that imports a C library function the runtime lacks loads, then fails on the first file that reaches it
		// (the `tree-sitter-wasms` bash grammar and `isalpha`). `__assert_fail` is only called when the grammar's own assertion fails.
		const { grammarFile, runtimeFile } = await import("../src/map/grammars.js");
		const provided = new Set(WebAssembly.Module.exports(new WebAssembly.Module(readFileSync(runtimeFile()))).map((entry) => entry.name));
		for (const language of LANGUAGE_IDS) {
			const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(grammarFile(language)))).filter((entry) => entry.kind === "function" && entry.module === "env");
			expect({ language, missing: imports.map((entry) => entry.name).filter((name) => name !== "__assert_fail" && !provided.has(name)) }).toEqual({ language, missing: [] });
		}
	});

	test("lines are right for CRLF files and for text with non-ASCII characters before the symbol", async () => {
		const crlf = await parser.parse({ path: "a.ts", language: "typescript", text: "// one\r\n// two\r\nexport function a() {\r\n  return 1;\r\n}\r\n" });
		expect(symbolsOf(crlf)).toEqual(["function a 3-5 exported"]);
		// Cyrillic letters by code point: the repository keeps Russian text out of its files (tests/no-cyrillic.test.ts).
		const hello = String.fromCodePoint(0x43f, 0x440, 0x438, 0x432, 0x435, 0x442);
		const peace = String.fromCodePoint(0x43c, 0x438, 0x440);
		const unicode = await parser.parse({ path: "a.ts", language: "typescript", text: `// ${hello} 🙂 ${peace}\nexport function ${hello}() {\n  call();\n}\n` });
		expect(symbolsOf(unicode)).toEqual([`function ${hello} 2-4 exported`]);
		expect(edgesOf(unicode, "call")).toEqual([`${hello} > call`]);
	});

	test("a C header is read by the C++ grammar", async () => {
		expect(detectLanguage("api.h")).toBe("cpp");
		const out = await parser.parse({ path: "api.h", language: "cpp", text: "#ifndef API_H\n#define API_H\n\ntypedef struct point { int x; } point_t;\nint add(int a, int b);\nstatic inline int twice(int v) { return add(v, v); }\n\n#endif\n" });
		expect(symbolsOf(out)).toEqual(["constant API_H 2-2 exported", "type point_t 4-4 exported", "class point 4-4 exported", "function add 5-5 exported", "function twice 6-6"]);
	});

	test("a file with a syntax error still gives the symbols around it", async () => {
		const out = await parser.parse({ path: "a.ts", language: "typescript", text: "export function good() { return 1; }\nfunction broken( {\nexport class Other {}\n" });
		expect(out.symbols.map((symbol) => symbol.name)).toContain("good");
	});

	test("text that is not code of the language is a parse failure", async () => {
		await expect(parser.parse({ path: "a.ts", language: "typescript", text: "}}}} ))) ((( ]]]\n" })).rejects.toThrow(/syntax error/u);
		// An empty file or one with only comments is not.
		expect((await parser.parse({ path: "a.ts", language: "typescript", text: "" })).symbols).toEqual([]);
		expect((await parser.parse({ path: "a.ts", language: "typescript", text: "// nothing here\n" })).symbols).toEqual([]);
	});

	test("the parser version names the grammar packages and the visitor version", () => {
		expect(parser.version).toBe(TREE_SITTER_PARSER_VERSION);
		expect(parser.version).toMatch(/^tree-sitter-\d+ web-tree-sitter@\d+\.\d+\.\d+ tree-sitter-wasms@\d+\.\d+\.\d+ @vscode\/tree-sitter-wasm@\d+\.\d+\.\d+$/u);
		expect(createDefaultParser().version).toBe(TREE_SITTER_PARSER_VERSION);
	});
});

// ---- import resolution -----------------------------------------------------------------------------------------------------------------

const indexOf = (paths: readonly string[], texts: Record<string, string> = {}): FileIndex => {
	const set = new Set(paths);
	return {
		has: (path) => set.has(path),
		filesIn: (directory) => paths.filter((path) => path.slice(0, Math.max(path.lastIndexOf("/"), 0)) === directory && (directory !== "" || !path.includes("/"))),
		readText: (path) => texts[path] ?? null,
	};
};
const resolve = (language: LanguageId, from: string, specifier: string, index: FileIndex): string | null => resolveImport({ path: from, language }, specifier, index);

describe("resolving imports to files", () => {
	test("typescript and javascript: extensions, index files, compiled extensions, bare names", () => {
		const files = indexOf(["src/a.ts", "src/b.ts", "src/c.tsx", "src/d.js", "src/sub/index.ts", "src/data.json", "lib/x.ts", "src/pkg/index.js"]);
		expect(resolve("typescript", "src/a.ts", "./b", files)).toBe("src/b.ts");
		expect(resolve("typescript", "src/a.ts", "./b.js", files)).toBe("src/b.ts");
		expect(resolve("typescript", "src/a.ts", "./c", files)).toBe("src/c.tsx");
		expect(resolve("typescript", "src/a.ts", "./d", files)).toBe("src/d.js");
		expect(resolve("typescript", "src/a.ts", "./sub", files)).toBe("src/sub/index.ts");
		expect(resolve("typescript", "src/a.ts", "./sub/", files)).toBe("src/sub/index.ts");
		expect(resolve("typescript", "src/a.ts", "./data.json", files)).toBe("src/data.json");
		expect(resolve("javascript", "src/a.js", "../lib/x", files)).toBe("lib/x.ts");
		expect(resolve("javascript", "src/sub/index.ts", "..", files)).toBeNull();
		expect(resolve("javascript", "src/sub/index.ts", "../pkg", files)).toBe("src/pkg/index.js");
		expect(resolve("typescript", "src/a.ts", "./missing", files)).toBeNull();
		expect(resolve("typescript", "src/a.ts", "react", files)).toBeNull();
		expect(resolve("typescript", "src/a.ts", "node:fs", files)).toBeNull();
		expect(resolve("typescript", "a.ts", "../../outside", files)).toBeNull();
	});

	test("python: relative and absolute modules, packages", () => {
		const files = indexOf(["pkg/__init__.py", "pkg/app.py", "pkg/util.py", "pkg/models/__init__.py", "pkg/models/user.py", "top.py", "src/lib/mod.py"]);
		expect(resolve("python", "pkg/app.py", ".util", files)).toBe("pkg/util.py");
		expect(resolve("python", "pkg/app.py", ".models", files)).toBe("pkg/models/__init__.py");
		expect(resolve("python", "pkg/app.py", ".models.user", files)).toBe("pkg/models/user.py");
		// `from . import name` where name is not a module: the package itself.
		expect(resolve("python", "pkg/app.py", ".config", files)).toBe("pkg/__init__.py");
		expect(resolve("python", "pkg/models/user.py", "..util", files)).toBe("pkg/util.py");
		expect(resolve("python", "pkg/app.py", "pkg.util", files)).toBe("pkg/util.py");
		expect(resolve("python", "pkg/models/user.py", "pkg.models", files)).toBe("pkg/models/__init__.py");
		expect(resolve("python", "pkg/app.py", "top", files)).toBe("top.py");
		expect(resolve("python", "src/lib/other.py", "mod", files)).toBe("src/lib/mod.py");
		expect(resolve("python", "pkg/app.py", "os.path", files)).toBeNull();
		expect(resolve("python", "top.py", "...far", files)).toBeNull();
	});

	test("go: packages inside the module path, first non-test file of the folder", () => {
		const files = indexOf(["go.mod", "main.go", "internal/store/store.go", "internal/store/a_test.go", "internal/store/b.go", "cmd/tool/go.mod", "cmd/tool/main.go", "cmd/tool/inner/in.go"], {
			"go.mod": "module example.com/app\n\ngo 1.22\n",
			"cmd/tool/go.mod": "module example.com/tool\n",
		});
		expect(resolve("go", "main.go", "example.com/app/internal/store", files)).toBe("internal/store/b.go");
		expect(resolve("go", "main.go", "example.com/app/internal/missing", files)).toBeNull();
		expect(resolve("go", "main.go", "fmt", files)).toBeNull();
		expect(resolve("go", "main.go", "github.com/other/lib", files)).toBeNull();
		// The nearest go.mod decides the module of a file.
		expect(resolve("go", "cmd/tool/main.go", "example.com/tool/inner", files)).toBe("cmd/tool/inner/in.go");
		expect(resolve("go", "cmd/tool/main.go", "example.com/app/internal/store", files)).toBeNull();
		expect(resolve("go", "main.go", "example.com/app/internal/store", indexOf(["main.go"]))).toBeNull();
	});

	test("rust: mod declarations, crate, self and super paths", () => {
		const files = indexOf(["src/lib.rs", "src/store.rs", "src/util/mod.rs", "src/util/slug.rs", "src/net.rs", "src/net/http.rs", "src/net/deep/mod.rs"]);
		expect(resolve("rust", "src/lib.rs", "mod store", files)).toBe("src/store.rs");
		expect(resolve("rust", "src/lib.rs", "mod util", files)).toBe("src/util/mod.rs");
		expect(resolve("rust", "src/net.rs", "mod http", files)).toBe("src/net/http.rs");
		expect(resolve("rust", "src/util/mod.rs", "mod slug", files)).toBe("src/util/slug.rs");
		expect(resolve("rust", "src/lib.rs", "mod missing", files)).toBeNull();
		// `crate::store::Db` names the item `Db` of the module `store`.
		expect(resolve("rust", "src/net/http.rs", "crate::store::Db", files)).toBe("src/store.rs");
		expect(resolve("rust", "src/net/http.rs", "crate::util::slug::make", files)).toBe("src/util/slug.rs");
		expect(resolve("rust", "src/lib.rs", "self::util::slug", files)).toBe("src/util/slug.rs");
		expect(resolve("rust", "src/net/http.rs", "super::deep", files)).toBe("src/net/deep/mod.rs");
		expect(resolve("rust", "src/net/http.rs", "std::collections::HashMap", files)).toBeNull();
		expect(resolve("rust", "src/lib.rs", "util::slug", files)).toBe("src/util/slug.rs");
	});

	test("dart: relative paths and package: paths into lib/", () => {
		const files = indexOf(["lib/main.dart", "lib/src/helper.dart", "lib/models/user.dart", "app/lib/x.dart"]);
		expect(resolve("dart", "lib/main.dart", "src/helper.dart", files)).toBe("lib/src/helper.dart");
		expect(resolve("dart", "lib/src/helper.dart", "../models/user.dart", files)).toBe("lib/models/user.dart");
		expect(resolve("dart", "lib/main.dart", "package:app/models/user.dart", files)).toBe("lib/models/user.dart");
		expect(resolve("dart", "app/lib/y.dart", "package:app/x.dart", files)).toBe("app/lib/x.dart");
		expect(resolve("dart", "lib/main.dart", "dart:io", files)).toBeNull();
		expect(resolve("dart", "lib/main.dart", "package:other/z.dart", files)).toBeNull();
	});

	test("c and c++: quoted includes beside the file, up the tree and in include/; system headers by name", () => {
		const files = indexOf(["src/engine.cpp", "src/engine.h", "src/core/util.h", "include/api.h", "src/core/impl.c"]);
		expect(resolve("cpp", "src/engine.cpp", "engine.h", files)).toBe("src/engine.h");
		expect(resolve("cpp", "src/engine.cpp", "core/util.h", files)).toBe("src/core/util.h");
		expect(resolve("c", "src/core/impl.c", "util.h", files)).toBe("src/core/util.h");
		expect(resolve("c", "src/core/impl.c", "api.h", files)).toBe("include/api.h");
		expect(resolve("cpp", "src/engine.cpp", "<vector>", files)).toBeNull();
		expect(resolve("cpp", "src/engine.cpp", "missing.h", files)).toBeNull();
	});

	test("shell: sourced scripts relative to the script, else to the root", () => {
		const files = indexOf(["scripts/deploy.sh", "scripts/lib/common.sh", "lib/log.sh"]);
		expect(resolve("shell", "scripts/deploy.sh", "./lib/common.sh", files)).toBe("scripts/lib/common.sh");
		expect(resolve("shell", "scripts/deploy.sh", "lib/log.sh", files)).toBe("lib/log.sh");
		expect(resolve("shell", "scripts/deploy.sh", "$DIR/x.sh", files)).toBeNull();
		expect(resolve("shell", "scripts/deploy.sh", "/etc/profile", files)).toBeNull();
	});

	test("c#, java: names, not paths", () => {
		const files = indexOf(["Game/Service.cs", "com/example/Server.java"]);
		expect(resolve("csharp", "Game/Service.cs", "Game.Service", files)).toBeNull();
		expect(resolve("java", "com/example/Server.java", "com.example.Server", files)).toBeNull();
	});
});

// ---- the whole update ---------------------------------------------------------------------------------------------------------------------

let world: MapWorld;
beforeEach(async () => { world = await createMapWorld(); });
afterEach(async () => { await world.dispose(); });

const open = async (options: Parameters<typeof ensureFresh>[2] = {}): Promise<MapStore> => {
	const result = await ensureFresh(world.runtime, world.repo, options);
	if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
	return world.track(result.value);
};

const resolvedImports = (store: MapStore): Record<string, string | null> => Object.fromEntries((store.db.query("SELECT f.path AS path, e.target AS target, t.path AS resolved FROM edges e JOIN files f ON f.id = e.file_id LEFT JOIN files t ON t.id = e.to_file_id WHERE e.kind = 'import'").all() as { path: string; target: string; resolved: string | null }[]).map((row) => [`${row.path} ${row.target}`, row.resolved]));

describe("the map with the real parser", () => {
	test("imports are resolved to files in a repository of several languages, and the rest stay by name", async () => {
		await world.write("web/src/a.ts", 'import { b } from "./b";\nimport sub from "./sub";\nimport "./missing";\nimport React from "react";\nexport const a = b;\n');
		await world.write("web/src/b.ts", "export const b = 1;\n");
		await world.write("web/src/sub/index.ts", "export default 1;\n");
		await world.write("py/pkg/__init__.py", "");
		await world.write("py/pkg/app.py", "from . import util\nfrom .models import User\nimport pkg.tools\nimport os\n");
		await world.write("py/pkg/util.py", "X = 1\n");
		await world.write("py/pkg/models.py", "class User: pass\n");
		await world.write("py/pkg/tools/__init__.py", "");
		await world.write("go.mod", "module example.com/app\n\ngo 1.22\n");
		await world.write("main.go", 'package main\n\nimport (\n\t"fmt"\n\t"example.com/app/internal/store"\n)\n\nfunc main() { fmt.Println(store.Open()) }\n');
		await world.write("internal/store/store.go", "package store\n\nfunc Open() int { return 1 }\n");
		await world.write("internal/store/store_test.go", "package store\n");
		await world.write("rs/src/lib.rs", "mod store;\nuse crate::store::Db;\nuse std::fmt;\n");
		await world.write("rs/src/store.rs", "pub struct Db;\n");
		await world.write("dart/lib/main.dart", "import 'src/helper.dart';\nimport 'package:app/models/user.dart';\nimport 'dart:io';\nvoid main() {}\n");
		await world.write("dart/lib/src/helper.dart", "void help() {}\n");
		await world.write("dart/lib/models/user.dart", "class User {}\n");
		await world.write("cpp/engine.cpp", '#include "engine.h"\n#include <vector>\nvoid run() {}\n');
		await world.write("cpp/engine.h", "void run();\n");
		await world.write("sh/deploy.sh", "source ./lib/common.sh\nmain() { :; }\n");
		await world.write("sh/lib/common.sh", "common() { :; }\n");
		await world.write("cs/Service.cs", "using System;\nclass Service {}\n");
		await world.write("java/Server.java", "import java.util.List;\nclass Server {}\n");
		world.git(["add", "-A"]);
		const store = await open();
		expect(resolvedImports(store)).toEqual({
			"web/src/a.ts ./b": "web/src/b.ts",
			"web/src/a.ts ./sub": "web/src/sub/index.ts",
			"web/src/a.ts ./missing": null,
			"web/src/a.ts react": null,
			"py/pkg/app.py .util": "py/pkg/util.py",
			"py/pkg/app.py .models": "py/pkg/models.py",
			"py/pkg/app.py pkg.tools": "py/pkg/tools/__init__.py",
			"py/pkg/app.py os": null,
			"main.go fmt": null,
			"main.go example.com/app/internal/store": "internal/store/store.go",
			"rs/src/lib.rs mod store": "rs/src/store.rs",
			"rs/src/lib.rs crate::store::Db": "rs/src/store.rs",
			"rs/src/lib.rs std::fmt": null,
			"dart/lib/main.dart src/helper.dart": "dart/lib/src/helper.dart",
			"dart/lib/main.dart package:app/models/user.dart": "dart/lib/models/user.dart",
			"dart/lib/main.dart dart:io": null,
			"cpp/engine.cpp engine.h": "cpp/engine.h",
			"cpp/engine.cpp <vector>": null,
			"sh/deploy.sh ./lib/common.sh": "sh/lib/common.sh",
			"cs/Service.cs System": null,
			"java/Server.java java.util.List": null,
		});
		const names = (store.db.query("SELECT s.name FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = 'cs/Service.cs'").all() as { name: string }[]).map((row) => row.name);
		expect(names).toEqual(["Service"]);
	});

	test("a Go package resolves once go.mod and the package exist, whichever is added later", async () => {
		await world.write("main.go", 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Do() }\n');
		world.git(["add", "-A"]);
		let store = await open();
		expect(resolvedImports(store)["main.go example.com/app/util"]).toBeNull();
		store.close();
		await world.write("go.mod", "module example.com/app\n");
		await world.write("util/util.go", "package util\n\nfunc Do() {}\n");
		store = await open();
		expect(resolvedImports(store)["main.go example.com/app/util"]).toBe("util/util.go");
	});

	test("a file that does not parse is listed with its error and the build goes on", async () => {
		await world.write("good.ts", "export function good() {}\n");
		await world.write("garbage.ts", "}}}} ))) ((( ]]]\n");
		await world.write("good.py", "def ok():\n    pass\n");
		world.git(["add", "-A"]);
		const store = await open();
		const rows = Object.fromEntries((store.db.query("SELECT path, parse_error AS error FROM files").all() as { path: string; error: string | null }[]).map((row) => [row.path, row.error]));
		expect(rows["garbage.ts"]).toMatch(/syntax error/u);
		expect(rows["good.ts"]).toBeNull();
		expect(rows["good.py"]).toBeNull();
		expect(store.db.query("SELECT name FROM symbols ORDER BY name").all()).toEqual([{ name: "good" }, { name: "ok" }]);
		expect(store.db.query("SELECT unfinished FROM build_state WHERE unfinished != 0").all()).toEqual([]);
	});

	test("a language without a grammar is listed without symbols", async () => {
		await world.write("a.ts", "export function a() {}\n");
		await world.write("b.py", "def b():\n    pass\n");
		await world.write("notes.txt", "plain text\n");
		world.git(["add", "-A"]);
		const only = createTreeSitterParser({ languages: ["typescript"] });
		expect(only.supports("python")).toBe(false);
		const store = await open({ parser: only });
		const row = store.db.query("SELECT language, parsed_with AS parsedWith, parse_error AS error FROM files WHERE path = 'b.py'").get();
		expect(row).toEqual({ language: "python", parsedWith: null, error: null });
		expect(store.db.query("SELECT COUNT(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = 'b.py'").get()).toEqual({ n: 0 });
		expect(store.db.query("SELECT name FROM symbols").all()).toEqual([{ name: "a" }]);
	});

	test("an edit is seen and a changed parser version parses the file again", async () => {
		await world.write("a.ts", "export function one() {}\n");
		world.git(["add", "-A"]);
		let store = await open();
		expect(store.db.query("SELECT name FROM symbols").all()).toEqual([{ name: "one" }]);
		store.close();
		await world.write("a.ts", "export function one() {}\nexport function two() { one(); }\n");
		store = await open();
		expect(store.db.query("SELECT name FROM symbols ORDER BY name").all()).toEqual([{ name: "one" }, { name: "two" }]);
		expect(store.db.query("SELECT parsed_with AS parsedWith FROM files WHERE path = 'a.ts'").get()).toEqual({ parsedWith: TREE_SITTER_PARSER_VERSION });
		store.close();
		const newer = { ...createTreeSitterParser(), version: `${TREE_SITTER_PARSER_VERSION}+1` };
		store = await open({ parser: newer });
		expect(store.db.query("SELECT parsed_with AS parsedWith FROM files WHERE path = 'a.ts'").get()).toEqual({ parsedWith: newer.version });
	});
});
