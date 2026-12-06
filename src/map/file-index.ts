import type { FileIndex } from "./parser.js";

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// The index of a worktree's files that import resolution looks things up in. `readText` is for the few small files that say how paths
// map (Go's `go.mod`); a bigger file is not read.
// 1 MiB: a `go.mod` is a few hundred bytes; the cap only keeps a mistake (a huge file named go.mod) from being read whole.
const READ_TEXT_MAX_BYTES = 1024 * 1024;

export const fileIndexOf = (paths: ReadonlySet<string>, root: string): FileIndex => {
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
		readText: (path) => {
			if (!paths.has(path)) return null;
			try {
				const target = join(root, path);
				if (statSync(target).size > READ_TEXT_MAX_BYTES) return null;
				return readFileSync(target, "utf8");
			} catch {
				return null;
			}
		},
	};
};
