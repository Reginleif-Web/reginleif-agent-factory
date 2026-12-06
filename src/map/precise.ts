import { createHash } from "node:crypto";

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
};

export type PreciseResolver = {
	// null when no symbol has this id.
	references(store: MapStore, runtime: MapRuntime, symbolId: number): Promise<PreciseResult | null>;
	// The program kept for a worktree is dropped.
	dispose(): void;
};

type SymbolRow = { id: number; name: string; kind: string; startLine: number; endLine: number; fileId: number; path: string; language: string | null; hash: string | null; worktreeId: number };
type SourceFileRow = { path: string; hash: string };
type RawReference = { path: string; line: number; kind: ReferenceKind };

class BudgetExceeded extends Error {}

// A program kept between questions of one process: the language service, the text it reads and the hashes the text was read for.
type Session = {
	ts: TypeScriptApi;
	service: Ts.LanguageService;
	root: string;
	texts: Map<string, string>;
	hashes: Map<string, string>;
	options: Ts.CompilerOptions;
	configKey: string;
	deadline: number;
	now: () => number;
};

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

const isSourcePath = (language: string | null): boolean => language !== null && (SOURCE_LANGUAGES as readonly string[]).includes(language);
const isConfigPath = (path: string): boolean => /(^|\/)(tsconfig[^/]*|jsconfig[^/]*|package)\.json$/u.test(path);

type ProgramInput = { sources: SourceFileRow[]; configs: SourceFileRow[]; key: string; bytes: number };

// The files the program is made of and the key of their content, from the map alone (no disk read).
const programInput = (store: MapStore, worktreeId: number, budgetMs: number): ProgramInput => {
	const rows = store.db.query("SELECT path, language, hash, size FROM files WHERE worktree_id = ? AND kind = 'text' AND hash IS NOT NULL ORDER BY path").all(worktreeId) as { path: string; language: string | null; hash: string; size: number }[];
	const sources: SourceFileRow[] = [];
	const configs: SourceFileRow[] = [];
	let bytes = 0;
	for (const row of rows) {
		if (isSourcePath(row.language)) {
			sources.push({ path: row.path, hash: row.hash });
			bytes += row.size;
		} else if (isConfigPath(row.path)) configs.push({ path: row.path, hash: row.hash });
	}
	const text = [RESOLVER_VERSION, String(budgetMs), ...sources.map((row) => `s ${row.path} ${row.hash}`), ...configs.map((row) => `c ${row.path} ${row.hash}`)].join("\n");
	return { sources, configs, key: sha(text), bytes };
};

const enclosingOf = (store: MapStore, fileId: number, line: number): PreciseReference["enclosing"] => {
	const row = store.db.query("SELECT id, name, kind FROM symbols WHERE file_id = ? AND start_line <= ? AND end_line >= ? ORDER BY (end_line - start_line) ASC, id DESC LIMIT 1").get(fileId, line, line) as { id: number; name: string; kind: string } | null;
	return row;
};

const fileIdsOf = (store: MapStore, worktreeId: number): Map<string, number> =>
	new Map((store.db.query("SELECT id, path FROM files WHERE worktree_id = ?").all(worktreeId) as { id: number; path: string }[]).map((row) => [row.path, row.id]));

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
// did not report becomes a new edge. Edges the symbol had before are released first, so a use that is gone does not stay precise.
// One transaction; skipped when the symbol was replaced or removed since it was read (the answer is still returned).
const writeEdges = (store: MapStore, symbol: SymbolRow, references: readonly PreciseReference[]): void => {
	store.transaction(() => {
		const current = store.db.query("SELECT f.hash AS hash FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?").get(symbol.id) as { hash: string | null } | null;
		if (current === null || current.hash !== symbol.hash) return;
		store.db.query("UPDATE edges SET precise = 0, to_symbol_id = NULL WHERE to_symbol_id = ?").run(symbol.id);
		const ids = fileIdsOf(store, symbol.worktreeId);
		const free = store.db.query("SELECT id FROM edges WHERE file_id = ? AND line = ? AND target = ? AND kind IN ('call', 'reference') AND to_symbol_id IS NULL AND precise = 0 LIMIT 1");
		const upgrade = store.db.query("UPDATE edges SET to_symbol_id = ?, precise = 1, kind = ? WHERE id = ?");
		const insert = store.db.query("INSERT INTO edges (file_id, from_symbol_id, kind, target, line, to_symbol_id, precise) VALUES (?, ?, ?, ?, ?, ?, 1)");
		for (const reference of references) {
			if (reference.kind === "import") continue;
			const fileId = ids.get(reference.path);
			if (fileId === undefined) continue;
			const open = free.get(fileId, reference.line, symbol.name) as { id: number } | null;
			if (open !== null) upgrade.run(symbol.id, reference.kind, open.id);
			else insert.run(fileId, reference.enclosing?.id ?? null, reference.kind, symbol.name, reference.line, symbol.id);
		}
	});
};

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

const readConfig = (ts: TypeScriptApi, root: string, configs: readonly SourceFileRow[]): Ts.CompilerOptions => {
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
		const read = ts.readConfigFile(`${root}/${rootConfig.path}`, (path) => ts.sys.readFile(path));
		if (read.config !== undefined) {
			// No file listing: the program's files are the map's, not the config's include patterns.
			const parsed = ts.parseJsonConfigFileContent(read.config, { ...ts.sys, readDirectory: () => [] }, root, undefined, `${root}/${rootConfig.path}`);
			options = { ...base, ...parsed.options };
		}
	}
	// What a reference question needs and nothing it does not: the program is read, never emitted or type-checked for errors.
	return { ...options, allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, composite: false, incremental: false, declaration: false, declarationMap: false, sourceMap: false, outDir: undefined, tsBuildInfoFile: undefined };
};

const createSession = (ts: TypeScriptApi, root: string, now: () => number): Session => {
	const session: Session = { ts, service: undefined as unknown as Ts.LanguageService, root, texts: new Map(), hashes: new Map(), options: {}, configKey: "", deadline: Number.POSITIVE_INFINITY, now };
	// The repository's files come from memory (what the map holds, edits included); anything else (the compiler's libraries, typings
	// in node_modules) from disk.
	const lookup = (fileName: string): string | undefined => session.texts.get(fileName.replaceAll("\\", "/"));
	const host: Ts.LanguageServiceHost = {
		getCompilationSettings: () => session.options,
		getScriptFileNames: () => [...session.texts.keys()],
		getScriptVersion: (fileName) => session.hashes.get(fileName.replaceAll("\\", "/")) ?? "0",
		getScriptSnapshot: (fileName) => {
			if (session.now() > session.deadline) throw new BudgetExceeded("program build over budget");
			const text = lookup(fileName) ?? ts.sys.readFile(fileName);
			return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
		},
		getCurrentDirectory: () => root,
		getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
		fileExists: (fileName) => session.texts.has(fileName.replaceAll("\\", "/")) || ts.sys.fileExists(fileName),
		readFile: (fileName) => lookup(fileName) ?? ts.sys.readFile(fileName),
		directoryExists: (path) => ts.sys.directoryExists(path),
		getDirectories: (path) => ts.sys.getDirectories(path),
		realpath: ts.sys.realpath,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getCancellationToken: () => ({ isCancellationRequested: () => session.now() > session.deadline }),
	};
	session.service = ts.createLanguageService(host, ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames, root));
	return session;
};

// Reads the text of the files whose content differs from what the session holds and drops the files that are gone.
const syncSession = async (session: Session, runtime: MapRuntime, input: ProgramInput): Promise<void> => {
	const wanted = new Map(input.sources.map((row) => [`${session.root}/${row.path}`, row]));
	for (const name of [...session.texts.keys()]) {
		if (!wanted.has(name)) {
			session.texts.delete(name);
			session.hashes.delete(name);
		}
	}
	const changed = [...wanted].filter(([name, row]) => session.hashes.get(name) !== row.hash);
	await mapLimit(changed, READ_CONCURRENCY, async ([name, row]) => {
		if (session.now() > session.deadline) throw new BudgetExceeded("reading the sources took too long");
		let text: string;
		try {
			text = await runtime.fs.readText(joinPath(session.root, row.path));
		} catch {
			// Gone since the map looked: the program goes without it; the next update removes the row.
			return;
		}
		session.texts.set(name, text);
		session.hashes.set(name, row.hash);
	});
	const configKey = sha(input.configs.map((row) => `${row.path} ${row.hash}`).join("\n"));
	if (configKey !== session.configKey) {
		session.options = readConfig(session.ts, session.root, input.configs);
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
	const sessions = new Map<string, Session>();
	// Questions are answered one at a time: a session is not safe for two at once.
	let queue: Promise<unknown> = Promise.resolve();

	const answer = async (store: MapStore, runtime: MapRuntime, symbolId: number): Promise<PreciseResult | null> => {
		const symbol = readSymbol(store, symbolId);
		if (symbol === null) return null;
		const summary = { id: symbol.id, name: symbol.name, path: symbol.path, startLine: symbol.startLine };
		const byName = (reason: ByNameReason): PreciseResult => ({ symbol: summary, precision: "by-name", reason, references: byNameReferences(store, symbol), cached: false });
		if (!isSourcePath(symbol.language) || symbol.hash === null) return byName("language");
		const input = programInput(store, symbol.worktreeId, budgetMs);
		const stored = store.db.query("SELECT result FROM precise_results WHERE program_key = ? AND path = ? AND name = ? AND start_line = ?").get(input.key, symbol.path, symbol.name, symbol.startLine) as { result: string } | null;
		if (stored !== null) {
			const references = withEnclosing(store, symbol.worktreeId, JSON.parse(stored.result) as RawReference[]);
			writeEdges(store, symbol, references);
			return { symbol: summary, precision: "precise", reason: null, references, cached: true };
		}
		if (store.getMeta(BUDGET_META_KEY) === input.key || input.bytes > maxSourceBytes) return byName("budget");
		const now = options.now ?? ((): number => runtime.clock.now().getTime());
		let outcome: { references: RawReference[] } | "declaration";
		const sessionKey = store.repo.worktreeKey;
		let api: TypeScriptApi | undefined;
		try {
			compiler ??= loader();
			const ts = await compiler;
			api = ts;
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
			if (api === undefined) compiler = undefined;
			if (error instanceof BudgetExceeded || (api !== undefined && error instanceof api.OperationCanceledException)) {
				store.setMeta(BUDGET_META_KEY, input.key);
				return byName("budget");
			}
			return byName("compiler");
		}
		if (outcome === "declaration") return byName("declaration");
		store.transaction(() => {
			store.db.query("DELETE FROM precise_results WHERE path = ? AND name = ? AND start_line = ?").run(symbol.path, symbol.name, symbol.startLine);
			store.db.query("INSERT INTO precise_results (program_key, path, name, start_line, result) VALUES (?, ?, ?, ?, ?)").run(input.key, symbol.path, symbol.name, symbol.startLine, JSON.stringify(outcome.references));
		});
		const references = withEnclosing(store, symbol.worktreeId, outcome.references);
		writeEdges(store, symbol, references);
		return { symbol: summary, precision: "precise", reason: null, references, cached: false };
	};

	return {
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
