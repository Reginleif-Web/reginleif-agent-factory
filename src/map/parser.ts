import type { LanguageId } from "./language.js";

import { createTreeSitterParser } from "./tree-sitter-parser.js";

// The parser seam. ensureFresh calls the parser for every added or changed
// text file whose language the parser supports, and stores what it returns. Nothing else in src/map/ knows a grammar.

export const SYMBOL_KINDS = ["function", "method", "class", "type", "interface", "enum", "constant", "variable"] as const;
export type SymbolKind = (typeof SYMBOL_KINDS)[number];

export type ParsedSymbol = {
	name: string;
	kind: SymbolKind;
	// 1-based, inclusive.
	startLine: number;
	endLine: number;
	// Index (in the same `symbols` array) of the enclosing symbol, null at the top level of the file.
	parent: number | null;
	exported: boolean;
};

export const EDGE_KINDS = ["import", "call", "reference"] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

export type RawEdge = {
	kind: EdgeKind;
	// Index in `symbols` of the symbol the edge starts in, null when it starts at the top level of the file.
	from: number | null;
	// An import: the module specifier as written (`./a`, `os.path`). A call or reference: the name used.
	target: string;
	// 1-based line of the use.
	line: number;
};

export type ParseOutput = { symbols: ParsedSymbol[]; edges: RawEdge[] };

export type ParseRequest = { path: string; language: LanguageId; text: string };

// The files of one worktree as repository-relative slash paths, for resolving an import to a file.
// `filesIn` lists the files directly inside a folder (a Go import names a folder); `readText` reads a small file of the tree (Go's
// `go.mod`, for the module path). Both are optional: a parser that does not need them works with an index that has only `has`.
export type FileIndex = { has(path: string): boolean; filesIn?(directory: string): readonly string[]; readText?(path: string): string | null };

export type LanguageParser = {
	// Names the parser and its query set. A file is parsed again when the stored version differs, so a change of queries or
	// grammars takes effect without a file changing. Bump it whenever the output for the same text could differ.
	version: string;
	// True when this parser has a grammar for the language. A file in another language is listed without symbols;
	// `raf map status` names the languages that are in the tree and not supported.
	supports(language: LanguageId): boolean;
	// Text and language to symbols and raw edges. A throw is a parse failure: the file is listed with the error text and
	// the update goes on (spec: "A file that fails to parse is listed with its error and does not stop the update").
	parse(request: ParseRequest): Promise<ParseOutput>;
	// Resolves an import specifier of `from` to a path in `files` where the language makes it a path question, else null
	// (the edge stays by name). Optional: a parser without it leaves every import by name.
	resolveImport?(from: { path: string; language: LanguageId }, specifier: string, files: FileIndex): string | null;
};

export const stubParser: LanguageParser = {
	version: "stub-1",
	supports: () => false,
	parse: async () => ({ symbols: [], edges: [] }),
};

// The parser ensureFresh uses unless a caller passes another: tree-sitter, with the grammars of every language of the map.
export const createDefaultParser = (): LanguageParser => createTreeSitterParser();
