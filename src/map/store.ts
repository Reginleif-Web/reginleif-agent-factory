import { Database } from "bun:sqlite";

import type { RepoIdentity } from "./git.js";
import type { MapRuntime } from "./runtime.js";

import { joinPath } from "../file-system.js";
import { schemaStamp, schemaStatements } from "./schema.js";

export const MAP_STORE_FAILED = "map-store-failed";
export const MAPS_FOLDER = "maps";
export const DATABASE_FILE = "map.sqlite";
export const LOCK_FILE = "update.lock.sqlite";

// A statement outside the update lock (opening, a first write) can meet another connection's short transaction; SQLite waits this
// long for it. Never long enough to matter for the update lock itself, which is polled without blocking (see lock.ts).
// 5 s: a transaction of this module is a batch of at most a few hundred rows, which takes milliseconds.
const BUSY_TIMEOUT_MS = 5000;

export const treeScope = (worktreeKey: string): string => `tree:${worktreeKey}`;

const GENERATION_KEY = "generation";

export type BuildState = { scope: string; unfinished: boolean; lastCommit: string | null; startedAt: string | null; finishedAt: string | null };
export type WorktreeRef = { id: number; key: string; root: string };

type BuildStateRow = { scope: string; unfinished: number; last_commit: string | null; started_at: string | null; finished_at: string | null };

export const databasePaths = (runtime: Pick<MapRuntime, "dataRoot">, repo: Pick<RepoIdentity, "repoKey">): { folder: string; database: string; lock: string } => {
	const folder = joinPath(runtime.dataRoot, MAPS_FOLDER, repo.repoKey);
	return { folder, database: joinPath(folder, DATABASE_FILE), lock: joinPath(folder, LOCK_FILE) };
};

// The open map of one repository as seen from one worktree. `db` is the connection tasks query; a write is always one
// synchronous `transaction` (the callback never awaits), so a writer never holds a SQLite lock across an await.
export class MapStore {
	// Set by ensureFresh once the worktree row exists; a store that is not fresh yet has no worktree.
	worktree: WorktreeRef | null = null;

	constructor(
		readonly db: Database,
		readonly path: string,
		readonly repo: RepoIdentity,
		readonly stamp: string,
	) {}

	close(): void {
		this.db.close();
	}

	// One write transaction: BEGIN IMMEDIATE, the callback, COMMIT; any throw rolls it back. The callback must not await.
	// Every such transaction advances the map's generation (below), so a write that changes what an answer could have read is never
	// invisible to a reader; a write that only stores something derived from the map uses `derivedTransaction`.
	transaction<T>(body: () => T): T {
		return this.db.transaction(() => {
			const result = body();
			this.db.query("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1").run(GENERATION_KEY);
			return result;
		}).immediate();
	}

	// A write transaction for facts derived from the map (precise edges, caches): it does not advance the generation, because it
	// changes nothing an answer computed from the map as it was would have to be redone for.
	derivedTransaction<T>(body: () => T): T {
		return this.db.transaction(body).immediate();
	}

	// Changes whenever any connection commits a `transaction`. An answer reads it when it starts and again when it is done; if it
	// moved, something it read may have changed in between and the answer is computed again.
	generation(): number {
		return Number(this.getMeta(GENERATION_KEY) ?? 0);
	}

	// Reads in one snapshot (a deferred transaction): the statements inside see the map as of one moment even while a writer commits.
	snapshot<T>(body: () => T): T {
		return this.db.transaction(body).deferred();
	}

	schemaMatches(): boolean {
		try {
			const row = this.db.query("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | null;
			return row !== null && row.value === this.stamp;
		} catch {
			// No meta table yet: an empty database.
			return false;
		}
	}

	getMeta(key: string): string | null {
		const row = this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
		return row === null ? null : row.value;
	}

	setMeta(key: string, value: string): void {
		this.db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
	}

	getBuildState(scope: string): BuildState | null {
		const row = this.db.query("SELECT scope, unfinished, last_commit, started_at, finished_at FROM build_state WHERE scope = ?").get(scope) as BuildStateRow | null;
		return row === null ? null : { scope: row.scope, unfinished: row.unfinished === 1, lastCommit: row.last_commit, startedAt: row.started_at, finishedAt: row.finished_at };
	}

	// Marks the scope as being built; an existing last_commit is kept.
	beginBuild(scope: string, now: string): void {
		this.db.query("INSERT INTO build_state (scope, unfinished, started_at) VALUES (?, 1, ?) ON CONFLICT (scope) DO UPDATE SET unfinished = 1, started_at = excluded.started_at").run(scope, now);
	}

	finishBuild(scope: string, now: string): void {
		this.db.query("INSERT INTO build_state (scope, unfinished, finished_at) VALUES (?, 0, ?) ON CONFLICT (scope) DO UPDATE SET unfinished = 0, finished_at = excluded.finished_at").run(scope, now);
	}

	// History only: the last commit the history read completely.
	setLastCommit(scope: string, commit: string | null): void {
		this.db.query("INSERT INTO build_state (scope, unfinished, last_commit) VALUES (?, 0, ?) ON CONFLICT (scope) DO UPDATE SET last_commit = excluded.last_commit").run(scope, commit);
	}

	// True when any of the scopes has an update that did not end.
	anyUnfinished(scopes: readonly string[]): boolean {
		return scopes.some((scope) => this.getBuildState(scope)?.unfinished === true);
	}

	// Drops everything in the database and creates the current schema: one transaction, so a reader sees the old map or the new
	// empty one, never a half. Foreign keys are off during the drop (tables reference each other) and on again after.
	rebuildSchema(): void {
		this.db.run("PRAGMA foreign_keys = OFF");
		try {
			this.transaction(() => {
				const objects = (type: string): string[] => (this.db.query("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%'").all(type) as { name: string }[]).map((row) => row.name);
				for (const name of objects("trigger")) this.db.run(`DROP TRIGGER "${name}"`);
				for (const name of objects("view")) this.db.run(`DROP VIEW "${name}"`);
				// A virtual table takes its shadow tables with it, and a shadow table cannot be dropped alone: drop the virtual ones first.
				const virtual = (this.db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'").all() as { name: string }[]).map((row) => row.name);
				for (const name of virtual) this.db.run(`DROP TABLE "${name}"`);
				for (const name of objects("table")) this.db.run(`DROP TABLE "${name}"`);
				for (const statement of schemaStatements()) this.db.run(statement);
				this.setMeta("schema", this.stamp);
			});
		} finally {
			this.db.run("PRAGMA foreign_keys = ON");
		}
	}

	// Everything kept for a worktree outside its own row and the rows that cascade from it is named `<what>:<worktree key>`
	// (build_state scopes, meta keys); the key is a hash of the root path, so a worktree created again at the same path has the
	// same key. This forgets all of it: nothing dead may be inherited by a worktree of the same key. Inside the caller's transaction.
	private forgetKeyedState(key: string): void {
		const suffix = `:${key}`;
		this.db.query("DELETE FROM build_state WHERE length(scope) > length(?1) AND substr(scope, -length(?1)) = ?1").run(suffix);
		this.db.query("DELETE FROM meta WHERE length(key) > length(?1) AND substr(key, -length(?1)) = ?1").run(suffix);
	}

	// Removes a worktree and everything that belongs to it: its rows (files and what hangs on them, its history membership and
	// counts, its stored resolutions) by cascade, the state keyed on it by `forgetKeyedState`.
	deleteWorktree(worktree: { id: number; key: string }): void {
		this.transaction(() => {
			this.db.query("DELETE FROM worktrees WHERE id = ?").run(worktree.id);
			this.forgetKeyedState(worktree.key);
		});
	}

	// The worktree row for this worktree, created when missing. A new row starts with no state: whatever is still keyed on the same
	// key belonged to a worktree that was here before and is gone.
	ensureWorktree(): WorktreeRef {
		const { worktreeKey, root } = this.repo;
		return this.transaction(() => {
			const existing = this.findWorktree();
			if (existing === null) {
				this.forgetKeyedState(worktreeKey);
				this.db.query("INSERT INTO worktrees (key, root) VALUES (?, ?)").run(worktreeKey, root);
			} else if (existing.root !== root) {
				this.db.query("UPDATE worktrees SET root = ? WHERE id = ?").run(root, existing.id);
			}
			const row = this.findWorktree();
			if (row === null) throw new Error("the worktree row was not created");
			return row;
		});
	}

	findWorktree(): WorktreeRef | null {
		const row = this.db.query("SELECT id, key, root FROM worktrees WHERE key = ?").get(this.repo.worktreeKey) as WorktreeRef | null;
		this.worktree = row;
		return row;
	}
}

// Opens (creating the folder and the file when needed) the repository's database in WAL mode. The schema is not checked or created
// here: ensureFresh does that under the update lock, so two first uses never create it twice.
export const openStore = async (runtime: MapRuntime, repo: RepoIdentity, schemaVersion?: number): Promise<MapStore> => {
	const paths = databasePaths(runtime, repo);
	await runtime.fs.ensureDirectory(paths.folder);
	const db = new Database(paths.database, { create: true });
	try {
		db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		db.run("PRAGMA journal_mode = WAL");
		// WAL with NORMAL syncing cannot corrupt the database on a crash; it can lose the last commits, which the next update redoes
		// (the map holds nothing that git and the files do not).
		db.run("PRAGMA synchronous = NORMAL");
		db.run("PRAGMA foreign_keys = ON");
	} catch (error) {
		db.close();
		throw error;
	}
	return new MapStore(db, paths.database, repo, schemaStamp(schemaVersion));
};
