import { createHash } from "node:crypto";

import type { ApiResult } from "../output.js";
import type { FileKind, ScannedFile, StoredFile, TreeDiff } from "./files.js";
import type { HistoryContext, HistoryIngest } from "./history.js";
import type { LanguageId } from "./language.js";
import type { FileIndex, LanguageParser, ParseOutput } from "./parser.js";
import type { MapRuntime } from "./runtime.js";
import type { MapStore, WorktreeRef } from "./store.js";

import { messagesFor } from "../messages.js";
import { apiFail, apiOk } from "../output.js";
import { errorText } from "../result.js";
import { joinPath } from "../file-system.js";
import { fileIndexOf,READ_TEXT_MAX_BYTES, RESOLUTION_TEXT_FILES } from "./file-index.js";
import { diffTree, isStale, listWorktreeFiles, mapLimit, readContent, scanFiles } from "./files.js";
import { discoverRepository } from "./git.js";
import { createDefaultHistory, HISTORY_SCOPE } from "./history.js";
import { detectLanguage } from "./language.js";
import { acquireUpdateLock, LOCK_WAIT_LIMIT_MS } from "./lock.js";
import { createDefaultParser, EDGE_KINDS, SYMBOL_KINDS } from "./parser.js";
import { isProgramInput } from "./precise.js";
import { databasePaths, MAP_STORE_FAILED, openStore, treeScope } from "./store.js";

// Files prepared (read, hashed, parsed) and then written in one transaction. The most a killed build loses is one batch: about 100
// files is a few hundred milliseconds of work, small enough to lose and large enough that the transaction overhead is noise.
export const BATCH_FILES = 100;
// Files read and parsed at once inside a batch.
const PREPARE_CONCURRENCY = 16;
// Rows of the second import pass written per transaction.
const IMPORT_PASS_ROWS = 500;
// A parse error is kept in the file's row; a runaway message is cut.
const PARSE_ERROR_MAX_CHARS = 500;

export type FreshProgress =
	| { phase: "files"; done: number; total: number }
	// text: the history reader's own progress text, e.g. `history 300/589`.
	| { phase: "history"; text: string };

export type FreshOptions = {
	// The parser and history readers; Task 2 and Task 3 supply the real ones through createDefaultParser / createDefaultHistory.
	parser?: LanguageParser;
	history?: HistoryIngest;
	// Files per batch (tests make it small).
	batchFiles?: number;
	// Overrides SCHEMA_VERSION (tests bump it to see the rebuild).
	schemaVersion?: number;
	// How long a call waits for another update before it gives up.
	lockWaitLimitMs?: number;
	progress?: (event: FreshProgress) => void;
	// Test seam: awaited after each committed batch, with the batch's number from 1. A throw ends the update where a kill would.
	afterBatch?: (batch: number) => void | Promise<void>;
};

type Prepared =
	| { action: "skip" }
	| { action: "touch"; file: ScannedFile; existing: StoredFile }
	| { action: "replace"; file: ScannedFile; existing: StoredFile | undefined; kind: FileKind; language: LanguageId | null; hash: string | null; parsedWith: string | null; parseError: string | null; output: ParseOutput | null };

type Environment = {
	runtime: MapRuntime;
	store: MapStore;
	parser: LanguageParser;
	history: HistoryIngest;
	options: FreshOptions;
};

const loadStoredFiles = (store: MapStore, worktreeId: number): Map<string, StoredFile> => {
	const rows = store.db.query("SELECT id, path, kind, language, size, mtime_ms AS mtimeMs, indexed_ms AS indexedMs, hash, parsed_with AS parsedWith FROM files WHERE worktree_id = ?").all(worktreeId) as StoredFile[];
	return new Map(rows.map((row) => [row.path, row]));
};

const historyContext = (environment: Environment): HistoryContext => ({
	runtime: environment.runtime,
	store: environment.store,
	root: environment.store.repo.root,
	progress: (text) => environment.options.progress?.({ phase: "history", text }),
});

type Scan = { diff: TreeDiff; scanned: ScannedFile[]; stored: Map<string, StoredFile> };

// Lists, stats and compares the working tree with the stored rows of `worktree`.
const scanTree = async (environment: Environment, worktree: WorktreeRef): Promise<ApiResult<Scan>> => {
	// The stored rows are read before the tree is scanned: a writer that commits in between only makes the comparison show more work.
	const stored = environment.store.snapshot(() => loadStoredFiles(environment.store, worktree.id));
	const listed = await listWorktreeFiles(environment.runtime, environment.store.repo.root);
	if (!listed.ok) return listed;
	const scanned = await scanFiles(environment.runtime, environment.store.repo.root, listed.value);
	return apiOk({ diff: diffTree(scanned, stored, environment.parser), scanned, stored });
};

// ---- the quick check -------------------------------------------------------------------------------------------------------------

// True when the map is complete and current: no difference between the tree and the stored rows, no update of the history due,
// and no update of this repository's map that did not end. Takes no lock; it only reads.
const isFresh = async (environment: Environment): Promise<ApiResult<boolean>> => {
	const { store } = environment;
	if (!store.schemaMatches()) return apiOk(false);
	const worktree = store.findWorktree();
	if (worktree === null) return apiOk(false);
	const scan = await scanTree(environment, worktree);
	if (!scan.ok) return scan;
	if (isStale(scan.value.diff)) return apiOk(false);
	if (await environment.history.needsUpdate(historyContext(environment))) return apiOk(false);
	// Last: a writer that started while the checks above ran has marked its scope unfinished by now (it marks before its first write).
	return apiOk(!store.anyUnfinished([HISTORY_SCOPE, treeScope(worktree.key)]));
};

// How many files the tree differs from the stored rows by (added, maybe changed, deleted), without writing anything: what
// `raf map status` calls pending. Null while the worktree has no row yet (nothing was ever built for it).
export type PendingFiles = { added: number; maybeChanged: number; deleted: number };
export const countPendingFiles = async (runtime: MapRuntime, store: MapStore, parser: LanguageParser = createDefaultParser()): Promise<ApiResult<PendingFiles | null>> => {
	const worktree = store.findWorktree();
	if (worktree === null) return apiOk(null);
	const environment: Environment = { runtime, store, parser, history: createDefaultHistory(), options: {} };
	const scan = await scanTree(environment, worktree);
	if (!scan.ok) return scan;
	// A file listed only because it is within the racy window (same size and time as stored, parsed by the current parser) is read
	// again by the next update but has not changed, so it is not pending work.
	const changed = scan.value.diff.maybeChanged.filter((file) => {
		const row = scan.value.stored.get(file.path);
		if (row === undefined) return true;
		const language = detectLanguage(file.path);
		const reparse = row.kind === "text" && language !== null && parser.supports(language) && row.parsedWith !== parser.version;
		return reparse || row.size !== file.size || row.mtimeMs !== file.mtimeMs || (file.kind === "file" ? row.kind !== "text" && row.kind !== "binary" : row.kind !== file.kind);
	});
	return apiOk({ added: scan.value.diff.added.length, maybeChanged: changed.length, deleted: scan.value.diff.deleted.length });
};

// ---- the update ------------------------------------------------------------------------------------------------------------------

const cutError = (error: unknown): string => errorText(error).slice(0, PARSE_ERROR_MAX_CHARS);

const checkOutput = (output: ParseOutput): void => {
	const count = output.symbols.length;
	for (const symbol of output.symbols) {
		if (!SYMBOL_KINDS.includes(symbol.kind)) throw new Error(`unknown symbol kind ${String(symbol.kind)}`);
		if (symbol.parent !== null && (!Number.isInteger(symbol.parent) || symbol.parent < 0 || symbol.parent >= count)) throw new Error(`symbol ${symbol.name} has a parent outside the file's symbols`);
	}
	for (const edge of output.edges) {
		if (!EDGE_KINDS.includes(edge.kind)) throw new Error(`unknown edge kind ${String(edge.kind)}`);
		if (edge.from !== null && (!Number.isInteger(edge.from) || edge.from < 0 || edge.from >= count)) throw new Error(`edge to ${edge.target} starts in a symbol outside the file's symbols`);
	}
};

// A file the reader could not read is listed as binary with the reason (`error` on the binary content); a plain binary has none.
const unreadableError = (content: { kind: "binary" }): string | null => (content as { error?: string }).error ?? null;

// Reads and parses one file; nothing is written. A file that fails to parse is still prepared, with its error.
const prepareFile = async (environment: Environment, file: ScannedFile, existing: StoredFile | undefined): Promise<Prepared> => {
	const { runtime, store, parser } = environment;
	if (file.kind !== "file") {
		const unchanged = existing !== undefined && existing.kind === file.kind && existing.size === file.size && existing.mtimeMs === file.mtimeMs;
		return unchanged ? { action: "touch", file, existing } : { action: "replace", file, existing, kind: file.kind, language: null, hash: null, parsedWith: null, parseError: null, output: null };
	}
	const content = await readContent(runtime, store.repo.root, file);
	if (content === null) return { action: "skip" };
	if (content.kind === "binary") return { action: "replace", file, existing, kind: "binary", language: null, hash: null, parsedWith: null, parseError: unreadableError(content), output: null };
	const language = detectLanguage(file.path);
	const supported = language !== null && parser.supports(language);
	if (existing !== undefined && existing.kind === "text" && existing.hash === content.hash && (!supported || existing.parsedWith === parser.version)) return { action: "touch", file, existing };
	if (!supported) return { action: "replace", file, existing, kind: "text", language, hash: content.hash, parsedWith: null, parseError: null, output: null };
	try {
		const output = await parser.parse({ path: file.path, language, text: content.text });
		checkOutput(output);
		return { action: "replace", file, existing, kind: "text", language, hash: content.hash, parsedWith: parser.version, parseError: null, output };
	} catch (error) {
		return { action: "replace", file, existing, kind: "text", language, hash: content.hash, parsedWith: parser.version, parseError: cutError(error), output: null };
	}
};

// Edges that point into the symbols of a file stop being precise when the file's symbols are replaced or removed.
const detachPrecise = (store: MapStore, fileId: number): void => {
	store.db.query("DELETE FROM edges WHERE inferred = 1 AND to_symbol_id IN (SELECT id FROM symbols WHERE file_id = ?)").run(fileId);
	store.db.query("UPDATE edges SET precise = 0, to_symbol_id = NULL WHERE to_symbol_id IN (SELECT id FROM symbols WHERE file_id = ?)").run(fileId);
};

// A precise edge is true for the TypeScript program it was computed under: the sources and JSON files of the worktree (precise.ts).
// When any of them changes, appears or goes, every precise edge of the worktree is stale: the ones the parser made are by name
// again, the ones precise resolution added (inferred) are removed. Inside the transaction that changes the file.
const invalidatePrecise = (store: MapStore, worktreeId: number): void => {
	store.db.query("DELETE FROM edges WHERE inferred = 1 AND file_id IN (SELECT id FROM files WHERE worktree_id = ?)").run(worktreeId);
	store.db.query("UPDATE edges SET precise = 0, to_symbol_id = NULL WHERE precise = 1 AND file_id IN (SELECT id FROM files WHERE worktree_id = ?)").run(worktreeId);
};

const removeFile = (store: MapStore, file: StoredFile): void => {
	detachPrecise(store, file.id);
	store.db.query("DELETE FROM files WHERE id = ?").run(file.id);
};

// Writes one prepared file: its row, symbols and edges, all or nothing (the caller's transaction).
const writeFile = (environment: Environment, worktree: WorktreeRef, now: number, index: FileIndex, prepared: Extract<Prepared, { action: "replace" }>): void => {
	const { store, parser } = environment;
	const { file, existing } = prepared;
	const db = store.db;
	let fileId: number;
	if (existing === undefined) {
		const result = db.query("INSERT INTO files (worktree_id, path, kind, language, size, mtime_ms, indexed_ms, hash, parsed_with, parse_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(worktree.id, file.path, prepared.kind, prepared.language, file.size, file.mtimeMs, now, prepared.hash, prepared.parsedWith, prepared.parseError);
		fileId = Number(result.lastInsertRowid);
	} else {
		fileId = existing.id;
		detachPrecise(store, fileId);
		db.query("DELETE FROM edges WHERE file_id = ?").run(fileId);
		db.query("DELETE FROM symbols WHERE file_id = ?").run(fileId);
		db.query("UPDATE files SET kind = ?, language = ?, size = ?, mtime_ms = ?, indexed_ms = ?, hash = ?, parsed_with = ?, parse_error = ? WHERE id = ?").run(prepared.kind, prepared.language, file.size, file.mtimeMs, now, prepared.hash, prepared.parsedWith, prepared.parseError, fileId);
	}
	const output = prepared.output;
	if (output === null) return;
	const symbolIds: number[] = [];
	const insertSymbol = db.query("INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, ?, ?, ?, ?)");
	for (const symbol of output.symbols) symbolIds.push(Number(insertSymbol.run(fileId, symbol.name, symbol.kind, symbol.startLine, symbol.endLine, symbol.exported ? 1 : 0).lastInsertRowid));
	// Parents are set after all symbols exist: the parser need not list a parent before its children.
	const setParent = db.query("UPDATE symbols SET parent_id = ? WHERE id = ?");
	output.symbols.forEach((symbol, position) => {
		if (symbol.parent !== null) setParent.run(symbolIds[symbol.parent] ?? null, symbolIds[position] ?? null);
	});
	const insertEdge = db.query("INSERT INTO edges (file_id, from_symbol_id, kind, target, line, to_file_id) VALUES (?, ?, ?, ?, ?, ?)");
	const fileIdOf = db.query("SELECT id FROM files WHERE worktree_id = ? AND path = ?");
	for (const edge of output.edges) {
		let target: number | null = null;
		if (edge.kind === "import" && prepared.language !== null && parser.resolveImport !== undefined) {
			const resolved = parser.resolveImport({ path: file.path, language: prepared.language }, edge.target, index);
			if (resolved !== null && index.has(resolved)) target = (fileIdOf.get(worktree.id, resolved) as { id: number } | null)?.id ?? null;
		}
		insertEdge.run(fileId, edge.from === null ? null : (symbolIds[edge.from] ?? null), edge.kind, edge.target, edge.line, target);
	}
};

// ---- import resolution -------------------------------------------------------------------------------------------------------------
//
// An import edge's target file (edges.to_file_id) is derived from what the resolver looked at: the set of files, and the few files whose
// text it reads (go.mod). The worktree row keeps a key of that (`resolutionKey`: parser version and the stored paths) and the hashes of
// the files that were read; when either differs from what the stored resolutions were computed from, every import edge of the
// worktree is resolved again, so a stored resolution is never older than its inputs. An edit that changes neither (the common case)
// resolves only the edges of the files it wrote.

type Resolution = { key: string | null; inputs: Record<string, string | null> };

const resolutionKey = (store: MapStore, worktreeId: number, parser: LanguageParser): string => {
	const paths = (store.db.query("SELECT path FROM files WHERE worktree_id = ? ORDER BY path").all(worktreeId) as { path: string }[]).map((row) => row.path);
	return createHash("sha256").update(`${parser.version}\0${paths.join("\0")}`).digest("hex");
};

const storedResolution = (store: MapStore, worktreeId: number): Resolution => {
	const row = store.db.query("SELECT resolution_key AS key, resolution_inputs AS inputs FROM worktrees WHERE id = ?").get(worktreeId) as { key: string | null; inputs: string | null } | null;
	return { key: row?.key ?? null, inputs: row?.inputs === null || row?.inputs === undefined ? {} : (JSON.parse(row.inputs) as Record<string, string | null>) };
};

// The hash of each file the resolvers read, as the map holds it now (null: no such file or no hash).
const inputHashes = (store: MapStore, worktreeId: number, paths: Iterable<string>): Record<string, string | null> => {
	const query = store.db.query("SELECT hash FROM files WHERE worktree_id = ? AND path = ?");
	return Object.fromEntries([...paths].sort().map((path) => [path, (query.get(worktreeId, path) as { hash: string | null } | null)?.hash ?? null]));
};

// Every import edge of the worktree is resolved against the whole tree: a target that appeared, went, or moved is followed.
const resolveAllImports = async (environment: Environment, worktree: WorktreeRef, index: FileIndex): Promise<void> => {
	const { store, parser } = environment;
	if (parser.resolveImport === undefined) return;
	const ids = new Map((store.db.query("SELECT id, path FROM files WHERE worktree_id = ?").all(worktree.id) as { id: number; path: string }[]).map((row) => [row.path, row.id]));
	const edges = store.db.query("SELECT e.id AS id, e.target AS target, e.to_file_id AS current, f.path AS path, f.language AS language FROM edges e JOIN files f ON f.id = e.file_id WHERE f.worktree_id = ? AND e.kind = 'import'").all(worktree.id) as { id: number; target: string; current: number | null; path: string; language: LanguageId | null }[];
	for (let start = 0; start < edges.length; start += IMPORT_PASS_ROWS) {
		const chunk = edges.slice(start, start + IMPORT_PASS_ROWS);
		store.transaction(() => {
			const update = store.db.query("UPDATE edges SET to_file_id = ? WHERE id = ?");
			for (const edge of chunk) {
				if (edge.language === null) continue;
				const resolved = parser.resolveImport?.({ path: edge.path, language: edge.language }, edge.target, index) ?? null;
				const target = resolved === null || !index.has(resolved) ? null : (ids.get(resolved) ?? null);
				if (target !== edge.current) update.run(target, edge.id);
			}
		});
		await Promise.resolve();
	}
};

// After the files of an update are written: resolves every import edge again when the stored resolutions are older than their inputs
// (or the update before did not end), and records what the resolutions are now current for.
const settleImports = async (environment: Environment, worktree: WorktreeRef, index: FileIndex, reads: ReadonlySet<string>, unfinished: boolean): Promise<void> => {
	const { store, parser } = environment;
	if (parser.resolveImport === undefined) return;
	const stored = storedResolution(store, worktree.id);
	const key = resolutionKey(store, worktree.id, parser);
	const current = inputHashes(store, worktree.id, Object.keys(stored.inputs));
	const stale = unfinished || stored.key !== key || Object.entries(stored.inputs).some(([path, hash]) => current[path] !== hash);
	if (stale) await resolveAllImports(environment, worktree, index);
	// A full pass read everything its edges depend on; after a partial one the inputs of the earlier passes still count.
	const inputs = inputHashes(store, worktree.id, stale ? reads : [...Object.keys(stored.inputs), ...reads]);
	store.transaction(() => { store.db.query("UPDATE worktrees SET resolution_key = ?, resolution_inputs = ? WHERE id = ?").run(key, JSON.stringify(inputs), worktree.id); });
};

// Brings the stored rows of the worktree level with the tree, in batches of one transaction each.
const updateTree = async (environment: Environment, worktree: WorktreeRef, scan: Scan, unfinished: boolean): Promise<void> => {
	const { runtime, store, options } = environment;
	const batchFiles = options.batchFiles ?? BATCH_FILES;
	const paths = new Set(scan.scanned.map((file) => file.path));
	const texts = new Map<string, string>();
	for (const file of scan.scanned) {
		if (file.kind !== "file" || file.error !== undefined || file.size > READ_TEXT_MAX_BYTES || !RESOLUTION_TEXT_FILES.has(file.path.slice(file.path.lastIndexOf("/") + 1))) continue;
		try {
			const bytes = await runtime.fs.readRange(joinPath(store.repo.root, file.path), 0, file.size + 1);
			if (bytes.length === file.size) texts.set(file.path, new TextDecoder().decode(bytes));
		} catch { /* unreadable: resolves as if absent */ }
	}
	const base = fileIndexOf(paths, texts);
	// Which files the resolvers read while this update resolves imports: they are inputs of the stored resolutions (settleImports).
	const reads = new Set<string>();
	const index: FileIndex = { ...base, readText: (path) => { reads.add(path); return base.readText?.(path) ?? null; } };
	const work = [...scan.diff.added, ...scan.diff.maybeChanged];
	const total = work.length + scan.diff.deleted.length;
	let done = 0;
	let batch = 0;
	const finishBatch = async (count: number): Promise<void> => {
		done += count;
		batch += 1;
		options.progress?.({ phase: "files", done, total });
		await options.afterBatch?.(batch);
	};
	for (let start = 0; start < scan.diff.deleted.length; start += batchFiles) {
		const chunk = scan.diff.deleted.slice(start, start + batchFiles);
		store.transaction(() => {
			for (const file of chunk) removeFile(store, file);
			if (chunk.some((file) => isProgramInput(file.path, file.language))) invalidatePrecise(store, worktree.id);
		});
		await finishBatch(chunk.length);
	}
	for (let start = 0; start < work.length; start += batchFiles) {
		const chunk = work.slice(start, start + batchFiles);
		const prepared = await mapLimit(chunk, PREPARE_CONCURRENCY, (file) => prepareFile(environment, file, scan.stored.get(file.path)));
		const now = runtime.clock.now().getTime();
		store.transaction(() => {
			let touchesProgram = false;
			for (const item of prepared) {
				if (item.action === "replace") {
					writeFile(environment, worktree, now, index, item);
					touchesProgram ||= isProgramInput(item.file.path, item.language) || (item.existing !== undefined && isProgramInput(item.existing.path, item.existing.language));
				} else if (item.action === "touch") store.db.query("UPDATE files SET size = ?, mtime_ms = ?, indexed_ms = ? WHERE id = ?").run(item.file.size, item.file.mtimeMs, now, item.existing.id);
			}
			if (touchesProgram) invalidatePrecise(store, worktree.id);
		});
		await finishBatch(chunk.length);
	}
	await settleImports(environment, worktree, index, reads, unfinished);
};

// Worktrees whose folder is gone are removed with everything that belongs to them (rows, history membership, keyed state); the
// commits themselves stay while any worktree has them (they belong to the repository).
const pruneWorktrees = async (environment: Environment, own: WorktreeRef): Promise<void> => {
	const { runtime, store } = environment;
	const others = store.db.query("SELECT id, key, root FROM worktrees WHERE id != ?").all(own.id) as { id: number; key: string; root: string }[];
	for (const other of others) {
		if (await runtime.fs.modifiedAt(other.root) === null) store.deleteWorktree(other);
	}
};

// With the update lock held: re-checks what is due (another updater may just have done it) and does it.
const updateLocked = async (environment: Environment): Promise<ApiResult<null>> => {
	const { runtime, store, history } = environment;
	if (!store.schemaMatches()) store.rebuildSchema();
	const worktree = store.ensureWorktree();
	const scan = await scanTree(environment, worktree);
	if (!scan.ok) return scan;
	const tree = treeScope(worktree.key);
	const treeUnfinished = store.getBuildState(tree)?.unfinished === true;
	const needsTree = isStale(scan.value.diff) || treeUnfinished;
	const needsHistory = store.getBuildState(HISTORY_SCOPE)?.unfinished === true || await history.needsUpdate(historyContext(environment));
	if (!needsTree && !needsHistory) return apiOk(null);
	// Marked before the first write: a reader that sees no mark and no difference knows nobody is mid-update.
	store.transaction(() => {
		const now = runtime.clock.nowText();
		if (needsTree) store.beginBuild(tree, now);
		if (needsHistory) store.beginBuild(HISTORY_SCOPE, now);
	});
	if (needsTree) await updateTree(environment, worktree, scan.value, treeUnfinished);
	if (needsHistory) await history.update(historyContext(environment));
	await pruneWorktrees(environment, worktree);
	store.transaction(() => {
		const now = runtime.clock.nowText();
		if (needsTree) store.finishBuild(tree, now);
		if (needsHistory) store.finishBuild(HISTORY_SCOPE, now);
	});
	return apiOk(null);
};

// Opens the map of the repository of `cwd`, brings it up to date with the working tree and the history, and returns it open; the
// caller closes it. Fails with a code and a message in the user's language outside a git repository, when git or the database
// fails, or when another update does not end within the wait limit.
//
// A call whose quick check finds nothing to do never takes the lock. Otherwise it waits for any update in progress, then does
// what is still due, so a reader never answers from a half-updated map and two callers never update at once.
export const ensureFresh = async (runtime: MapRuntime, cwd: string, options: FreshOptions = {}): Promise<ApiResult<MapStore>> => {
	const repo = await discoverRepository(runtime, cwd);
	if (!repo.ok) return repo;
	const messages = messagesFor(runtime.language).map;
	let store: MapStore | undefined;
	try {
		store = await openStore(runtime, repo.value, options.schemaVersion);
		const environment: Environment = { runtime, store, parser: options.parser ?? createDefaultParser(), history: options.history ?? createDefaultHistory(), options };
		const fresh = await isFresh(environment);
		if (!fresh.ok) {
			store.close();
			return fresh;
		}
		if (!fresh.value) {
			const lock = await acquireUpdateLock(runtime, databasePaths(runtime, repo.value).lock, options.lockWaitLimitMs ?? LOCK_WAIT_LIMIT_MS);
			if (!lock.ok) {
				store.close();
				return lock;
			}
			try {
				const updated = await updateLocked(environment);
				if (!updated.ok) {
					store.close();
					return updated;
				}
			} finally {
				lock.value.release();
			}
		}
		return apiOk(store);
	} catch (error) {
		store?.close();
		return apiFail(MAP_STORE_FAILED, messages.storeFailed(errorText(error)));
	}
};
