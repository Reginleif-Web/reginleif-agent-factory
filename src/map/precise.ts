import { createHash } from "node:crypto";
import { dirname } from "node:path";

import type * as Ts from "typescript-api";

import type { LanguageId } from "./language.js";
import type { MapRuntime } from "./runtime.js";
import type { MapStore } from "./store.js";

import { joinPath } from "../file-system.js";
import { mapLimit } from "./files.js";

// Precise references of a TypeScript or JavaScript symbol: who really calls or uses it, as the TypeScript compiler's language
// service resolves it (a namesake in another module is not a caller). Rig's own compiler is used, never the target repository's, and
// it is imported only when a question about a TypeScript/JavaScript symbol needs a program that is not cached yet.
//
// Callers must have brought the map up to date (ensureFresh) first: the program is built from the files table (which files, and
// their content hashes), and file text is read from disk, so an uncommitted edit is seen once the map has seen it.

// Rig's `typescript` dependency is the native compiler without a JavaScript API; the API is reached as `typescript-api` (TypeScript 5).
export type TypeScriptApi = typeof Ts;
export type CompilerLoader = () => Promise<TypeScriptApi>;

export const loadTypeScript: CompilerLoader = async () => {
	const loaded = await import("typescript-api");
	// Whether the module comes as a namespace or as a CommonJS default depends on the runtime that imports it.
	return (loaded as unknown as { default?: TypeScriptApi }).default ?? loaded;
};

// How long building the program and answering one question may take before the answer falls back to by-name edges.
export const PROGRAM_BUDGET_MS = 20_000;
// Assumed rate of building the program and answering one question: 1 MB of source per second. Measured at about 6 MB/s (7.3 MB of
// TypeScript in 810 files, default libraries included, answered in 1.2 s warm disk cache, 2.8 s cold disk cache; Windows 11, Bun),
// so the assumption holds with a margin. A program over budget x rate (20 MB) is not even tried: a huge repository answers by name
// at once instead of after the whole budget.
const SOURCE_BYTES_PER_MS = 1000;
export const MAX_PROGRAM_SOURCE_BYTES = PROGRAM_BUDGET_MS * SOURCE_BYTES_PER_MS;
// Files read at once while the program's text is loaded.
const READ_CONCURRENCY = 16;
// Reference rows kept per symbol: a runaway answer (a utility used in every file) is cut by the caller's limit, not here, but the
// stored JSON must stay bounded.
const MAX_STORED_REFERENCES = 20_000;

const SOURCE_LANGUAGES: readonly LanguageId[] = ["typescript", "tsx", "javascript"];
const BUDGET_META_KEY = "precise-over-budget";
// The format of the stored result and of the key: bump when either changes meaning.
const RESOLVER_VERSION = "1";

export type ReferenceKind = "call" | "reference" | "import";
export type PreciseReference = {
	path: string;
	line: number;
	kind: ReferenceKind;
	// The innermost symbol of the map that contains the use, null at the top level of the file.
	enclosing: { id: number; name: string; kind: string } | null;
};

// `language`: the symbol is not TypeScript/JavaScript. `budget`: the program is too large or took too long. `declaration`: the
// declaration was not found in the file's current text (the symbol row is out of step with the file). `compiler`: the compiler failed.
export type ByNameReason = "language" | "budget" | "declaration" | "compiler";

export type PreciseResult = {
	symbol: { id: number; name: string; path: string; startLine: number };
	// precise: resolved by the compiler, edges written with precise = 1. by-name: the edges of the map with this name, unresolved.
	precision: "precise" | "by-name";
	reason: ByNameReason | null;
	references: PreciseReference[];
	// True when the answer came from the stored result without building a program.
	cached: boolean;
};

export type PreciseOptions = {
	loader?: CompilerLoader;
	budgetMs?: number;
	maxSourceBytes?: number;
	// Milliseconds; tests inject a clock to cross the budget without waiting.
	now?: () => number;
	// Test seam: called after the answer is computed and before it is written to the map, where another process's update can land.
	beforeWrite?: () => void;
};

export type PreciseResolver = {
	// null when no symbol has this id.
	references(store: MapStore, runtime: MapRuntime, symbolId: number): Promise<PreciseResult | null>;
	// True once a question found a file whose text on disk is not the text the map holds the hash of (an edit the map has not seen):
	// that answer was by name and nothing was stored for it, and the caller should bring the map up to date and ask again.
	sawStaleText(): boolean;
	// The program kept for a worktree is dropped.
	dispose(): void;
};

type SymbolRow = { id: number; name: string; kind: string; startLine: number; endLine: number; fileId: number; path: string; language: string | null; hash: string | null; worktreeId: number };
type SourceFileRow = { path: string; hash: string; size: number };
type RawReference = { path: string; line: number; kind: ReferenceKind };

class BudgetExceeded extends Error {}
// The disk holds other bytes for a file than the map's hash says (or no longer holds it).
class StaleText extends Error {}

// A program kept between questions of one process: the language service, the text it reads and the hashes the text was read for.
type Session = {
	ts: TypeScriptApi;
	service: Ts.LanguageService;
	root: string;
	texts: Map<string, string>;
	hashes: Map<string, string>;
	// The JSON files of the worktree (configs and data modules): read by the compiler but not roots of the program.
	data: Map<string, string>;
	dataHashes: Map<string, string>;
	// What the compiler may read from disk (see createSession).
	disk: ConfigHost;
	// The folders (folded, slash form) that hold a file of the map, the worktree root included.
	dirs: Set<string>;
	fold: (text: string) => string;
	options: Ts.CompilerOptions;
	configKey: string;
	deadline: number;
	now: () => number;
};

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const decoder = new TextDecoder("utf-8");

const isSourcePath = (language: string | null): boolean => language !== null && (SOURCE_LANGUAGES as readonly string[]).includes(language);
// Every JSON file is an input of the program: tsconfig/jsconfig and what they extend, package.json, and data modules imported under
// resolveJsonModule. A config can name any file, so no narrower pattern is safe.
const isDataPath = (path: string): boolean => path.endsWith(".json");

// Whether a file is part of what the TypeScript program is built from (and so of its key): a change of such a file, or its
// appearance or removal, can change what a precise edge of any file of the worktree resolves to.
export const isProgramInput = (path: string, language: string | null): boolean => isSourcePath(language) || isDataPath(path);

type ProgramInput = { sources: SourceFileRow[]; configs: SourceFileRow[]; key: string; bytes: number; compilerVersion: string };

// The files the program is made of and the key of their content, from the map alone (no disk read).
const programInput = (store: MapStore, worktreeId: number, budgetMs: number, compilerVersion: string): ProgramInput => {
	const rows = store.db.query("SELECT path, language, hash, size FROM files WHERE worktree_id = ? AND kind = 'text' AND hash IS NOT NULL ORDER BY path").all(worktreeId) as { path: string; language: string | null; hash: string; size: number }[];
	const sources: SourceFileRow[] = [];
	const configs: SourceFileRow[] = [];
	let bytes = 0;
	for (const row of rows) {
		if (isSourcePath(row.language)) {
			sources.push({ path: row.path, hash: row.hash, size: row.size });
			bytes += row.size;
		} else if (isDataPath(row.path)) configs.push({ path: row.path, hash: row.hash, size: row.size });
	}
	const text = [RESOLVER_VERSION, compilerVersion, String(budgetMs), ...sources.map((row) => `s ${row.path} ${row.hash}`), ...configs.map((row) => `c ${row.path} ${row.hash}`)].join("\n");
	return { sources, configs, key: sha(text), bytes, compilerVersion };
};

const enclosingOf = (store: MapStore, fileId: number, line: number): PreciseReference["enclosing"] => {
	const row = store.db.query("SELECT id, name, kind FROM symbols WHERE file_id = ? AND start_line <= ? AND end_line >= ? ORDER BY (end_line - start_line) ASC, id DESC LIMIT 1").get(fileId, line, line) as { id: number; name: string; kind: string } | null;
	return row;
};

const fileIdsOf = (store: MapStore, worktreeId: number): Map<string, number> =>
	new Map((store.db.query("SELECT id, path FROM files WHERE worktree_id = ?").all(worktreeId) as { id: number; path: string }[]).map((row) => [row.path, row.id]));

// The references with the innermost symbol that contains each, from the map as it is now: the caller's snapshot or transaction.
const withEnclosing = (store: MapStore, worktreeId: number, raw: readonly RawReference[]): PreciseReference[] => {
	const ids = fileIdsOf(store, worktreeId);
	return raw.map((reference) => {
		const fileId = ids.get(reference.path);
		return { ...reference, enclosing: fileId === undefined ? null : enclosingOf(store, fileId, reference.line) };
	});
};

// Edges of the map that use this name, as they were written by the parser: nothing resolved.
const byNameReferences = (store: MapStore, symbol: SymbolRow): PreciseReference[] => {
	const rows = store.db
		.query("SELECT f.path AS path, e.line AS line, e.kind AS kind, s.id AS sid, s.name AS sname, s.kind AS skind FROM edges e JOIN files f ON f.id = e.file_id LEFT JOIN symbols s ON s.id = e.from_symbol_id WHERE f.worktree_id = ? AND e.target = ? AND e.kind IN ('call', 'reference') ORDER BY f.path, e.line")
		.all(symbol.worktreeId, symbol.name) as { path: string; line: number; kind: ReferenceKind; sid: number | null; sname: string | null; skind: string | null }[];
	return rows.map((row) => ({ path: row.path, line: row.line, kind: row.kind, enclosing: row.sid === null ? null : { id: row.sid, name: row.sname ?? "", kind: row.skind ?? "" } }));
};

// Marks the use sites the compiler resolved to this symbol: a by-name edge on the same line and name is upgraded, a use the parser
// did not report becomes a new edge (inferred). Edges the symbol had before are released first, so a use that is gone does not stay
// precise. Returns the references with their enclosing symbols.
//
// One transaction, and every id in it (the symbol, the files, the enclosing symbols) is read inside it: the answer was computed from
// a map that another process may have updated since, and an id read before could name a row that is gone. Nothing is written when
// the symbol was replaced or removed, or when the program is not the one the answer was computed for (a file of it changed): a
// precise edge is true only for its program. The references are still returned, as of the map the transaction saw.
const persist = (store: MapStore, symbol: SymbolRow, input: ProgramInput, budgetMs: number, raw: readonly RawReference[]): PreciseReference[] =>
	store.derivedTransaction(() => {
		const references = withEnclosing(store, symbol.worktreeId, raw);
		if (readSymbol(store, symbol.id) === null || programInput(store, symbol.worktreeId, budgetMs, input.compilerVersion).key !== input.key) return references;
		store.db.query("UPDATE edges SET precise = 0, to_symbol_id = NULL WHERE to_symbol_id = ? AND inferred = 0").run(symbol.id);
		store.db.query("DELETE FROM edges WHERE to_symbol_id = ? AND inferred = 1").run(symbol.id);
		const ids = fileIdsOf(store, symbol.worktreeId);
		const free = store.db.query("SELECT id FROM edges WHERE file_id = ? AND line = ? AND target = ? AND kind IN ('call', 'reference') AND to_symbol_id IS NULL AND precise = 0 LIMIT 1");
		const upgrade = store.db.query("UPDATE edges SET to_symbol_id = ?, precise = 1, kind = ? WHERE id = ?");
		const insert = store.db.query("INSERT INTO edges (file_id, from_symbol_id, kind, target, line, to_symbol_id, precise, inferred) VALUES (?, ?, ?, ?, ?, ?, 1, 1)");
		for (const reference of references) {
			if (reference.kind === "import") continue;
			const fileId = ids.get(reference.path);
			if (fileId === undefined) continue;
			const open = free.get(fileId, reference.line, symbol.name) as { id: number } | null;
			if (open !== null) upgrade.run(symbol.id, reference.kind, open.id);
			else insert.run(fileId, reference.enclosing?.id ?? null, reference.kind, symbol.name, reference.line, symbol.id);
		}
		return references;
	});

// ---- the compiler side ----------------------------------------------------------------------------------------------------------------

const DECLARATION_PARENTS = (ts: TypeScriptApi): ((node: Ts.Node) => boolean) => (node) =>
	ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isMethodDeclaration(node) || ts.isVariableDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
	ts.isEnumDeclaration(node) || ts.isEnumMember(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) || ts.isMethodSignature(node) || ts.isGetAccessorDeclaration(node) ||
	ts.isSetAccessorDeclaration(node) || ts.isClassExpression(node) || ts.isFunctionExpression(node) || ts.isModuleDeclaration(node);

// Visits the nodes of a file that can contain a position of `wanted` (the identifiers are the leaves that matter).
const visitIdentifiers = (ts: TypeScriptApi, sourceFile: Ts.SourceFile, low: number, high: number, visit: (identifier: Ts.Identifier) => void): void => {
	const walk = (node: Ts.Node): void => {
		if (node.getEnd() < low || node.getFullStart() > high) return;
		if (ts.isIdentifier(node)) visit(node);
		ts.forEachChild(node, walk);
	};
	walk(sourceFile);
};

// The identifier that declares `symbol` in the file's current text: its name, on a line inside the symbol's stored range; when the
// range holds several, the first (the outermost declaration comes first in the text).
const findDeclaration = (ts: TypeScriptApi, sourceFile: Ts.SourceFile, symbol: SymbolRow): Ts.Identifier | null => {
	const isDeclaration = DECLARATION_PARENTS(ts);
	const lineOf = (position: number): number => sourceFile.getLineAndCharacterOfPosition(position).line + 1;
	const low = sourceFile.getPositionOfLineAndCharacter(Math.max(0, symbol.startLine - 1), 0);
	const high = symbol.endLine >= sourceFile.getLineStarts().length ? sourceFile.getEnd() : sourceFile.getPositionOfLineAndCharacter(symbol.endLine, 0);
	let found: Ts.Identifier | null = null;
	visitIdentifiers(ts, sourceFile, low, high, (identifier) => {
		if (found !== null || identifier.text !== symbol.name) return;
		const parent = identifier.parent;
		if (!isDeclaration(parent) || (parent as Ts.NamedDeclaration).name !== identifier) return;
		const line = lineOf(identifier.getStart(sourceFile));
		if (line >= symbol.startLine && line <= symbol.endLine) found = identifier;
	});
	return found;
};

const classify = (ts: TypeScriptApi, identifier: Ts.Identifier): ReferenceKind => {
	const parent = identifier.parent;
	if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isImportEqualsDeclaration(parent) || ts.isExportSpecifier(parent)) return "import";
	let node: Ts.Node = identifier;
	if (ts.isPropertyAccessExpression(parent) && parent.name === identifier) node = parent;
	const outer = node.parent;
	if ((ts.isCallExpression(outer) || ts.isNewExpression(outer)) && outer.expression === node) return "call";
	if (ts.isTaggedTemplateExpression(outer) && outer.tag === node) return "call";
	if ((ts.isJsxOpeningElement(outer) || ts.isJsxSelfClosingElement(outer)) && outer.tagName === node) return "call";
	if (ts.isDecorator(outer) && outer.expression === node) return "call";
	return "reference";
};

// The file system the compiler reads the configs through: the repository's JSON files come from memory (verified against the map's
// hashes), anything else from disk.
type ConfigHost = { readFile(path: string): string | undefined; fileExists(path: string): boolean };

const readConfig = (ts: TypeScriptApi, root: string, configs: readonly SourceFileRow[], host: ConfigHost): Ts.CompilerOptions => {
	const base: Ts.CompilerOptions = {
		target: ts.ScriptTarget.ESNext,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		resolveJsonModule: true,
		esModuleInterop: true,
		allowImportingTsExtensions: true,
		jsx: ts.JsxEmit.Preserve,
	};
	const rootConfig = configs.find((row) => row.path === "tsconfig.json") ?? configs.find((row) => row.path === "jsconfig.json");
	let options = base;
	if (rootConfig !== undefined) {
		const read = ts.readConfigFile(`${root}/${rootConfig.path}`, (path) => host.readFile(path));
		if (read.config !== undefined) {
			// No file listing: the program's files are the map's, not the config's include patterns.
			const parsed = ts.parseJsonConfigFileContent(read.config, { ...ts.sys, readFile: (path) => host.readFile(path), fileExists: (path) => host.fileExists(path), readDirectory: () => [] }, root, undefined, `${root}/${rootConfig.path}`);
			options = { ...base, ...parsed.options };
		}
	}
	// What a reference question needs and nothing it does not: the program is read, never emitted or type-checked for errors.
	return { ...options, allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, composite: false, incremental: false, declaration: false, declarationMap: false, sourceMap: false, outDir: undefined, tsBuildInfoFile: undefined };
};

const createSession = (ts: TypeScriptApi, root: string, now: () => number): Session => {
	// The disk is read only for what is not the repository: the compiler's own library files, and paths outside the worktree (a
	// config extending a shared base). A path under the worktree root is the map's or nothing: an ignored file, a file reached through
	// a symbolic link, a typing in node_modules are not part of the map, and a link could lead outside the repository altogether.
	const fold = (text: string): string => (ts.sys.useCaseSensitiveFileNames ? text : text.toLowerCase());
	const slashed = (path: string): string => path.replaceAll("\\", "/");
	const rootPrefix = fold(`${slashed(root).replace(/\/+$/u, "")}/`);
	const libraryPrefix = fold(`${slashed(dirname(ts.getDefaultLibFilePath({})))}/`);
	const mayReadDisk = (path: string): boolean => {
		const name = fold(slashed(path));
		return name.startsWith(libraryPrefix) || !name.startsWith(rootPrefix);
	};
	const disk: ConfigHost = {
		readFile: (path) => (mayReadDisk(path) ? ts.sys.readFile(path) : undefined),
		fileExists: (path) => mayReadDisk(path) && ts.sys.fileExists(path),
	};
	const session: Session = { ts, service: undefined as unknown as Ts.LanguageService, root, texts: new Map(), hashes: new Map(), data: new Map(), dataHashes: new Map(), disk, dirs: new Set(), fold, options: {}, configKey: "", deadline: Number.POSITIVE_INFINITY, now };
	// The repository's files come from memory (what the map holds, checked against its hashes); anything else from `disk`.
	const lookup = (fileName: string): string | undefined => {
		const name = fileName.replaceAll("\\", "/");
		return session.texts.get(name) ?? session.data.get(name);
	};
	const host: Ts.LanguageServiceHost = {
		getCompilationSettings: () => session.options,
		getScriptFileNames: () => [...session.texts.keys()],
		getScriptVersion: (fileName) => {
			const name = fileName.replaceAll("\\", "/");
			return session.hashes.get(name) ?? session.dataHashes.get(name) ?? "0";
		},
		getScriptSnapshot: (fileName) => {
			if (session.now() > session.deadline) throw new BudgetExceeded("program build over budget");
			const text = lookup(fileName) ?? disk.readFile(fileName);
			return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
		},
		getCurrentDirectory: () => root,
		getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
		fileExists: (fileName) => lookup(fileName) !== undefined || disk.fileExists(fileName),
		readFile: (fileName) => lookup(fileName) ?? disk.readFile(fileName),
		// Under the worktree a folder exists when the map has a file in it (a folder the map knows nothing of is not part of the repository).
		directoryExists: (path) => (mayReadDisk(path) ? ts.sys.directoryExists(path) : session.dirs.has(fold(slashed(path)).replace(/\/+$/u, ""))),
		getDirectories: (path) => (mayReadDisk(path) ? ts.sys.getDirectories(path) : []),
		// A path under the worktree is its own real path: a link is never followed out of the repository.
		realpath: (path) => (mayReadDisk(path) ? (ts.sys.realpath?.(path) ?? path) : path),
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getCancellationToken: () => ({ isCancellationRequested: () => session.now() > session.deadline }),
	};
	session.service = ts.createLanguageService(host, ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames, root));
	return session;
};

// The text of a file of the map, read with the same call the update reads it with and accepted only when its bytes are the ones the
// map holds the hash of. A different text (an edit the map has not seen, a file that is gone) must not become part of a program whose
// answer is stored under the map's key: it throws StaleText and nothing is kept.
const readVerified = async (runtime: MapRuntime, root: string, row: SourceFileRow): Promise<string> => {
	let bytes: Uint8Array;
	try {
		bytes = await runtime.fs.readRange(joinPath(root, row.path), 0, row.size + 1);
	} catch {
		throw new StaleText(`${row.path} is gone`);
	}
	if (bytes.length !== row.size || createHash("sha256").update(bytes).digest("hex") !== row.hash) throw new StaleText(`${row.path} changed on disk`);
	return decoder.decode(bytes);
};

// Brings the session to the map's files: reads (and verifies) what differs from what the session holds, drops what is gone.
const syncSession = async (session: Session, runtime: MapRuntime, input: ProgramInput): Promise<void> => {
	const sync = async (rows: readonly SourceFileRow[], texts: Map<string, string>, hashes: Map<string, string>): Promise<void> => {
		const wanted = new Map(rows.map((row) => [`${session.root}/${row.path}`, row]));
		for (const name of [...texts.keys()]) {
			if (!wanted.has(name)) {
				texts.delete(name);
				hashes.delete(name);
			}
		}
		const changed = [...wanted].filter(([name, row]) => hashes.get(name) !== row.hash);
		await mapLimit(changed, READ_CONCURRENCY, async ([name, row]) => {
			if (session.now() > session.deadline) throw new BudgetExceeded("reading the sources took too long");
			const text = await readVerified(runtime, session.root, row);
			texts.set(name, text);
			hashes.set(name, row.hash);
		});
	};
	await sync(input.sources, session.texts, session.hashes);
	await sync(input.configs, session.data, session.dataHashes);
	session.dirs.clear();
	const rootName = session.fold(session.root.replaceAll("\\", "/").replace(/\/+$/u, ""));
	for (const name of [...session.texts.keys(), ...session.data.keys()]) {
		for (let folder = session.fold(name.slice(0, name.lastIndexOf("/"))); folder.length >= rootName.length && !session.dirs.has(folder); folder = folder.slice(0, folder.lastIndexOf("/"))) session.dirs.add(folder);
	}
	const configKey = sha(input.configs.map((row) => `${row.path} ${row.hash}`).join("\n"));
	if (configKey !== session.configKey) {
		session.options = readConfig(session.ts, session.root, input.configs, { readFile: (path) => session.data.get(path.replaceAll("\\", "/")) ?? session.disk.readFile(path), fileExists: (path) => session.data.has(path.replaceAll("\\", "/")) || session.disk.fileExists(path) });
		session.configKey = configKey;
	}
};

const compile = async (session: Session, runtime: MapRuntime, input: ProgramInput, symbol: SymbolRow, deadline: number): Promise<{ references: RawReference[] } | "declaration"> => {
	const { ts } = session;
	session.deadline = deadline;
	await syncSession(session, runtime, input);
	const program = session.service.getProgram();
	const fileName = `${session.root}/${symbol.path}`;
	const sourceFile = program?.getSourceFile(fileName);
	if (program === undefined || sourceFile === undefined) return "declaration";
	const declaration = findDeclaration(ts, sourceFile, symbol);
	if (declaration === null) return "declaration";
	const groups = session.service.findReferences(fileName, declaration.getStart(sourceFile)) ?? [];
	const prefix = `${session.root}/`;
	const compare = ts.sys.useCaseSensitiveFileNames ? (text: string): string => text : (text: string): string => text.toLowerCase();
	const wanted = new Map<string, { positions: Set<number> }>();
	for (const group of groups) {
		for (const reference of group.references) {
			if (reference.isDefinition === true) continue;
			const name = reference.fileName.replaceAll("\\", "/");
			if (!compare(name).startsWith(compare(prefix))) continue;
			const entry = wanted.get(name) ?? { positions: new Set<number>() };
			entry.positions.add(reference.textSpan.start);
			wanted.set(name, entry);
		}
	}
	const references: RawReference[] = [];
	for (const [name, entry] of wanted) {
		const file = program.getSourceFile(name);
		if (file === undefined) continue;
		const positions = [...entry.positions];
		const kinds = new Map<number, ReferenceKind>();
		visitIdentifiers(ts, file, Math.min(...positions), Math.max(...positions), (identifier) => {
			const start = identifier.getStart(file);
			if (entry.positions.has(start)) kinds.set(start, classify(ts, identifier));
		});
		const path = name.slice(prefix.length);
		for (const position of positions) references.push({ path, line: file.getLineAndCharacterOfPosition(position).line + 1, kind: kinds.get(position) ?? "reference" });
	}
	references.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
	// A use counted twice (the same position through two linked symbols) collapses; two uses on one line stay two.
	return { references: references.slice(0, MAX_STORED_REFERENCES) };
};

// ---- the resolver --------------------------------------------------------------------------------------------------------------------

const readSymbol = (store: MapStore, symbolId: number): SymbolRow | null =>
	store.db
		.query("SELECT s.id AS id, s.name AS name, s.kind AS kind, s.start_line AS startLine, s.end_line AS endLine, f.id AS fileId, f.path AS path, f.language AS language, f.hash AS hash, f.worktree_id AS worktreeId FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?")
		.get(symbolId) as SymbolRow | null;

export const createPreciseResolver = (options: PreciseOptions = {}): PreciseResolver => {
	const loader = options.loader ?? loadTypeScript;
	const budgetMs = options.budgetMs ?? PROGRAM_BUDGET_MS;
	const maxSourceBytes = options.maxSourceBytes ?? MAX_PROGRAM_SOURCE_BYTES;
	let compiler: Promise<TypeScriptApi> | undefined;
	let staleText = false;
	const sessions = new Map<string, Session>();
	// Questions are answered one at a time: a session is not safe for two at once.
	let queue: Promise<unknown> = Promise.resolve();

	const answer = async (store: MapStore, runtime: MapRuntime, symbolId: number): Promise<PreciseResult | null> => {
		const symbol = readSymbol(store, symbolId);
		if (symbol === null) return null;
		const summary = { id: symbol.id, name: symbol.name, path: symbol.path, startLine: symbol.startLine };
		const byName = (reason: ByNameReason): PreciseResult => ({ symbol: summary, precision: "by-name", reason, references: byNameReferences(store, symbol), cached: false });
		if (!isSourcePath(symbol.language) || symbol.hash === null) return byName("language");
		// The compiler is loaded before the key is made: its version is part of the key, so an upgrade of the package drops stored answers.
		let api: TypeScriptApi | undefined;
		try {
			compiler ??= loader();
			api = await compiler;
		} catch {
			compiler = undefined;
			return byName("compiler");
		}
		const input = programInput(store, symbol.worktreeId, budgetMs, api.version);
		const stored = store.db.query("SELECT result FROM precise_results WHERE program_key = ? AND path = ? AND name = ? AND start_line = ?").get(input.key, symbol.path, symbol.name, symbol.startLine) as { result: string } | null;
		if (stored !== null) {
			options.beforeWrite?.();
			const references = persist(store, symbol, input, budgetMs, JSON.parse(stored.result) as RawReference[]);
			return { symbol: summary, precision: "precise", reason: null, references, cached: true };
		}
		if (store.getMeta(BUDGET_META_KEY) === input.key || input.bytes > maxSourceBytes) return byName("budget");
		const now = options.now ?? ((): number => runtime.clock.now().getTime());
		let outcome: { references: RawReference[] } | "declaration";
		const sessionKey = store.repo.worktreeKey;
		const ts = api;
		try {
			let session = sessions.get(sessionKey);
			if (session === undefined) {
				session = createSession(ts, store.repo.root, now);
				sessions.set(sessionKey, session);
			}
			session.now = now;
			outcome = await compile(session, runtime, input, symbol, now() + budgetMs);
		} catch (error) {
			// A session that threw halfway may hold a half-updated program: it is rebuilt by the next question.
			sessions.delete(sessionKey);
			if (error instanceof StaleText) {
				// The disk is ahead of the map: by name from the map, nothing stored under its key, and the caller is told.
				staleText = true;
				return byName("declaration");
			}
			if (error instanceof BudgetExceeded || error instanceof ts.OperationCanceledException) {
				store.setMeta(BUDGET_META_KEY, input.key);
				return byName("budget");
			}
			return byName("compiler");
		}
		if (outcome === "declaration") return byName("declaration");
		// Stored under the key of the content it was computed from (every text the program read was verified against its hash).
		store.derivedTransaction(() => {
			store.db.query("DELETE FROM precise_results WHERE path = ? AND name = ? AND start_line = ?").run(symbol.path, symbol.name, symbol.startLine);
			store.db.query("INSERT INTO precise_results (program_key, path, name, start_line, result) VALUES (?, ?, ?, ?, ?)").run(input.key, symbol.path, symbol.name, symbol.startLine, JSON.stringify(outcome.references));
		});
		options.beforeWrite?.();
		const references = persist(store, symbol, input, budgetMs, outcome.references);
		return { symbol: summary, precision: "precise", reason: null, references, cached: false };
	};

	return {
		sawStaleText: () => staleText,
		references: (store, runtime, symbolId) => {
			const next = queue.then(() => answer(store, runtime, symbolId));
			queue = next.catch(() => undefined);
			return next;
		},
		dispose: () => {
			sessions.clear();
		},
	};
};
