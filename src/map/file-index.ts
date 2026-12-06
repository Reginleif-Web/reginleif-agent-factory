import type { FileIndex } from "./parser.js";

// The files whose text import resolution reads (Go's `go.mod` says how module paths map to folders), by base name.
export const RESOLUTION_TEXT_FILES: ReadonlySet<string> = new Set(["go.mod"]);
// 1 MiB: a `go.mod` is a few hundred bytes; the cap only keeps a mistake (a huge file named go.mod) from being read whole.
export const READ_TEXT_MAX_BYTES = 1024 * 1024;

// The index of a worktree's files that import resolution looks things up in. `texts` holds the text of the few small files that say how
// paths map (read beforehand through the runtime: this module touches no disk); a file that is not there reads as null.
export const fileIndexOf = (paths: ReadonlySet<string>, texts: ReadonlyMap<string, string>): FileIndex => {
	let folders: Map<string, string[]> | undefined;
	return {
		has: (path) => paths.has(path),
		filesIn: (directory) => {
			if (folders === undefined) {
				folders = new Map();
				for (const path of paths) {
					const cut = path.lastIndexOf("/");
					const folder = cut < 0 ? "" : path.slice(0, cut);
					const list = folders.get(folder);
					if (list === undefined) folders.set(folder, [path]);
					else list.push(path);
				}
			}
			return folders.get(directory) ?? [];
		},
		readText: (path) => (paths.has(path) ? texts.get(path) ?? null : null),
	};
};
