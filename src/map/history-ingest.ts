import type { HistoryContext, HistoryIngest } from "./history.js";
import type { MapStore } from "./store.js";

import { messagesFor } from "../messages.js";
import { runGit } from "./git.js";

// Reads the history of the repository from `git log` into the tables of the history groups of the schema.
//
// What the tables hold: exactly the commits reachable from the HEAD the history last read to the end (`last_commit` of the history
// scope). A commit is immutable and named by its hash, so a commit that stays reachable is never read twice; a commit that stops
// being reachable (branch switch, amend, reset, rebase) is deleted with its file rows and taken out of the co-change counts. Nothing
// is computed at query time, so a stale commit cannot be reported. Worktrees of one repository share the tables: a worktree on
// another branch makes the next update move the tables to its HEAD, which costs the size of the difference between the branches
// (the full list of reachable hashes is read, the details only of the commits that are new).

// Commits that touch more files than this count for neither the commits-per-file numbers nor the co-change pairs: mass renames,
// reformatting and vendored imports would tie unrelated files together. 30 is the default `--max-changeset-size` of Code Maat,
// the tool of "Your Code as a Crime Scene" whose co-change ("temporal coupling") analysis this is; a normal commit changes a few
// files, and a 30-file commit already gives 435 pairs.
export const COCHANGE_MAX_FILES = 30;

// Hashes handed to one `git log --no-walk` call, and so the commits written in one transaction. 400 hashes are 16 KB of arguments,
// under the 32 KB command-line limit of Windows (the smallest of the platforms); a transaction of 400 commits takes milliseconds.
const LOG_CHUNK_COMMITS = 400;
// `git log` calls running at once during a read: leaves a core free on the smallest machine the map targets (4 cores; the rule of the
// project is never to take all of them), and git's own work is the whole cost of a first read.
const GIT_PARALLEL = 3;
// Values bound in one IN (...) list: SQLite's default limit is 999 variables in the oldest builds.
const SQL_CHUNK = 400;
// The commit being read has not been read to the end when this key is set (a previous update died): the next update checks the whole
// stored set against git instead of trusting `last_commit`.
const PENDING_KEY = "history.pending";

const RECORD_START = "\u0001";
const FIELD_SEPARATOR = "\u001f";
const LOG_FORMAT = `--format=%x01%H%x1f%P%x1f%at%x1f%an%x1f%s%x1f`;
const NUMSTAT_LINE = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/u;

export type ParsedFile = { path: string; oldPath: string | null; added: number | null; removed: number | null };
export type ParsedCommit = { hash: string; parents: number; time: number; author: string; subject: string; files: ParsedFile[] };

const countOrNull = (text: string | undefined): number | null => (text === undefined || text === "-" ? null : Number(text));

// Parses the output of `git log -z --numstat -M` with LOG_FORMAT. Records start with \x01; the header ends with a NUL; each file is
// `added TAB removed TAB path NUL`, a rename `added TAB removed TAB NUL old NUL new NUL`.
export const parseGitLog = (text: string): ParsedCommit[] => {
	const commits: ParsedCommit[] = [];
	for (const record of text.split(RECORD_START)) {
		if (record === "") continue;
		const headerEnd = record.indexOf("\0");
		const header = headerEnd < 0 ? record : record.slice(0, headerEnd);
		const fields = header.split(FIELD_SEPARATOR);
		const [hash, parents, time, author] = fields;
		if (fields.length < 6 || hash === undefined || parents === undefined || time === undefined || author === undefined) continue;
		const files = new Map<string, ParsedFile>();
		const tokens = headerEnd < 0 ? [] : record.slice(headerEnd + 1).split("\0");
		for (let index = 0; index < tokens.length; index += 1) {
			const match = NUMSTAT_LINE.exec((tokens[index] ?? "").replace(/^\n+/u, ""));
			if (match === null) continue;
			const [, added, removed, path = ""] = match;
			if (path === "") {
				const oldPath = tokens[index + 1];
				const newPath = tokens[index + 2];
				index += 2;
				if (oldPath !== undefined && newPath !== undefined && newPath !== "") files.set(newPath, { path: newPath, oldPath, added: countOrNull(added), removed: countOrNull(removed) });
			} else files.set(path, { path, oldPath: null, added: countOrNull(added), removed: countOrNull(removed) });
		}
		commits.push({
			hash,
			parents: parents.split(" ").filter((part) => part !== "").length,
			time: Number(time),
			author,
			// A subject that itself held the field separator keeps it; the last field is the empty one after the final separator.
			subject: fields.slice(4, -1).join(FIELD_SEPARATOR),
			files: [...files.values()],
		});
	}
	return commits;
};

// True when a commit with this many parents and files counts for co-change and for the commits-per-file numbers.
export const countsForCochange = (parents: number, files: number): boolean => parents <= 1 && files >= 1 && files <= COCHANGE_MAX_FILES;

const marks = (count: number): string => Array.from({ length: count }, () => "?").join(", ");

const chunks = <T>(items: readonly T[], size: number): T[][] => {
	const result: T[][] = [];
	for (let start = 0; start < items.length; start += size) result.push(items.slice(start, start + size));
	return result;
};

// Adds one counting commit to file_history and cochange. `only`: when set, only the files and pairs that involve one of these paths
// are counted (the recount after a removal).
const countCommit = (store: MapStore, paths: readonly string[], time: number, only: ReadonlySet<string> | null): void => {
	const sorted = [...paths].sort();
	const bumpFile = store.db.query("INSERT INTO file_history (path, commits, last_time) VALUES (?, 1, ?) ON CONFLICT (path) DO UPDATE SET commits = commits + 1, last_time = MAX(last_time, excluded.last_time)");
	const bumpPair = store.db.query("INSERT INTO cochange (path_a, path_b, commits, last_time) VALUES (?, ?, 1, ?) ON CONFLICT (path_a, path_b) DO UPDATE SET commits = commits + 1, last_time = MAX(last_time, excluded.last_time)");
	for (const path of sorted) if (only === null || only.has(path)) bumpFile.run(path, time);
	for (let first = 0; first < sorted.length; first += 1) {
		for (let second = first + 1; second < sorted.length; second += 1) {
			const a = sorted[first] ?? "";
			const b = sorted[second] ?? "";
			if (only === null || only.has(a) || only.has(b)) bumpPair.run(a, b, time);
		}
	}
};

// Rebuilds the counts of the given paths from the commits that remain: their rows are dropped and counted again from commit_files.
const recount = (store: MapStore, affected: ReadonlySet<string>): void => {
	const paths = [...affected];
	for (const part of chunks(paths, SQL_CHUNK / 2)) {
		store.db.query(`DELETE FROM file_history WHERE path IN (${marks(part.length)})`).run(...part);
		store.db.query(`DELETE FROM cochange WHERE path_a IN (${marks(part.length)}) OR path_b IN (${marks(part.length)})`).run(...part, ...part);
	}
	const ids = new Set<number>();
	for (const part of chunks(paths, SQL_CHUNK)) {
		const rows = store.db.query(`SELECT DISTINCT cf.commit_id AS id FROM commit_files cf JOIN commits c ON c.id = cf.commit_id WHERE cf.path IN (${marks(part.length)}) AND c.parents <= 1 AND c.changed_files BETWEEN 1 AND ${COCHANGE_MAX_FILES}`).all(...part) as { id: number }[];
		for (const row of rows) ids.add(row.id);
	}
	for (const part of chunks([...ids], SQL_CHUNK)) {
		const rows = store.db.query(`SELECT cf.commit_id AS id, cf.path AS path, c.time AS time FROM commit_files cf JOIN commits c ON c.id = cf.commit_id WHERE cf.commit_id IN (${marks(part.length)})`).all(...part) as { id: number; path: string; time: number }[];
		const byCommit = new Map<number, { time: number; paths: string[] }>();
		for (const row of rows) {
			const entry = byCommit.get(row.id) ?? { time: row.time, paths: [] };
			entry.paths.push(row.path);
			byCommit.set(row.id, entry);
		}
		for (const entry of byCommit.values()) countCommit(store, entry.paths, entry.time, affected);
	}
};

// Deletes commits (with their file rows) and repairs the counts they contributed to: one transaction, so a kill leaves the old or
// the repaired state, never a commit gone with its counts still in.
const removeCommits = (store: MapStore, hashes: readonly string[]): void => {
	store.transaction(() => {
		const affected = new Set<string>();
		const ids: number[] = [];
		for (const part of chunks(hashes, SQL_CHUNK)) {
			const rows = store.db.query(`SELECT id, parents, changed_files AS files FROM commits WHERE hash IN (${marks(part.length)})`).all(...part) as { id: number; parents: number; files: number }[];
			for (const row of rows) {
				ids.push(row.id);
				if (!countsForCochange(row.parents, row.files)) continue;
				const files = store.db.query("SELECT path FROM commit_files WHERE commit_id = ?").all(row.id) as { path: string }[];
				for (const file of files) affected.add(file.path);
			}
		}
		for (const part of chunks(ids, SQL_CHUNK)) store.db.query(`DELETE FROM commits WHERE id IN (${marks(part.length)})`).run(...part);
		recount(store, affected);
	});
};

const clearHistory = (store: MapStore): void => {
	store.transaction(() => {
		store.db.run("DELETE FROM commits");
		store.db.run("DELETE FROM file_history");
		store.db.run("DELETE FROM cochange");
		store.db.run("DELETE FROM symbol_history");
	});
};

const insertCommits = (store: MapStore, commits: readonly ParsedCommit[]): void => {
	store.transaction(() => {
		const insertCommit = store.db.query("INSERT OR IGNORE INTO commits (hash, time, author, subject, parents, changed_files) VALUES (?, ?, ?, ?, ?, ?)");
		const insertFile = store.db.query("INSERT OR IGNORE INTO commit_files (commit_id, path, added, removed, old_path) VALUES (?, ?, ?, ?, ?)");
		for (const commit of commits) {
			const inserted = insertCommit.run(commit.hash, commit.time, commit.author, commit.subject, commit.parents, commit.files.length);
			// Already stored (a retry after a kill, or a fast read that overlaps): its rows and counts are in already.
			if (inserted.changes === 0) continue;
			const id = Number(inserted.lastInsertRowid);
			for (const file of commit.files) insertFile.run(id, file.path, file.added, file.removed, file.oldPath);
			if (countsForCochange(commit.parents, commit.files.length)) countCommit(store, commit.files.map((file) => file.path), commit.time, null);
		}
	});
};

const lines = (text: string): string[] => text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "");

export type GitHistoryOptions = {
	// Commits read and written per step (tests make it small to stop an update between two steps).
	chunkCommits?: number;
	// `git log` calls at once (tests use 1 to stop an update between two steps).
	parallel?: number;
};

export const createGitHistory = (scope: string, options: GitHistoryOptions = {}): HistoryIngest => {
	const chunkCommits = options.chunkCommits ?? LOG_CHUNK_COMMITS;
	const parallel = options.parallel ?? GIT_PARALLEL;
	// A git failure is thrown: the update ends unfinished and the next one starts over from what is stored.
	const git = async (context: HistoryContext, args: readonly string[]): Promise<string> => {
		const result = await runGit(context.runtime, context.root, args);
		if (!result.ok) throw new Error(result.error.message);
		return result.value;
	};

	// The commit HEAD points at; null in a repository without commits (`--quiet` makes that an exit code 1 with no text).
	const readHead = async (context: HistoryContext): Promise<string | null> => {
		const result = await runGit(context.runtime, context.root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
		if (result.ok) return result.value.trim();
		if (result.error.message === messagesFor(context.runtime.language).map.gitFailed("")) return null;
		throw new Error(result.error.message);
	};

	const isAncestor = async (context: HistoryContext, ancestor: string, descendant: string): Promise<boolean> => {
		// Exit 1 (not an ancestor) and 128 (the commit no longer exists, e.g. after gc) both mean: read the whole set again.
		const result = await runGit(context.runtime, context.root, ["merge-base", "--is-ancestor", ancestor, descendant]);
		return result.ok;
	};

	const lastCommit = (store: MapStore): string | null => store.getBuildState(scope)?.lastCommit ?? null;

	return {
		needsUpdate: async (context) => {
			const head = await readHead(context);
			return head !== lastCommit(context.store);
		},

		update: async (context) => {
			const { store } = context;
			const head = await readHead(context);
			if (head === null) {
				clearHistory(store);
				store.transaction(() => {
					store.db.query("DELETE FROM meta WHERE key = ?").run(PENDING_KEY);
					store.setLastCommit(scope, null);
				});
				return;
			}
			const last = lastCommit(store);
			const pending = store.getMeta(PENDING_KEY) !== null;
			if (last === head && !pending) return;
			store.setMeta(PENDING_KEY, head);

			let missing: string[];
			if (!pending && last !== null && await isAncestor(context, last, head)) {
				// The common case: new commits on top of what is stored; nothing stored can have become unreachable.
				missing = lines(await git(context, ["rev-list", `${last}..${head}`]));
			} else {
				// A branch switch, a rewritten history, a first read or a read that was killed: compare the whole stored set with git's.
				const reachable = lines(await git(context, ["rev-list", head]));
				const reachableSet = new Set(reachable);
				const stored = (store.db.query("SELECT hash FROM commits").all() as { hash: string }[]).map((row) => row.hash);
				const storedSet = new Set(stored);
				const lost = stored.filter((hash) => !reachableSet.has(hash));
				if (lost.length > 0) removeCommits(store, lost);
				missing = reachable.filter((hash) => !storedSet.has(hash));
			}

			// Oldest first: the row ids then grow with the age of the commits, which breaks the ties of commits made in one second.
			missing.reverse();
			let done = 0;
			// Several `git log` calls run at once (the time of a first read is git's own, about 2 ms a commit on this machine) and are
			// written in order, a round at a time.
			for (const round of chunks(chunks(missing, chunkCommits), parallel)) {
				const outputs = await Promise.all(round.map((part) => git(context, ["log", "-z", "--no-walk=unsorted", "--numstat", "-M", "--no-color", "--no-ext-diff", LOG_FORMAT, ...part, "--"])));
				for (const [position, output] of outputs.entries()) {
					insertCommits(store, parseGitLog(output));
					done += round[position]?.length ?? 0;
					context.progress(`history ${done}/${missing.length}`);
				}
			}
			store.transaction(() => {
				store.db.query("DELETE FROM meta WHERE key = ?").run(PENDING_KEY);
				store.setLastCommit(scope, head);
			});
		},
	};
};
