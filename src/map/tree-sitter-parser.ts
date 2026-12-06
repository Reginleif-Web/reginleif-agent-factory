import type { LanguageSpec } from "./extract.js";
import type { LanguageId } from "./language.js";
import type { LanguageParser, ParseOutput } from "./parser.js";

import { walk } from "./extract.js";
import { LANGUAGE_IDS } from "./language.js";
import { cFamilySpec } from "./languages/cfamily.js";
import { csharpSpec } from "./languages/csharp.js";
import { dartSpec } from "./languages/dart.js";
import { ecmascriptSpec } from "./languages/ecmascript.js";
import { goSpec } from "./languages/go.js";
import { javaSpec } from "./languages/java.js";
import { pythonSpec } from "./languages/python.js";
import { rustSpec } from "./languages/rust.js";
import { shellSpec } from "./languages/shell.js";
import { resolveImport } from "./resolve.js";

// The map's parser: tree-sitter (WASM) grammars read the text of a file, a per-language visitor (src/map/languages) turns the syntax tree
// into symbols and raw edges, and resolve.ts turns an import into a file where the language makes that a path question.

const SPECS: Readonly<Record<LanguageId, LanguageSpec>> = {
	typescript: ecmascriptSpec,
	tsx: ecmascriptSpec,
	javascript: ecmascriptSpec,
	python: pythonSpec,
	csharp: csharpSpec,
	cpp: cFamilySpec,
	c: cFamilySpec,
	dart: dartSpec,
	go: goSpec,
	rust: rustSpec,
	java: javaSpec,
	shell: shellSpec,
};

// The runtime and the grammar package the symbols come from (package.json pins both), and the version of the visitors. Bump
// EXTRACTOR_VERSION whenever a visitor or the resolver can give a different answer for the same text; a changed package version
// shows up in `version` by itself. Files stored under another version are parsed again.
const EXTRACTOR_VERSION = 1;
const GRAMMAR_PACKAGES = "web-tree-sitter@0.25.10 tree-sitter-wasms@0.1.13 @vscode/tree-sitter-wasm@0.3.1";
export const TREE_SITTER_PARSER_VERSION = `tree-sitter-${EXTRACTOR_VERSION} ${GRAMMAR_PACKAGES}`;

// The line of the first syntax error, for the error text of a file that does not parse.
const firstErrorLine = (root: { descendantsOfType(types: string | string[]): ({ startPosition: { row: number } } | null)[] }): number | null => {
	const found = root.descendantsOfType(["ERROR"])[0];
	return found === undefined || found === null ? null : found.startPosition.row + 1;
};

export type TreeSitterOptions = {
	// The languages that have a grammar; defaults to all of them. A language outside it is listed without symbols (the grammar is
	// missing), as `status` reports.
	languages?: readonly LanguageId[];
};

export const createTreeSitterParser = (options: TreeSitterOptions = {}): LanguageParser => {
	const supported = new Set<LanguageId>(options.languages ?? LANGUAGE_IDS);
	return {
		version: TREE_SITTER_PARSER_VERSION,
		supports: (language) => supported.has(language),
		parse: async ({ language, text }): Promise<ParseOutput> => {
			// Loaded here, not at the top of the module: a command that never parses does not read the runtime.
			const { parserFor } = await import("./grammars.js");
			const parser = await parserFor(language);
			const tree = parser.parse(text);
			if (tree === null) throw new Error("the parser gave no tree");
			try {
				const output = walk(tree.rootNode, SPECS[language]);
				// Tree-sitter reads on after a syntax error, so a file with a typo still gives its symbols. A file that gives nothing at all
				// and has errors is not code of this language (or is cut off): that is a parse failure, listed with its error.
				if (tree.rootNode.hasError && output.symbols.length === 0 && output.edges.length === 0 && text.trim() !== "") {
					const line = firstErrorLine(tree.rootNode);
					throw new Error(line === null ? "syntax error" : `syntax error at line ${line}`);
				}
				return output;
			} finally {
				tree.delete();
			}
		},
		resolveImport,
	};
};
