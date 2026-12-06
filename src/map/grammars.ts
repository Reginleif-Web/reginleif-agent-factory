import type { Language as TreeLanguage } from "web-tree-sitter";
import type { LanguageId } from "./language.js";

import { Language, Parser } from "web-tree-sitter";

// The WASM grammars the map parses with, loaded from Rig's own dependencies (`web-tree-sitter` and `tree-sitter-wasms`), never downloaded.
// Each file is imported with `type: "file"`: under `bun run` the import is the path of the file in node_modules, and `bun build --compile`
// copies every imported file into the executable and gives its path inside the executable, so a compiled `raf` carries the grammars.
// Reading goes through `Bun.file(path)`, which works for both kinds of path. A language is loaded the first time a file of it is parsed.
import coreWasm from "web-tree-sitter/tree-sitter.wasm" with { type: "file" };
// The bash grammar of `tree-sitter-wasms` imports `isalpha`, which web-tree-sitter does not provide, so it fails to link on the first file
// that reaches the scanner function using it (measured: every shell file of a real repository); this one, built for the same
// runtime generation, links.
import bashWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-bash.wasm" with { type: "file" };
import cWasm from "tree-sitter-wasms/out/tree-sitter-c.wasm" with { type: "file" };
import cppWasm from "tree-sitter-wasms/out/tree-sitter-cpp.wasm" with { type: "file" };
import csharpWasm from "tree-sitter-wasms/out/tree-sitter-c_sharp.wasm" with { type: "file" };
import dartWasm from "tree-sitter-wasms/out/tree-sitter-dart.wasm" with { type: "file" };
import goWasm from "tree-sitter-wasms/out/tree-sitter-go.wasm" with { type: "file" };
import javaWasm from "tree-sitter-wasms/out/tree-sitter-java.wasm" with { type: "file" };
import javascriptWasm from "tree-sitter-wasms/out/tree-sitter-javascript.wasm" with { type: "file" };
import pythonWasm from "tree-sitter-wasms/out/tree-sitter-python.wasm" with { type: "file" };
import rustWasm from "tree-sitter-wasms/out/tree-sitter-rust.wasm" with { type: "file" };
import tsxWasm from "tree-sitter-wasms/out/tree-sitter-tsx.wasm" with { type: "file" };
import typescriptWasm from "tree-sitter-wasms/out/tree-sitter-typescript.wasm" with { type: "file" };

const GRAMMAR_FILES: Readonly<Record<LanguageId, string>> = {
	typescript: typescriptWasm,
	tsx: tsxWasm,
	javascript: javascriptWasm,
	python: pythonWasm,
	csharp: csharpWasm,
	cpp: cppWasm,
	c: cWasm,
	dart: dartWasm,
	go: goWasm,
	rust: rustWasm,
	java: javaWasm,
	shell: bashWasm,
};

// The files, for a check that every grammar links against the runtime.
export const grammarFile = (language: LanguageId): string => GRAMMAR_FILES[language];
export const runtimeFile = (): string => coreWasm;

const readFile = async (path: string): Promise<Uint8Array> => new Uint8Array(await Bun.file(path).arrayBuffer());

let runtimeReady: Promise<void> | undefined;
const initRuntime = (): Promise<void> => {
	runtimeReady ??= Bun.file(coreWasm).arrayBuffer().then((wasmBinary) => Parser.init({ wasmBinary } as EmscriptenModule));
	return runtimeReady;
};

const loaded = new Map<LanguageId, Promise<TreeLanguage>>();
const parsers = new Map<LanguageId, Parser>();

// The tree-sitter parser of a language, loaded on first use and shared afterwards (parsing is synchronous, so one parser serves all callers).
export const parserFor = async (language: LanguageId): Promise<Parser> => {
	const existing = parsers.get(language);
	if (existing !== undefined) return existing;
	let pending = loaded.get(language);
	if (pending === undefined) {
		pending = initRuntime().then(async () => Language.load(await readFile(GRAMMAR_FILES[language])));
		loaded.set(language, pending);
		// A failed load is not cached: the next file of the language tries again.
		pending.catch(() => { loaded.delete(language); });
	}
	const grammar = await pending;
	let parser = parsers.get(language);
	if (parser === undefined) {
		parser = new Parser();
		parser.setLanguage(grammar);
		parsers.set(language, parser);
	}
	return parser;
};
