import { createHash } from "node:crypto";

import type { ApiResult } from "../output.js";
import type { LanguageParser } from "./parser.js";
import type { MapRuntime } from "./runtime.js";

import { joinPath } from "../file-system.js";
import { apiOk } from "../output.js";
import { errorText } from "../result.js";
import { runGit } from "./git.js";
import { detectLanguage } from "./language.js";

// A text file above this size is listed without content: such files are generated or bundled code and data (lock files, minified
// bundles, dumps), not what an agent asks the map about, and parsing them costs more than every other file together.
// 1 MiB is about 13 times the largest hand-written source file of this repository (src/merge-settings.ts, 78 KB).
export const MAX_TEXT_FILE_BYTES = 1024 * 1024;
// A file whose first bytes hold a NUL is binary. 8000 bytes is the probe git itself uses (buffer_is_binary).
export const BINARY_PROBE_BYTES = 8000;
// A file modified less than this long before the row was written may have been changed again within the same timestamp tick
// without its size or time moving, so it is hashed again next time (the "racy" window of git's index). 2 s covers the coarsest
// timestamp resolution of the file systems Rig runs on (FAT: 2 s; ext3 and HFS+: 1 s; NTFS and ext4: 100 ns and 1 ns).
export const RACY_WINDOW_MS = 2000;
// Files stat-ed or read at once: enough to keep the disk busy, far below the open-file limits.
const FILE_CONCURRENCY = 16;

// What git says a path is: a plain file, a submodule or nested repository (one entry, never entered), a symbolic link (not followed).
export type ListedKind = "file" | "submodule" | "link";
export type ListedFile = { path: string; kind: ListedKind };
// The kind of a stored file. `large` is decided by size alone, `text` and `binary` by the content.
export type FileKind = "text" | "binary" | "large" | "submodule" | "link";
// `error` is set on a file the operating system refused to show (see scanFiles); it is read again by every update.
export type ScannedFile = { path: string; kind: "file" | "large" | "submodule" | "link"; size: number; mtimeMs: number; error?: string };

const GITLINK_MODE = "160000";
const SYMLINK_MODE = "120000";
// `<mode> <object> <stage>\t<path>` of `git ls-files --stage`.
const STAGE_ENTRY = /^(\d+) \w+ \d\t([\s\S]+)$/u;

// Tracked files plus untracked files git does not ignore, with paths relative to the worktree root (slash form).
export const listWorktreeFiles = async (runtime: MapRuntime, root: string): Promise<ApiResult<ListedFile[]>> => {
	const tracked = await runGit(runtime, root, ["ls-files", "-z", "--cached", "--stage"]);
	if (!tracked.ok) return tracked;
	const untracked = await runGit(runtime, root, ["ls-files", "-z", "--others", "--exclude-standard"]);
	if (!untracked.ok) return untracked;
	const found = new Map<string, ListedFile>();
	for (const entry of tracked.value.split("\0")) {
		const match = STAGE_ENTRY.exec(entry);
		if (match === null) continue;
		const [, mode, path] = match;
		// An unmerged path is listed once per stage; the first listing wins, they are all the same path.
		if (path !== undefined && !found.has(path)) found.set(path, { path, kind: mode === GITLINK_MODE ? "submodule" : mode === SYMLINK_MODE ? "link" : "file" });
	}
	for (const entry of untracked.value.split("\0")) {
		if (entry === "") continue;
		// An untracked nested repository is listed as `folder/`: one entry, not entered.
		if (entry.endsWith("/")) found.set(entry.slice(0, -1), { path: entry.slice(0, -1), kind: "submodule" });
		else if (!found.has(entry)) found.set(entry, { path: entry, kind: "file" });
	}
	return apiOk([...found.values()].filter((file) => staysInTree(file.path)));
};

// A path the map joins to the worktree root and reads must name something inside it: git lists only such paths, and a listing that
// does not (an absolute path, a `..` part) is never trusted.
const staysInTree = (path: string): boolean => path !== "" && !path.startsWith("/") && !/^[A-Za-z]:/u.test(path) && !path.split(/[\\/]/u).some((part) => part === ".." || part === ".");

// Runs `task` over `items` with at most `limit` in flight; results keep the order of `items`.
export const mapLimit = async <T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> => {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		for (;;) {
			const index = next;
			next += 1;
			if (index >= items.length) return;
			results[index] = await task(items[index] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
};

// An error kept in a file's row is cut to this many characters (the same cut as a parse error).
const FILE_ERROR_MAX_CHARS = 500;
const fileErrorOf = (error: unknown): string => errorText(error).slice(0, FILE_ERROR_MAX_CHARS);

// Size and modification time of every listed file, looked at without following links: git lists a link as a path, and what it points
// to may be outside the tree. A listed file that is gone (tracked and deleted in the working tree, or removed between the listing and
// now) is left out: it does not exist for the map. A file the operating system refuses (access denied, locked, a loop) stays in the
// list with its error, so the update goes on with the other files.
export const scanFiles = async (runtime: MapRuntime, root: string, listed: readonly ListedFile[]): Promise<ScannedFile[]> => {
	// Whether a folder of the tree is a real folder all the way up from the root: a link among the folders above a file leads out of the tree.
	const plainFolders = new Map<string, Promise<boolean>>();
	const plainFolder = (folder: string): Promise<boolean> => {
		let known = plainFolders.get(folder);
		if (known === undefined) {
			known = folder === "" ? Promise.resolve(true) : (async () => {
				if (!(await plainFolder(folder.includes("/") ? folder.slice(0, folder.lastIndexOf("/")) : ""))) return false;
				return (await runtime.fs.lstat(joinPath(root, folder)))?.kind === "directory";
			})();
			plainFolders.set(folder, known);
		}
		return known;
	};
	const scanned = await mapLimit(listed, FILE_CONCURRENCY, async (file): Promise<ScannedFile | null> => {
		if (file.kind !== "file") return { path: file.path, kind: file.kind, size: 0, mtimeMs: 0 };
		try {
			if (!(await plainFolder(file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : ""))) return null;
			const entry = await runtime.fs.lstat(joinPath(root, file.path));
			if (entry === null) return null;
			if (entry.kind === "link") return { path: file.path, kind: "link", size: 0, mtimeMs: 0 };
			if (entry.kind !== "file") return null;
			return { path: file.path, kind: entry.size > MAX_TEXT_FILE_BYTES ? "large" : "file", size: entry.size, mtimeMs: entry.mtimeMs };
		} catch (error) {
			return { path: file.path, kind: "file", size: 0, mtimeMs: 0, error: fileErrorOf(error) };
		}
	});
	return scanned.filter((file): file is ScannedFile => file !== null);
};

// `binary` with an `error` is a file the map could not read: it is listed, without content, with the reason.
export type FileContent = { kind: "text"; hash: string; text: string } | { kind: "binary"; error?: string };

const decoder = new TextDecoder("utf-8");

// Reads a `file`-kind scanned file: binary when a NUL is in the first bytes, else its text and the sha256 of its bytes.
// Returns null when the file vanished or changed size while being read (the next update sees it again). A file that cannot be read
// (access denied, locked by another program) is returned with its error and never thrown: it must not stop the update.
export const readContent = async (runtime: MapRuntime, root: string, file: ScannedFile): Promise<FileContent | null> => {
	if (file.error !== undefined) return { kind: "binary", error: file.error };
	let bytes: Uint8Array;
	try {
		bytes = await runtime.fs.readRange(joinPath(root, file.path), 0, file.size + 1);
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "EISDIR")) return null;
		return { kind: "binary", error: fileErrorOf(error) };
	}
	// A file that grew since it was stat-ed would store a hash that does not match its stat: skip it, the next scan reads it whole.
	if (bytes.length !== file.size) return null;
	if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) return { kind: "binary" };
	return { kind: "text", hash: createHash("sha256").update(bytes).digest("hex"), text: decoder.decode(bytes) };
};

export type StoredFile = {
	id: number;
	path: string;
	kind: FileKind;
	language: string | null;
	size: number;
	mtimeMs: number;
	indexedMs: number;
	hash: string | null;
	parsedWith: string | null;
};

export type TreeDiff = {
	// Not in the map yet.
	added: ScannedFile[];
	// In the map, and its size or time differs, it is within the racy window, or the parser changed: read it to know.
	maybeChanged: ScannedFile[];
	// In the map, no longer in the tree.
	deleted: StoredFile[];
};

const sameClass = (stored: FileKind, scanned: ScannedFile["kind"]): boolean => (scanned === "file" ? stored === "text" || stored === "binary" : stored === scanned);

// The working tree against the stored rows, by size and modification time (spec: "Freshness"); the content is read only for what
// differs. A file whose parser changed counts as maybe-changed so it is parsed again.
export const diffTree = (scanned: readonly ScannedFile[], stored: ReadonlyMap<string, StoredFile>, parser: LanguageParser): TreeDiff => {
	const seen = new Set<string>();
	const added: ScannedFile[] = [];
	const maybeChanged: ScannedFile[] = [];
	for (const file of scanned) {
		seen.add(file.path);
		const row = stored.get(file.path);
		if (row === undefined) {
			added.push(file);
			continue;
		}
		const language = detectLanguage(file.path);
		const reparse = row.kind === "text" && language !== null && parser.supports(language) && row.parsedWith !== parser.version;
		const racy = (row.kind === "text" || row.kind === "binary") && row.mtimeMs >= row.indexedMs - RACY_WINDOW_MS;
		if (file.error !== undefined || !sameClass(row.kind, file.kind) || row.size !== file.size || row.mtimeMs !== file.mtimeMs || racy || reparse) maybeChanged.push(file);
	}
	return { added, maybeChanged, deleted: [...stored.values()].filter((row) => !seen.has(row.path)) };
};

export const isStale = (diff: TreeDiff): boolean => diff.added.length > 0 || diff.maybeChanged.length > 0 || diff.deleted.length > 0;
