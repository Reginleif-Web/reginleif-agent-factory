import { posix } from "node:path";

import type { MapRuntime } from "./runtime.js";
import type { MapStore } from "./store.js";

// Turns what a command argument names into something the map holds: a path of the worktree's file list, or a symbol name with the
// file it must be in.

const slash = (text: string): string => text.replaceAll("\\", "/");
const isAbsoluteText = (text: string): boolean => /^[A-Za-z]:\//u.test(text) || text.startsWith("/");

const worktreeIdOf = (store: MapStore): number => store.worktree?.id ?? -1;

// The stored path an argument names: repository-relative or absolute, forward or back slashes, `./` and `..` folded away. A relative
// argument is tried from the worktree root first and then from the current directory when that is inside the worktree. A Windows
// path is matched without regard to case. Null when no listed file has that path.
export const findIndexedPath = (runtime: Pick<MapRuntime, "platform">, store: MapStore, currentDirectory: string, argument: string): string | null => {
	const windows = runtime.platform === "windows";
	const same = (a: string, b: string): boolean => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
	const root = store.repo.root;
	const inside = (path: string): string | null => (path.length > root.length && same(path.slice(0, root.length), root) && path[root.length] === "/" ? path.slice(root.length + 1) : null);
	const text = slash(argument.trim());
	const candidates: string[] = [];
	if (isAbsoluteText(text)) {
		const relative = inside(posix.normalize(text));
		if (relative !== null) candidates.push(relative);
	} else {
		candidates.push(posix.normalize(text));
		const fromCwd = inside(posix.normalize(`${slash(currentDirectory)}/${text}`));
		if (fromCwd !== null) candidates.push(fromCwd);
	}
	const exact = store.db.query("SELECT path FROM files WHERE worktree_id = ? AND path = ?");
	const loose = store.db.query("SELECT path FROM files WHERE worktree_id = ? AND path = ? COLLATE NOCASE");
	for (const candidate of candidates) {
		if (candidate === "" || candidate === "." || candidate.startsWith("../")) continue;
		const row = (exact.get(worktreeIdOf(store), candidate) ?? (windows ? loose.get(worktreeIdOf(store), candidate) : null)) as { path: string } | null;
		if (row !== null) return row.path;
	}
	return null;
};

export type SymbolTarget = { name: string; path: string | null };

// `path:name` when the part before the last colon is a file of the map, else the whole argument is a name (`Type::method` is a
// name, `E:/repo/a.ts` has no name part because what follows its colon holds a slash).
export const splitSymbolArgument = (runtime: Pick<MapRuntime, "platform">, store: MapStore, currentDirectory: string, argument: string): SymbolTarget => {
	const colon = argument.lastIndexOf(":");
	if (colon > 0) {
		const name = argument.slice(colon + 1);
		if (name !== "" && !name.includes("/") && !name.includes("\\")) {
			const path = findIndexedPath(runtime, store, currentDirectory, argument.slice(0, colon));
			if (path !== null) return { name, path };
		}
	}
	return { name: argument, path: null };
};
