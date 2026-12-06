// The schema of the map database. Two tasks may add their own tables later, so the tables are in named groups and each
// group is independent of the others except through the foreign keys written below.
//
// Version: a map is rebuilt on first use when its stored stamp differs from the stamp this code computes. The stamp is
// `SCHEMA_VERSION` (bumped by hand when a change keeps the DDL text but changes what a table means) plus a fingerprint of the
// DDL itself, so a changed table definition rebuilds the map even when nobody remembered to bump the number.

export const SCHEMA_VERSION = 1;

type SchemaGroup = { name: string; statements: readonly string[] };

const filesGroup: SchemaGroup = {
	name: "files",
	statements: [
		// One row per worktree of the repository; a row whose root folder is gone is removed by the next update.
		`CREATE TABLE worktrees (
			id INTEGER PRIMARY KEY,
			key TEXT NOT NULL UNIQUE,
			root TEXT NOT NULL,
			-- What the stored import resolutions (edges.to_file_id) of this worktree were computed from: a hash of the parser version and
			-- the stored paths, and the files the resolvers read (path -> hash, JSON). A stored resolution is current while both are.
			-- Null until a resolution pass ended. Part of the worktree's row so that it goes with the row.
			resolution_key TEXT,
			resolution_inputs TEXT
		)`,
		// A file of one worktree. kind: text (content read, hashed, parsed when its language is supported), binary (a NUL in the first
		// bytes) and large (over the size limit): listed without content; submodule (a submodule or nested repository, one entry,
		// never entered); link (a symbolic link, not followed). hash is the sha256 of the bytes, null unless kind is text.
		// indexed_ms is when the row was written: a file modified within the racy window before it is hashed again next time.
		`CREATE TABLE files (
			id INTEGER PRIMARY KEY,
			worktree_id INTEGER NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
			path TEXT NOT NULL,
			kind TEXT NOT NULL,
			language TEXT,
			size INTEGER NOT NULL,
			mtime_ms REAL NOT NULL,
			indexed_ms INTEGER NOT NULL,
			hash TEXT,
			parsed_with TEXT,
			parse_error TEXT,
			UNIQUE (worktree_id, path)
		)`,
	],
};

const symbolsGroup: SchemaGroup = {
	name: "symbols",
	statements: [
		`CREATE TABLE symbols (
			id INTEGER PRIMARY KEY,
			file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			kind TEXT NOT NULL,
			start_line INTEGER NOT NULL,
			end_line INTEGER NOT NULL,
			parent_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
			exported INTEGER NOT NULL
		)`,
		"CREATE INDEX symbols_file ON symbols (file_id)",
		"CREATE INDEX symbols_name ON symbols (name)",
		// The foreign key of parent_id: without an index every deleted symbol scans the whole table to find its children.
		"CREATE INDEX symbols_parent ON symbols (parent_id)",
		// Full-text search over symbol names, kept by triggers (external content: the names are stored once).
		"CREATE VIRTUAL TABLE symbols_fts USING fts5(name, content='symbols', content_rowid='id')",
		`CREATE TRIGGER symbols_fts_insert AFTER INSERT ON symbols BEGIN
			INSERT INTO symbols_fts (rowid, name) VALUES (new.id, new.name);
		END`,
		`CREATE TRIGGER symbols_fts_delete AFTER DELETE ON symbols BEGIN
			INSERT INTO symbols_fts (symbols_fts, rowid, name) VALUES ('delete', old.id, old.name);
		END`,
	],
};

const edgesGroup: SchemaGroup = {
	name: "edges",
	statements: [
		// kind: import | call | reference. file_id/from_symbol_id: where the use is. target is the name or module specifier as written.
		// to_file_id: the file an import resolves to (null: by name or not in the repository). to_symbol_id: the symbol a call or
		// reference resolves to, set only by precise resolution (TypeScript compiler); precise is 1 then, 0 for a by-name edge.
		`CREATE TABLE edges (
			id INTEGER PRIMARY KEY,
			file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
			from_symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
			kind TEXT NOT NULL,
			target TEXT NOT NULL,
			line INTEGER NOT NULL,
			to_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
			to_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
			precise INTEGER NOT NULL DEFAULT 0,
			-- 1: the row was made by precise resolution (a use the parser did not report), not by the parser. A precise edge is true only for
			-- the program it was computed under (see precise.ts): when any file of the program changes, precise edges are reset and
			-- inferred rows are deleted (fresh.ts).
			inferred INTEGER NOT NULL DEFAULT 0
		)`,
		"CREATE INDEX edges_file ON edges (file_id)",
		"CREATE INDEX edges_target ON edges (kind, target)",
		"CREATE INDEX edges_to_file ON edges (to_file_id)",
		"CREATE INDEX edges_to_symbol ON edges (to_symbol_id)",
		// The foreign key of from_symbol_id (ON DELETE CASCADE): without an index deleting one symbol scans every edge.
		"CREATE INDEX edges_from_symbol ON edges (from_symbol_id)",
	],
};

const historyGroup: SchemaGroup = {
	name: "history",
	statements: [
		// Repository-wide and shared by every worktree: a commit is immutable and named by its hash, so it is read from git once.
		// Which commits belong to a worktree's history is commit_members. time: author time, seconds since the epoch. parents: number of
		// parents (a merge has more than one). changed_files: how many files the commit touched (mass commits are skipped for co-change).
		`CREATE TABLE commits (
			id INTEGER PRIMARY KEY,
			hash TEXT NOT NULL UNIQUE,
			time INTEGER NOT NULL,
			author TEXT NOT NULL,
			subject TEXT NOT NULL,
			parents INTEGER NOT NULL,
			changed_files INTEGER NOT NULL
		)`,
		"CREATE INDEX commits_time ON commits (time)",
		// What a commit did to a file (repository-relative path). Lines are null for a binary file. old_path is set when the commit
		// renamed the file: path is the new name and old_path the name before (the old name has no row of its own in that commit).
		`CREATE TABLE commit_files (
			commit_id INTEGER NOT NULL REFERENCES commits(id) ON DELETE CASCADE,
			path TEXT NOT NULL,
			added INTEGER,
			removed INTEGER,
			old_path TEXT,
			PRIMARY KEY (commit_id, path)
		) WITHOUT ROWID`,
		"CREATE INDEX commit_files_path ON commit_files (path)",
		// The history of one worktree: exactly the commits reachable from the HEAD that worktree's history last read (history-ingest.ts).
		// Every answer about history is read through this table, so it reflects that worktree's HEAD whatever other worktrees do. A commit
		// that no worktree has any more (branch switch, amend, reset, rebase, a removed worktree) is deleted with its file rows.
		`CREATE TABLE commit_members (
			worktree_id INTEGER NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
			commit_id INTEGER NOT NULL REFERENCES commits(id) ON DELETE CASCADE,
			PRIMARY KEY (worktree_id, commit_id)
		) WITHOUT ROWID`,
		"CREATE INDEX commit_members_commit ON commit_members (commit_id)",
		// A commit that no worktree has any more is deleted, whatever removed the last member (an update, a removed worktree).
		`CREATE TRIGGER commit_members_orphan AFTER DELETE ON commit_members BEGIN
			DELETE FROM commits WHERE id = old.commit_id AND NOT EXISTS (SELECT 1 FROM commit_members m WHERE m.commit_id = old.commit_id);
		END`,
		"CREATE VIRTUAL TABLE commits_fts USING fts5(subject, content='commits', content_rowid='id')",
		`CREATE TRIGGER commits_fts_insert AFTER INSERT ON commits BEGIN
			INSERT INTO commits_fts (rowid, subject) VALUES (new.id, new.subject);
		END`,
		`CREATE TRIGGER commits_fts_delete AFTER DELETE ON commits BEGIN
			INSERT INTO commits_fts (commits_fts, rowid, subject) VALUES ('delete', old.id, old.subject);
		END`,
	],
};

const cochangeGroup: SchemaGroup = {
	name: "cochange",
	statements: [
		// Per worktree (counted over its commit_members): how many commits changed each file (counting only commits that count for
		// co-change) and when last.
		`CREATE TABLE file_history (
			worktree_id INTEGER NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
			path TEXT NOT NULL,
			commits INTEGER NOT NULL,
			last_time INTEGER NOT NULL,
			PRIMARY KEY (worktree_id, path)
		) WITHOUT ROWID`,
		// Per worktree: a pair of files changed together: path_a < path_b, how many commits changed both, the last time.
		`CREATE TABLE cochange (
			worktree_id INTEGER NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
			path_a TEXT NOT NULL,
			path_b TEXT NOT NULL,
			commits INTEGER NOT NULL,
			last_time INTEGER NOT NULL,
			PRIMARY KEY (worktree_id, path_a, path_b)
		) WITHOUT ROWID`,
		"CREATE INDEX cochange_b ON cochange (worktree_id, path_b)",
	],
};

const symbolHistoryGroup: SchemaGroup = {
	name: "symbol-history",
	statements: [
		// The cached history of one symbol at one line range of one file content in one worktree: the answer is valid while the file
		// hash is the same and the commits touching the file are the same (history_token: their count and the newest one; a new commit
		// that restores the old content, or a rewritten history, changes it although the file hash does not). result: JSON, see
		// history-query.ts.
		`CREATE TABLE symbol_history (
			worktree_id INTEGER NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
			path TEXT NOT NULL,
			name TEXT NOT NULL,
			start_line INTEGER NOT NULL,
			end_line INTEGER NOT NULL,
			file_hash TEXT NOT NULL,
			history_token TEXT NOT NULL,
			result TEXT NOT NULL,
			PRIMARY KEY (worktree_id, path, name, start_line, end_line, file_hash, history_token)
		) WITHOUT ROWID`,
	],
};

const preciseGroup: SchemaGroup = {
	name: "precise",
	statements: [
		// The answer of the TypeScript compiler for one symbol, valid while program_key is the same: program_key is a hash of the
		// content hashes of every TypeScript/JavaScript file (and config file) of the worktree, so the same content in two worktrees
		// shares the answer and any edit makes it unreachable. result is JSON: the references as {path, line, kind}.
		`CREATE TABLE precise_results (
			program_key TEXT NOT NULL,
			path TEXT NOT NULL,
			name TEXT NOT NULL,
			start_line INTEGER NOT NULL,
			result TEXT NOT NULL,
			PRIMARY KEY (program_key, path, name, start_line)
		) WITHOUT ROWID`,
	],
};

const buildStateGroup: SchemaGroup = {
	name: "build-state",
	statements: [
		// Free-form facts of the map as a whole: `schema` (the stamp). The parser version a file was parsed with is on its row.
		`CREATE TABLE meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		) WITHOUT ROWID`,
		// One row per scope: HISTORY_SCOPE for the history, treeScope(key) for a worktree's files. unfinished is 1 from the start of an
		// update until it ends; a row left at 1 means the writer died and the next writer continues. last_commit is the last commit
		// the history read completely (history scope only).
		`CREATE TABLE build_state (
			scope TEXT PRIMARY KEY,
			unfinished INTEGER NOT NULL DEFAULT 0,
			last_commit TEXT,
			started_at TEXT,
			finished_at TEXT
		) WITHOUT ROWID`,
	],
};

export const SCHEMA_GROUPS: readonly SchemaGroup[] = [filesGroup, symbolsGroup, edgesGroup, historyGroup, cochangeGroup, symbolHistoryGroup, preciseGroup, buildStateGroup];

export const schemaStatements = (): string[] => SCHEMA_GROUPS.flatMap((group) => [...group.statements]);

// FNV-1a over the text of every statement: a stable fingerprint, not a security hash.
const fingerprint = (text: string): string => {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index += 1) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
};

export const schemaStamp = (version: number = SCHEMA_VERSION): string => `${version}:${fingerprint(schemaStatements().join(";\n"))}`;
