import type { ApiResult } from "../output.js";
import type { FileKind } from "./files.js";
import type { LanguageParser } from "./parser.js";
import type { ByNameReason, PreciseResolver } from "./precise.js";
import type { MapRuntime } from "./runtime.js";
import type { MapStore } from "./store.js";

import { apiFail, apiOk } from "../output.js";
import { countPendingFiles } from "./fresh.js";
import { HISTORY_SCOPE } from "./history.js";
import { pathHistory, relatedFiles, searchCommits, symbolHistory } from "./history-query.js";
import { worktreeScope } from "./history-ingest.js";
import { treeScope } from "./store.js";

// The data every `raf map` command answers with. The text renderer (render.ts) and `--json` both read these values, so the two forms
// carry the same facts. Nothing here knows a language or a message text: codes only.

// ---- caps ------------------------------------------------------------------------------------------------------------------------
// Default length of each list. A line is 15 to 30 tokens, so a list of 20 is a few hundred tokens: enough to see the best answer and
// its neighbours without filling an agent's context. A list that is cut says how many it left out, and `--limit N` overrides every
// list of a command. Chosen by sight on this repository's own answers; no measurement behind them.
export const CAPS = {
	// Ranked hits of `find`.
	find: 20,
	// `file`: symbols (nested, so a class with its methods fits), imports (external packages are many), importing files, recent
	// commits and co-changed files (a short summary of each: the dedicated commands go deeper).
	fileSymbols: 60,
	fileImports: 25,
	fileImporters: 15,
	fileCommits: 5,
	fileRelated: 8,
	// `symbol`: the namesakes listed, the namesakes whose callers and calls are shown, and the length of each of those two lists.
	symbolDefinitions: 15,
	symbolDetails: 3,
	symbolCallers: 10,
	symbolCallees: 15,
	// `callers`: uses per group and groups (a group is one precise namesake or all by-name uses of one name).
	callers: 30,
	callerGroups: 5,
	// `callers`: the namesakes the compiler is asked about (each question can build a program), and the others listed by place. The
	// first number is twice the groups shown, so by-name namesakes that merge and precise ones that split both fill the groups.
	// Fixed: `--limit` shortens lists, it does not buy more questions.
	callerNamesakes: 10,
	callerUnresolved: 15,
	// `history`: commits of a file, and of a symbol.
	history: 15,
	// `related`: co-changed files.
	related: 20,
} as const;

// The callees of a TypeScript symbol are made precise by asking the compiler about their definitions: this many distinct names at
// most, and only names with at most this many definitions (a name defined in many places is not worth a compiler question each).
// A question is milliseconds once the program is built and 1 to 3 s for the first one (src/map/precise.ts).
const CALLEE_PRECISE_NAMES = 12;
const CALLEE_PRECISE_DEFINITIONS = 3;
// Definitions shown for a callee that is resolved by name only.
const CALLEE_DEFINITIONS_SHOWN = 3;

export type Page<T> = { items: T[]; total: number; more: number };

const pageOf = <T>(all: readonly T[], cap: number): Page<T> => ({ items: all.slice(0, cap), total: all.length, more: Math.max(0, all.length - cap) });
const pageWithTotal = <T>(items: T[], total: number): Page<T> => ({ items, total, more: Math.max(0, total - items.length) });

const wid = (store: MapStore): number => store.worktree?.id ?? -1;
const SOURCE_LANGUAGES = ["typescript", "tsx", "javascript"];
const dateOf = (seconds: number): string => new Date(seconds * 1000).toISOString().slice(0, 10);

// ---- symbols ---------------------------------------------------------------------------------------------------------------------

export type SymbolRef = { name: string; kind: string; path: string; line: number; endLine: number; exported: boolean; parent: string | null };
export type SymbolRow = SymbolRef & { id: number; language: string | null };

const SYMBOL_SELECT = "SELECT s.id AS id, s.name AS name, s.kind AS kind, f.path AS path, s.start_line AS line, s.end_line AS endLine, s.exported AS exported, p.name AS parent, f.language AS language FROM symbols s JOIN files f ON f.id = s.file_id LEFT JOIN symbols p ON p.id = s.parent_id";
type RawSymbol = Omit<SymbolRow, "exported"> & { exported: number };
const toSymbol = (row: RawSymbol): SymbolRow => ({ ...row, exported: row.exported === 1 });
const publicSymbol = (row: SymbolRow): SymbolRef => ({ name: row.name, kind: row.kind, path: row.path, line: row.line, endLine: row.endLine, exported: row.exported, parent: row.parent });

// The symbols of this worktree with this exact name (a name that matches only apart from case is taken when nothing matches exactly),
// optionally in one file. In file order.
const symbolsNamed = (store: MapStore, name: string, path: string | null): SymbolRow[] => {
	const query = (collate: string): SymbolRow[] =>
		(store.db.query(`${SYMBOL_SELECT} WHERE f.worktree_id = ? AND s.name = ?${collate} ${path === null ? "" : "AND f.path = ?"} ORDER BY f.path, s.start_line`).all(...(path === null ? [wid(store), name] : [wid(store), name, path])) as RawSymbol[]).map(toSymbol);
	const exact = query("");
	return exact.length > 0 ? exact : query(" COLLATE NOCASE");
};

const symbolById = (store: MapStore, id: number): SymbolRow | null => {
	const row = store.db.query(`${SYMBOL_SELECT} WHERE s.id = ?`).get(id) as RawSymbol | null;
	return row === null ? null : toSymbol(row);
};

// ---- find ------------------------------------------------------------------------------------------------------------------------

export type FindHit =
	| { kind: "symbol"; name: string; symbolKind: string; path: string; line: number; endLine: number; exported: boolean }
	| { kind: "file"; path: string }
	| { kind: "commit"; hash: string; date: string; author: string; subject: string };
export type FindAnswer = { query: string; hits: FindHit[]; total: number; more: number };

const WORD = /[\p{L}\p{N}_]+/gu;
const escapeLike = (word: string): string => word.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
// Ranking weights of `find`. A word that matches is worth 100, so a hit that matches more of the words always outranks one that
// matches fewer; the rest only orders hits that match the same words. Chosen by sight.
const WORD_SCORE = 100;
// The name is exactly the words run together, or exactly one word (`sessionRestore`, `restore`).
const EXACT_NAME_BONUS = 60;
const PREFIX_NAME_BONUS = 20;
const EXPORTED_BONUS = 5;
// Definitions that name a thing (a class, a function) are what a question usually looks for; constants and variables with a common
// word for a name (`session`) are everywhere and rank last among symbols that match alike.
const KIND_BONUS: Record<string, number> = { class: 12, interface: 12, type: 12, enum: 12, function: 10, method: 8, constant: 3 };
// Code under a test folder or in a test file answers a question about the code less often than the code itself does.
const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.|(^|\/)test_/u;
const TEST_PATH_PENALTY = 25;
// A word found in the file's own name (not its folders) is a better sign than one found in a folder.
const BASENAME_BONUS = 15;
// A commit that matches all the words ranks below a symbol or file that does: the code is the answer, the commit the explanation.
const COMMIT_PENALTY = 30;
const KIND_ORDER: Record<FindHit["kind"], number> = { symbol: 0, file: 1, commit: 2 };

export const findAnswer = (store: MapStore, text: string, limit: number | null): FindAnswer => store.snapshot(() => {
	const cap = limit ?? CAPS.find;
	const words = [...new Set((text.match(WORD) ?? []).map((word) => word.toLowerCase()))];
	if (words.length === 0) return { query: text, hits: [], total: 0, more: 0 };
	const joined = words.join("");
	const scored: { hit: FindHit; score: number; order: string }[] = [];
	const likeAny = (column: string): { clause: string; values: string[] } => ({ clause: words.map(() => `${column} LIKE ? ESCAPE '\\'`).join(" OR "), values: words.map((word) => `%${escapeLike(word)}%`) });
	const symbolMatch = likeAny("s.name");
	const symbolRows = (store.db.query(`${SYMBOL_SELECT} WHERE f.worktree_id = ? AND (${symbolMatch.clause})`).all(wid(store), ...symbolMatch.values) as RawSymbol[]).map(toSymbol);
	for (const row of symbolRows) {
		const name = row.name.toLowerCase();
		const matched = words.filter((word) => name.includes(word)).length;
		const exact = name === joined || words.includes(name) ? EXACT_NAME_BONUS : words.some((word) => name.startsWith(word)) ? PREFIX_NAME_BONUS : 0;
		const score = matched * WORD_SCORE + exact + (row.exported ? EXPORTED_BONUS : 0) + (KIND_BONUS[row.kind] ?? 0) - (TEST_PATH.test(row.path) ? TEST_PATH_PENALTY : 0) - Math.min(row.name.length, 40) / 10;
		scored.push({ hit: { kind: "symbol", name: row.name, symbolKind: row.kind, path: row.path, line: row.line, endLine: row.endLine, exported: row.exported }, score, order: `${row.path}\0${String(row.line).padStart(8, "0")}` });
	}
	const fileMatch = likeAny("path");
	const fileRows = store.db.query(`SELECT path FROM files WHERE worktree_id = ? AND (${fileMatch.clause})`).all(wid(store), ...fileMatch.values) as { path: string }[];
	for (const { path } of fileRows) {
		const lower = path.toLowerCase();
		const base = lower.slice(lower.lastIndexOf("/") + 1);
		const matched = words.filter((word) => lower.includes(word)).length;
		const inBase = words.filter((word) => base.includes(word)).length;
		scored.push({ hit: { kind: "file", path }, score: matched * WORD_SCORE + inBase * BASENAME_BONUS - (TEST_PATH.test(path) ? TEST_PATH_PENALTY : 0) - Math.min(path.length, 120) / 20, order: path });
	}
	const commits = searchCommits(store, text, cap);
	commits.commits.forEach((commit, position) => {
		scored.push({ hit: { kind: "commit", hash: commit.hash, date: dateOf(commit.time), author: commit.author, subject: commit.subject }, score: words.length * WORD_SCORE - COMMIT_PENALTY - position / 100, order: String(position).padStart(8, "0") });
	});
	scored.sort((a, b) => b.score - a.score || KIND_ORDER[a.hit.kind] - KIND_ORDER[b.hit.kind] || (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
	const total = symbolRows.length + fileRows.length + commits.total;
	const hits = scored.slice(0, cap).map((entry) => entry.hit);
	return { query: text, hits, total, more: Math.max(0, total - hits.length) };
});

// ---- file ------------------------------------------------------------------------------------------------------------------------

export type FileSymbol = { name: string; kind: string; line: number; endLine: number; exported: boolean; depth: number };
export type ImportRef = { target: string; line: number; path: string | null };
export type ImporterRef = { path: string; line: number };
export type CommitRef = { hash: string; date: string; author: string; subject: string; added: number | null; removed: number | null; renamedFrom: string | null };
export type RelatedRef = { path: string; commits: number; fileCommits: number; lastDate: string };

export type FileAnswer = {
	path: string;
	kind: FileKind;
	language: string | null;
	// True when the language is known but the parser has no grammar for it: the file has no symbols for that reason.
	noGrammar: boolean;
	parseError: string | null;
	symbols: Page<FileSymbol>;
	imports: Page<ImportRef>;
	importers: Page<ImporterRef>;
	commits: Page<CommitRef>;
	related: Page<RelatedRef> & { pathCommits: number };
};

const commitRefOf = (commit: { hash: string; time: number; author: string; subject: string }, extra: { added: number | null; removed: number | null; oldPath: string | null }): CommitRef =>
	({ hash: commit.hash, date: dateOf(commit.time), author: commit.author, subject: commit.subject, added: extra.added, removed: extra.removed, renamedFrom: extra.oldPath });

const relatedPage = (store: MapStore, path: string, cap: number): FileAnswer["related"] => {
	const related = relatedFiles(store, path, { limit: cap });
	return { ...pageWithTotal(related.files.map((file) => ({ path: file.path, commits: file.commits, fileCommits: file.fileCommits, lastDate: dateOf(file.lastTime) })), related.total), pathCommits: related.pathCommits };
};

export const fileAnswer = (store: MapStore, parser: LanguageParser, path: string, limit: number | null): FileAnswer => store.snapshot(() => {
	const file = store.db.query("SELECT id, kind, language, parse_error AS parseError FROM files WHERE worktree_id = ? AND path = ?").get(wid(store), path) as { id: number; kind: FileKind; language: string | null; parseError: string | null };
	const cap = (fallback: number): number => limit ?? fallback;
	// Symbols nested under their parents, in file order: the rows come sorted by line, so a parent precedes its children.
	const rows = store.db.query("SELECT id, name, kind, start_line AS line, end_line AS endLine, exported, parent_id AS parentId FROM symbols WHERE file_id = ? ORDER BY start_line, end_line DESC, id").all(file.id) as { id: number; name: string; kind: string; line: number; endLine: number; exported: number; parentId: number | null }[];
	const depthOf = new Map<number, number>();
	const symbols: FileSymbol[] = rows.map((row) => {
		const depth = row.parentId === null ? 0 : (depthOf.get(row.parentId) ?? 0) + 1;
		depthOf.set(row.id, depth);
		return { name: row.name, kind: row.kind, line: row.line, endLine: row.endLine, exported: row.exported === 1, depth };
	});
	const importRows = store.db.query("SELECT e.target AS target, MIN(e.line) AS line, t.path AS path FROM edges e LEFT JOIN files t ON t.id = e.to_file_id WHERE e.file_id = ? AND e.kind = 'import' GROUP BY e.target, t.path ORDER BY (t.path IS NULL), MIN(e.line)").all(file.id) as ImportRef[];
	const importerRows = store.db.query("SELECT f.path AS path, MIN(e.line) AS line FROM edges e JOIN files f ON f.id = e.file_id WHERE e.to_file_id = ? AND e.kind = 'import' AND f.id != ? GROUP BY f.path ORDER BY f.path").all(file.id, file.id) as ImporterRef[];
	const history = pathHistory(store, path, cap(CAPS.fileCommits));
	return {
		path,
		kind: file.kind,
		language: file.language,
		noGrammar: file.kind === "text" && file.language !== null && !parser.supports(file.language as Parameters<LanguageParser["supports"]>[0]),
		parseError: file.parseError,
		symbols: pageOf(symbols, cap(CAPS.fileSymbols)),
		imports: pageOf(importRows, cap(CAPS.fileImports)),
		importers: pageOf(importerRows, cap(CAPS.fileImporters)),
		commits: pageWithTotal(history.commits.map((commit) => commitRefOf(commit, commit)), history.total),
		related: relatedPage(store, path, cap(CAPS.fileRelated)),
	};
});

// ---- callers and calls -----------------------------------------------------------------------------------------------------------

export type Use = { path: string; line: number; kind: "call" | "reference"; in: { name: string; kind: string } | null };
// One answer to "who uses it": precise for one definition, or by name for every definition of one name (the uses are the same).
// `targets` are the definitions the group answers for (at most CAPS.callerNamesakes: only those were asked about).
export type CallersGroup = { precision: "precise" | "by-name"; reason: ByNameReason | null; targets: SymbolRef[]; uses: Page<Use>; imports: number };
export type Callee = { name: string; kind: "call" | "reference"; line: number; precision: "precise" | "by-name"; definitions: SymbolRef[]; definitionsTotal: number };

const callersGroups = async (store: MapStore, runtime: MapRuntime, resolver: PreciseResolver, rows: readonly SymbolRow[], cap: number): Promise<CallersGroup[]> => {
	const groups: CallersGroup[] = [];
	const byName = new Map<string, CallersGroup>();
	for (const row of rows) {
		const result = await resolver.references(store, runtime, row.id);
		if (result === null) continue;
		const all: Use[] = result.references.filter((reference) => reference.kind !== "import").map((reference) => ({ path: reference.path, line: reference.line, kind: reference.kind as "call" | "reference", in: reference.enclosing === null ? null : { name: reference.enclosing.name, kind: reference.enclosing.kind } }));
		// The uses in the code come before the uses in tests (the list is cut at its cap; the stable sort keeps file and line order).
		all.sort((a, b) => Number(TEST_PATH.test(a.path)) - Number(TEST_PATH.test(b.path)));
		const imports = result.references.length - all.length;
		if (result.precision === "precise") {
			groups.push({ precision: "precise", reason: null, targets: [publicSymbol(row)], uses: pageOf(all, cap), imports });
			continue;
		}
		// By name the uses depend on the name alone, so the namesakes share one answer.
		const key = `${row.name}\0${String(result.reason)}`;
		const known = byName.get(key);
		if (known !== undefined) known.targets.push(publicSymbol(row));
		else {
			const group: CallersGroup = { precision: "by-name", reason: result.reason, targets: [publicSymbol(row)], uses: pageOf(all, cap), imports };
			byName.set(key, group);
			groups.push(group);
		}
	}
	return groups;
};

// Asks the compiler about the definitions of the names a TypeScript symbol uses, so the edges it reads next are precise where the
// compiler knows them. Bounded by CALLEE_PRECISE_NAMES and CALLEE_PRECISE_DEFINITIONS.
const upgradeCallees = async (store: MapStore, runtime: MapRuntime, resolver: PreciseResolver, row: SymbolRow, fileId: number): Promise<void> => {
	const names = store.db.query("SELECT target FROM edges WHERE file_id = ? AND line BETWEEN ? AND ? AND kind IN ('call', 'reference') AND precise = 0 GROUP BY target ORDER BY MIN(line)").all(fileId, row.line, row.endLine) as { target: string }[];
	const languages = SOURCE_LANGUAGES.map(() => "?").join(", ");
	let asked = 0;
	for (const { target } of names) {
		if (asked >= CALLEE_PRECISE_NAMES) break;
		const definitions = store.db.query(`SELECT s.id AS id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.worktree_id = ? AND s.name = ? AND f.language IN (${languages}) LIMIT ?`).all(wid(store), target, ...SOURCE_LANGUAGES, CALLEE_PRECISE_DEFINITIONS + 1) as { id: number }[];
		if (definitions.length === 0 || definitions.length > CALLEE_PRECISE_DEFINITIONS) continue;
		asked += 1;
		for (const definition of definitions) await resolver.references(store, runtime, definition.id);
	}
};

const calleesOf = async (store: MapStore, runtime: MapRuntime, resolver: PreciseResolver, row: SymbolRow, cap: number): Promise<Page<Callee>> => {
	const file = store.db.query("SELECT id FROM files WHERE worktree_id = ? AND path = ?").get(wid(store), row.path) as { id: number } | null;
	if (file === null) return pageOf([], cap);
	if (row.language !== null && SOURCE_LANGUAGES.includes(row.language)) await upgradeCallees(store, runtime, resolver, row, file.id);
	const edges = store.db.query("SELECT kind, target, line, precise, to_symbol_id AS toSymbol FROM edges WHERE file_id = ? AND line BETWEEN ? AND ? AND kind IN ('call', 'reference') ORDER BY line, id").all(file.id, row.line, row.endLine) as { kind: "call" | "reference"; target: string; line: number; precise: number; toSymbol: number | null }[];
	const callees = new Map<string, Callee>();
	const namesakes = new Map<string, SymbolRow[]>();
	for (const edge of edges) {
		const exact = edge.precise === 1 && edge.toSymbol !== null ? symbolById(store, edge.toSymbol) : null;
		const key = exact === null ? `name:${edge.target}` : `id:${exact.id}`;
		if (callees.has(key)) continue;
		if (exact !== null) {
			callees.set(key, { name: edge.target, kind: edge.kind, line: edge.line, precision: "precise", definitions: [publicSymbol(exact)], definitionsTotal: 1 });
			continue;
		}
		if (!namesakes.has(edge.target)) namesakes.set(edge.target, symbolsNamed(store, edge.target, null));
		const found = namesakes.get(edge.target) ?? [];
		callees.set(key, { name: edge.target, kind: edge.kind, line: edge.line, precision: "by-name", definitions: found.slice(0, CALLEE_DEFINITIONS_SHOWN).map(publicSymbol), definitionsTotal: found.length });
	}
	// Precise first, then names with a definition in the repository, then the rest (library and built-in names come last).
	const rank = (callee: Callee): number => (callee.precision === "precise" ? 0 : callee.definitionsTotal > 0 ? 1 : 2);
	const ordered = [...callees.values()].sort((a, b) => rank(a) - rank(b) || a.line - b.line);
	return pageOf(ordered, cap);
};

// ---- symbol and callers ----------------------------------------------------------------------------------------------------------

export type SymbolDetail = { symbol: SymbolRef; precision: "precise" | "by-name"; reason: ByNameReason | null; callers: Page<Use>; imports: number; callees: Page<Callee> };
export type SymbolAnswer = { name: string; definitions: Page<SymbolRef>; details: SymbolDetail[] };
// `unresolved`: the definitions of the name beyond the namesakes asked about, by place.
export type CallersAnswer = { name: string; groups: CallersGroup[]; groupsMore: number; unresolved: Page<SymbolRef> };

// The definitions a name or `path:name` argument stands for: null when the map has none.
export const definitionsOf = (store: MapStore, name: string, path: string | null): SymbolRow[] => symbolsNamed(store, name, path);

export const symbolAnswer = async (store: MapStore, runtime: MapRuntime, resolver: PreciseResolver, rows: readonly SymbolRow[], limit: number | null): Promise<SymbolAnswer> => {
	const details: SymbolDetail[] = [];
	for (const row of rows.slice(0, CAPS.symbolDetails)) {
		const [group] = await callersGroups(store, runtime, resolver, [row], limit ?? CAPS.symbolCallers);
		if (group === undefined) continue;
		details.push({ symbol: publicSymbol(row), precision: group.precision, reason: group.reason, callers: group.uses, imports: group.imports, callees: await calleesOf(store, runtime, resolver, row, limit ?? CAPS.symbolCallees) });
	}
	const first = rows[0];
	return { name: first?.name ?? "", definitions: pageOf(rows.map(publicSymbol), limit ?? CAPS.symbolDefinitions), details };
};

// The namesakes worth a question first: exported ones (what other files can call), code before tests, then file order.
const rankNamesakes = (rows: readonly SymbolRow[]): SymbolRow[] =>
	rows.map((row, position) => ({ row, position })).sort((a, b) => Number(b.row.exported) - Number(a.row.exported) || Number(TEST_PATH.test(a.row.path)) - Number(TEST_PATH.test(b.row.path)) || a.position - b.position).map((entry) => entry.row);

export const callersAnswer = async (store: MapStore, runtime: MapRuntime, resolver: PreciseResolver, rows: readonly SymbolRow[], limit: number | null): Promise<CallersAnswer> => {
	const ranked = rankNamesakes(rows);
	const asked = new Set(ranked.slice(0, CAPS.callerNamesakes));
	// The namesakes asked about keep file order; the others are listed in rank order, best first.
	const groups = await callersGroups(store, runtime, resolver, rows.filter((row) => asked.has(row)), limit ?? CAPS.callers);
	const unresolved = ranked.slice(CAPS.callerNamesakes).map(publicSymbol);
	return { name: rows[0]?.name ?? "", groups: groups.slice(0, CAPS.callerGroups), groupsMore: Math.max(0, groups.length - CAPS.callerGroups), unresolved: pageOf(unresolved, limit ?? CAPS.callerUnresolved) };
};

// ---- history and related ---------------------------------------------------------------------------------------------------------

export type SymbolHistoryEntry = { symbol: SymbolRef; commits: Page<CommitRef>; capped: boolean; inHead: boolean; uncommittedInRange: boolean };
export type HistoryAnswer =
	| { target: "file"; path: string; commits: Page<CommitRef> }
	| { target: "symbol"; name: string; entries: SymbolHistoryEntry[] };

export const fileHistoryAnswer = (store: MapStore, path: string, limit: number | null): HistoryAnswer => {
	const history = pathHistory(store, path, limit ?? CAPS.history);
	return { target: "file", path, commits: pageWithTotal(history.commits.map((commit) => commitRefOf(commit, commit)), history.total) };
};

export const symbolHistoryAnswer = async (store: MapStore, runtime: MapRuntime, rows: readonly SymbolRow[], limit: number | null): Promise<ApiResult<HistoryAnswer>> => {
	const entries: SymbolHistoryEntry[] = [];
	for (const row of rows.slice(0, CAPS.symbolDetails)) {
		const history = await symbolHistory(runtime, store, { path: row.path, startLine: row.line, endLine: row.endLine, name: row.name, limit: limit ?? CAPS.history });
		if (!history.ok) return history;
		const value = history.value;
		entries.push({ symbol: publicSymbol(row), commits: pageWithTotal(value.commits.map((commit) => commitRefOf(commit, { added: null, removed: null, oldPath: null })), value.total), capped: value.capped, inHead: value.inHead, uncommittedInRange: value.uncommittedInRange });
	}
	return apiOk({ target: "symbol", name: rows[0]?.name ?? "", entries });
};

export type RelatedAnswer = { path: string; commits: number; files: Page<RelatedRef> };

export const relatedAnswer = (store: MapStore, path: string, limit: number | null): RelatedAnswer => {
	const related = relatedPage(store, path, limit ?? CAPS.related);
	return { path, commits: related.pathCommits, files: { items: related.items, total: related.total, more: related.more } };
};

// ---- status ----------------------------------------------------------------------------------------------------------------------

export type StatusAnswer = {
	database: string;
	worktree: string;
	// False while nothing was built for this worktree (or the stored schema is older than this code's).
	built: boolean;
	needsRebuild: boolean;
	files: { total: number; indexed: number; parseErrors: number; binary: number; large: number; other: number; pending: number };
	languages: { language: string; files: number; grammar: boolean }[];
	withoutGrammar: string[];
	commits: number;
	lastCommit: string | null;
	// An update that did not end (its writer died or is still running); the next query continues it.
	unfinished: boolean;
};

// What `status` answers while no map exists yet for this worktree.
export const notBuiltStatus = (database: string, worktree: string): StatusAnswer =>
	({ database, worktree, built: false, needsRebuild: false, files: { total: 0, indexed: 0, parseErrors: 0, binary: 0, large: 0, other: 0, pending: 0 }, languages: [], withoutGrammar: [], commits: 0, lastCommit: null, unfinished: false });

// Reads the map without bringing it up to date: `status` must show a build that has not finished, and an update would finish it.
export const statusAnswer = async (runtime: MapRuntime, store: MapStore, parser: LanguageParser): Promise<ApiResult<StatusAnswer>> => {
	const empty = notBuiltStatus(store.path, store.repo.root);
	if (!store.schemaMatches()) return apiOk({ ...empty, needsRebuild: store.getMeta("schema") !== null });
	const worktree = store.findWorktree();
	if (worktree === null) return apiOk(empty);
	const pending = await countPendingFiles(runtime, store, parser);
	if (!pending.ok) return apiFail(pending.error.code, pending.error.message);
	return apiOk(store.snapshot((): StatusAnswer => {
		const count = (where: string): number => (store.db.query(`SELECT COUNT(*) AS n FROM files WHERE worktree_id = ? AND ${where}`).get(worktree.id) as { n: number }).n;
		const languages = (store.db.query("SELECT language, COUNT(*) AS files FROM files WHERE worktree_id = ? AND kind = 'text' AND language IS NOT NULL GROUP BY language ORDER BY files DESC, language").all(worktree.id) as { language: string; files: number }[])
			.map((row) => ({ language: row.language, files: row.files, grammar: parser.supports(row.language as Parameters<LanguageParser["supports"]>[0]) }));
		const own = pending.value;
		return {
			database: store.path,
			worktree: worktree.root,
			built: true,
			needsRebuild: false,
			files: {
				total: count("1 = 1"),
				indexed: count("kind = 'text' AND parsed_with IS NOT NULL AND parse_error IS NULL"),
				parseErrors: count("parse_error IS NOT NULL"),
				binary: count("kind = 'binary'"),
				large: count("kind = 'large'"),
				other: count("kind IN ('submodule', 'link')"),
				pending: own === null ? 0 : own.added + own.maybeChanged + own.deleted,
			},
			languages,
			withoutGrammar: languages.filter((row) => !row.grammar).map((row) => row.language),
			commits: (store.db.query("SELECT COUNT(*) AS n FROM commit_members WHERE worktree_id = ?").get(worktree.id) as { n: number }).n,
			lastCommit: store.getBuildState(worktreeScope(HISTORY_SCOPE, worktree.key))?.lastCommit ?? null,
			unfinished: store.anyUnfinished([HISTORY_SCOPE, treeScope(worktree.key)]),
		};
	}));
};
