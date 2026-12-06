import type { ApiResult } from "../output.js";
import type { MapRuntime } from "./runtime.js";
import type { MapStore } from "./store.js";

import { apiOk } from "../output.js";
import { runGit } from "./git.js";

// What the history tables answer (the commands of Task 5 call these) and the history of one symbol read from git on demand.
// All of them see only the commits of this store's worktree: those reachable from the HEAD its history was last brought up to date
// with (see history-ingest.ts), whatever other worktrees of the repository do; call them on a store returned by ensureFresh.

// Worktree ids start at 1: a store that has no worktree row yet matches nothing.
const NO_WORKTREE = -1;
const worktreeIdOf = (store: MapStore): number => store.worktree?.id ?? NO_WORKTREE;

// Default caps of the lists; a command passes its own. The command layer owns the output caps of the spec, these only keep a
// careless caller from reading a whole history.
export const PATH_HISTORY_DEFAULT_LIMIT = 20;
export const RELATED_DEFAULT_LIMIT = 10;
export const COMMIT_SEARCH_DEFAULT_LIMIT = 10;
// Renames followed by a path's history: a file renamed more often than this is cut at the oldest name reached. Chosen by sight:
// real files are renamed a few times in their life.
const MAX_RENAME_HOPS = 20;
// Commits kept by the cache of one symbol's history (and returned at most): `git log -L` is the slowest query of the map and the
// cache row holds hashes only; a symbol with more commits than this is reported as capped.
export const SYMBOL_HISTORY_MAX_COMMITS = 100;

export type CommitInfo = { hash: string; time: number; author: string; subject: string };

// A commit that changed a path. `path` is the name the file had in this commit; `oldPath` is set when the commit renamed it.
export type PathCommit = CommitInfo & { path: string; added: number | null; removed: number | null; oldPath: string | null };
// total: how many commits changed the path (renames followed) before the cap.
export type PathHistory = { commits: PathCommit[]; total: number };

export type RelatedFile = {
	path: string;
	// Commits that changed both files.
	commits: number;
	// Commits that changed this other file (counting commits only: no merges, no mass commits), to read "commits of commits".
	fileCommits: number;
	lastTime: number;
};
export type RelatedFiles = {
	files: RelatedFile[];
	// Pairs of the path with another file before the cap.
	total: number;
	// Commits that changed the path itself (counting commits only).
	pathCommits: number;
};
export type RelatedOptions = {
	limit?: number;
	// Pairs seen in fewer commits are left out (default 1: all).
	minCommits?: number;
	// Only files that exist in this worktree now (default true): a deleted or renamed file is not a useful neighbour. Ignored while
	// the store has no worktree.
	existingOnly?: boolean;
};

export type CommitMatches = { commits: CommitInfo[]; total: number };

export type SymbolHistoryRequest = {
	// Repository-relative path, slash form, as in the files table.
	path: string;
	// The symbol's current line range in the worktree file (1-based, inclusive).
	startLine: number;
	endLine: number;
	// Only part of the cache key (the answer does not depend on it); the symbol's name when known.
	name?: string;
	limit?: number;
};
export type SymbolHistory = {
	// Commits that changed the range, newest first, at most `limit`.
	commits: CommitInfo[];
	// Commits found (at most SYMBOL_HISTORY_MAX_COMMITS).
	total: number;
	// More commits exist than SYMBOL_HISTORY_MAX_COMMITS.
	capped: boolean;
	// The file is in HEAD. False for a new file: no history.
	inHead: boolean;
	// The range overlaps uncommitted changes of the worktree file; commits are those of the committed text it came from.
	uncommittedInRange: boolean;
	// Served from the cache (no git call).
	cached: boolean;
};

type CommitRow = { hash: string; time: number; author: string; subject: string };

// ---- path history, related files, commit search ----------------------------------------------------------------------------------

type PathRow = CommitRow & { path: string; added: number | null; removed: number | null; old_path: string | null };

export const pathHistory = (store: MapStore, path: string, limit: number = PATH_HISTORY_DEFAULT_LIMIT): PathHistory => store.snapshot(() => {
	const found: PathCommit[] = [];
	const seen = new Set<string>();
	let current = path;
	let until: number | null = null;
	for (let hop = 0; hop <= MAX_RENAME_HOPS; hop += 1) {
		const rows = store.db.query("SELECT c.hash AS hash, c.time AS time, c.author AS author, c.subject AS subject, cf.path AS path, cf.added AS added, cf.removed AS removed, cf.old_path AS old_path FROM commit_files cf JOIN commits c ON c.id = cf.commit_id JOIN commit_members m ON m.commit_id = c.id AND m.worktree_id = ? WHERE cf.path = ? AND (? IS NULL OR c.time <= ?) ORDER BY c.time DESC, c.id DESC").all(worktreeIdOf(store), current, until, until) as PathRow[];
		let next: { path: string; time: number } | null = null;
		for (const row of rows) {
			if (seen.has(row.hash)) continue;
			seen.add(row.hash);
			found.push({ hash: row.hash, time: row.time, author: row.author, subject: row.subject, path: row.path, added: row.added, removed: row.removed, oldPath: row.old_path });
			// The file came into this name here: what is older is the history of the old name.
			if (row.old_path !== null) {
				next = { path: row.old_path, time: row.time };
				break;
			}
		}
		if (next === null) break;
		current = next.path;
		until = next.time;
	}
	return { commits: found.slice(0, limit), total: found.length };
});

export const relatedFiles = (store: MapStore, path: string, options: RelatedOptions = {}): RelatedFiles => store.snapshot(() => {
	const limit = options.limit ?? RELATED_DEFAULT_LIMIT;
	const minCommits = options.minCommits ?? 1;
	const worktreeId = worktreeIdOf(store);
	const existing = options.existingOnly === false ? "" : "AND EXISTS (SELECT 1 FROM files f WHERE f.worktree_id = ? AND f.path = pair.other)";
	const from = `FROM (SELECT path_b AS other, commits, last_time FROM cochange WHERE worktree_id = ? AND path_a = ? UNION ALL SELECT path_a AS other, commits, last_time FROM cochange WHERE worktree_id = ? AND path_b = ?) AS pair WHERE pair.commits >= ? ${existing}`;
	const parameters: (string | number)[] = [worktreeId, path, worktreeId, path, minCommits];
	if (options.existingOnly !== false) parameters.push(worktreeId);
	const rows = store.db.query(`SELECT pair.other AS path, pair.commits AS commits, COALESCE((SELECT h.commits FROM file_history h WHERE h.worktree_id = ? AND h.path = pair.other), pair.commits) AS fileCommits, pair.last_time AS lastTime ${from} ORDER BY pair.commits DESC, pair.last_time DESC, pair.other ASC LIMIT ?`).all(worktreeId, ...parameters, limit) as RelatedFile[];
	const total = (store.db.query(`SELECT COUNT(*) AS n ${from}`).get(...parameters) as { n: number }).n;
	const own = store.db.query("SELECT commits FROM file_history WHERE worktree_id = ? AND path = ?").get(worktreeId, path) as { commits: number } | null;
	return { files: rows, total, pathCommits: own?.commits ?? 0 };
});

// Words of the text matched against commit subjects, all of them required (a word is matched whole, case-insensitively).
export const searchCommits = (store: MapStore, text: string, limit: number = COMMIT_SEARCH_DEFAULT_LIMIT): CommitMatches => store.snapshot(() => {
	const words = text.match(/[\p{L}\p{N}_]+/gu) ?? [];
	if (words.length === 0) return { commits: [], total: 0 };
	const query = words.map((word) => `"${word}"`).join(" AND ");
	const worktreeId = worktreeIdOf(store);
	const rows = store.db.query("SELECT c.hash AS hash, c.time AS time, c.author AS author, c.subject AS subject FROM commits_fts JOIN commits c ON c.id = commits_fts.rowid JOIN commit_members m ON m.commit_id = c.id AND m.worktree_id = ? WHERE commits_fts MATCH ? ORDER BY rank, c.time DESC LIMIT ?").all(worktreeId, query, limit) as CommitRow[];
	const total = (store.db.query("SELECT COUNT(*) AS n FROM commits_fts JOIN commit_members m ON m.commit_id = commits_fts.rowid AND m.worktree_id = ? WHERE commits_fts MATCH ?").get(worktreeId, query) as { n: number }).n;
	return { commits: rows, total };
});

// ---- symbol history ---------------------------------------------------------------------------------------------------------------

export type Hunk = { oldStart: number; oldCount: number; newStart: number; newCount: number };

// The hunks of `git diff -U0`: `@@ -a[,b] +c[,d] @@`; an omitted count is 1. For a pure deletion (d = 0) c is the line before it.
export const parseHunks = (diff: string): Hunk[] => {
	const hunks: Hunk[] = [];
	for (const line of diff.split(/\r?\n/u)) {
		const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
		if (match === null) continue;
		hunks.push({ oldStart: Number(match[1]), oldCount: match[2] === undefined ? 1 : Number(match[2]), newStart: Number(match[3]), newCount: match[4] === undefined ? 1 : Number(match[4]) });
	}
	return hunks;
};

const mapPoint = (hunks: readonly Hunk[], line: number, side: "start" | "end"): number => {
	let delta = 0;
	for (const hunk of hunks) {
		if (hunk.newCount > 0 && line >= hunk.newStart && line < hunk.newStart + hunk.newCount) {
			// Inside changed or added lines: the old lines they replace (the next old line for a pure insertion).
			if (side === "start") return hunk.oldCount > 0 ? hunk.oldStart : hunk.oldStart + 1;
			return hunk.oldCount > 0 ? hunk.oldStart + hunk.oldCount - 1 : hunk.oldStart;
		}
		const after = hunk.newCount > 0 ? line >= hunk.newStart + hunk.newCount : line > hunk.newStart;
		if (!after) break;
		delta += hunk.oldCount - hunk.newCount;
	}
	return line + delta;
};

// A line range of the worktree file as a line range of the file in HEAD, and whether it overlaps an uncommitted change. An empty
// range (start > end) means the lines exist only in the uncommitted text.
export const mapRangeToHead = (hunks: readonly Hunk[], start: number, end: number): { start: number; end: number; changed: boolean } => {
	const changed = hunks.some((hunk) => (hunk.newCount > 0 ? hunk.newStart <= end && hunk.newStart + hunk.newCount - 1 >= start : hunk.newStart >= start && hunk.newStart < end));
	return { start: mapPoint(hunks, start, "start"), end: mapPoint(hunks, end, "end"), changed };
};

type CachedSymbolHistory = { hashes: string[]; capped: boolean; inHead: boolean; uncommittedInRange: boolean };

// What the commits that touch the file are right now: their number and the newest one. Part of the cache key, because the same
// file content can come back with other commits (a revert, a rewritten history).
const historyToken = (store: MapStore, path: string): string => {
	const worktreeId = worktreeIdOf(store);
	const newest = store.db.query("SELECT c.hash AS hash FROM commit_files cf JOIN commits c ON c.id = cf.commit_id JOIN commit_members m ON m.commit_id = c.id AND m.worktree_id = ? WHERE cf.path = ? ORDER BY c.time DESC, c.id DESC LIMIT 1").get(worktreeId, path) as { hash: string } | null;
	const count = store.db.query("SELECT COUNT(*) AS n FROM commit_files cf JOIN commit_members m ON m.commit_id = cf.commit_id AND m.worktree_id = ? WHERE cf.path = ?").get(worktreeId, path) as { n: number };
	return newest === null ? "none" : `${count.n}:${newest.hash}`;
};

const commitsOf = (store: MapStore, hashes: readonly string[]): CommitInfo[] => {
	const found: CommitInfo[] = [];
	const query = store.db.query("SELECT c.hash AS hash, c.time AS time, c.author AS author, c.subject AS subject FROM commits c JOIN commit_members m ON m.commit_id = c.id AND m.worktree_id = ? WHERE c.hash = ?");
	for (const hash of hashes) {
		const row = query.get(worktreeIdOf(store), hash) as CommitRow | null;
		if (row !== null) found.push(row);
	}
	return found;
};

const toResult = (store: MapStore, cached: CachedSymbolHistory, limit: number, fromCache: boolean): SymbolHistory => {
	const commits = commitsOf(store, cached.hashes);
	return { commits: commits.slice(0, limit), total: commits.length, capped: cached.capped, inHead: cached.inHead, uncommittedInRange: cached.uncommittedInRange, cached: fromCache };
};

// The commits that changed the lines of one symbol, newest first: `git log -L` follows the range through the file's history (and its
// renames). `git log -L` reads the file as it is in HEAD, so the worktree range is first mapped to HEAD through the uncommitted diff.
// Cached by the file's content hash (and the commits touching it); a call that finds its cache row runs no git.
export const symbolHistory = async (runtime: MapRuntime, store: MapStore, request: SymbolHistoryRequest): Promise<ApiResult<SymbolHistory>> => {
	const limit = request.limit ?? SYMBOL_HISTORY_MAX_COMMITS;
	const name = request.name ?? "";
	const worktreeId = store.worktree?.id ?? null;
	const fileHash = worktreeId === null ? null : ((store.db.query("SELECT hash FROM files WHERE worktree_id = ? AND path = ?").get(worktreeId, request.path) as { hash: string | null } | null)?.hash ?? null);
	const token = historyToken(store, request.path);
	const key = [worktreeIdOf(store), request.path, name, request.startLine, request.endLine, fileHash ?? "", token] as const;
	if (fileHash !== null) {
		const row = store.db.query("SELECT result FROM symbol_history WHERE worktree_id = ? AND path = ? AND name = ? AND start_line = ? AND end_line = ? AND file_hash = ? AND history_token = ?").get(...key) as { result: string } | null;
		if (row !== null) return apiOk(toResult(store, JSON.parse(row.result) as CachedSymbolHistory, limit, true));
	}

	const root = store.repo.root;
	// The tree entry, not `cat-file -e` of the file: in a partial clone the content of a file may be left on the remote, which would
	// read as "not in HEAD" and be cached so.
	const inHead = await runGit(runtime, root, ["ls-tree", "-z", "HEAD", "--", request.path]);
	let cached: CachedSymbolHistory;
	if (!inHead.ok || inHead.value === "") cached = { hashes: [], capped: false, inHead: false, uncommittedInRange: true };
	else {
		const diff = await runGit(runtime, root, ["diff", "HEAD", "-U0", "--no-color", "--no-textconv", "--no-ext-diff", "--no-renames", "--", request.path]);
		if (!diff.ok) return diff;
		const range = mapRangeToHead(parseHunks(diff.value), request.startLine, request.endLine);
		if (range.start > range.end) cached = { hashes: [], capped: false, inHead: true, uncommittedInRange: true };
		else {
			const log = await runGit(runtime, root, ["log", `-L${range.start},${range.end}:${request.path}`, "-s", "--no-color", "--no-textconv", "--no-ext-diff", "--format=%H", "-n", String(SYMBOL_HISTORY_MAX_COMMITS + 1)]);
			if (!log.ok) return log;
			const hashes = log.value.split(/\r?\n/u).map((line) => line.trim()).filter((line) => /^[0-9a-f]{40,64}$/u.test(line));
			cached = { hashes: hashes.slice(0, SYMBOL_HISTORY_MAX_COMMITS), capped: hashes.length > SYMBOL_HISTORY_MAX_COMMITS, inHead: true, uncommittedInRange: range.changed };
		}
	}
	if (fileHash !== null) {
		store.derivedTransaction(() => {
			// A row of the same symbol at an older content or older commits is dead: dropped so the cache does not grow with every edit.
			store.db.query("DELETE FROM symbol_history WHERE worktree_id = ? AND path = ? AND name = ? AND start_line = ? AND end_line = ?").run(worktreeIdOf(store), request.path, name, request.startLine, request.endLine);
			store.db.query("INSERT INTO symbol_history (worktree_id, path, name, start_line, end_line, file_hash, history_token, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(...key, JSON.stringify(cached));
		});
	}
	return apiOk(toResult(store, cached, limit, false));
};
