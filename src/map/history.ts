import type { MapRuntime } from "./runtime.js";
import type { MapStore } from "./store.js";

import { createGitHistory } from "./history-ingest.js";

// The history seam; createDefaultHistory is the git reader of history-ingest.ts (queries: history-query.ts). ensureFresh calls `needsUpdate` in its cheap
// check and `update` while it holds the update lock, after the working tree is brought up to date. Everything the history
// writes goes to the store's repository-wide tables (commits, commit_files, file_history, cochange, symbol_history) and to the
// build state of the scope HISTORY_SCOPE.

export const HISTORY_SCOPE = "history";

export type HistoryContext = {
	runtime: MapRuntime;
	store: MapStore;
	// The worktree being updated; git commands of the history run here.
	root: string;
	// Progress for a long first read; the command layer prints it on stderr.
	progress: (text: string) => void;
};

export type HistoryIngest = {
	// Cheap (a `git rev-parse HEAD` at most): true when the stored history is behind git, so an update is due.
	needsUpdate(context: HistoryContext): Promise<boolean>;
	// Brings the history up to date. Called with the update lock held and the build state of HISTORY_SCOPE marked unfinished;
	// the implementation moves `last_commit` of that scope only when its read is complete, and writes in batches of one
	// transaction each (never an `await` between the statements of one transaction). A throw leaves the build unfinished.
	update(context: HistoryContext): Promise<void>;
};

export const stubHistory: HistoryIngest = {
	needsUpdate: async () => false,
	update: async () => undefined,
};

export const createDefaultHistory = (): HistoryIngest => createGitHistory(HISTORY_SCOPE);
