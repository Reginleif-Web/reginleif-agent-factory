import { open, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mergeErasures, parseListedErasures, type ListedErasure } from "./erase-list.ts";

// history.md "Emergency erase": the erasure file. An erasure must be durable outside the database at the moment it commits, or a
// restore from a backup older than it (with the live database lost) brings the erased text back: no backup manifest and no database
// names an id erased after the newest backup. The API writes the erased ids, reasons and who erased (never the text) here before it
// reports the erasure done, and the restore (deploy/backup/restore-check.ts, collectErasures) unites this file with its other sources.
//
// Where: in the backups directory, the one `backup.ts --target` writes to. The API is a process on the host (deployment.md "Starting
// the API"), the backups directory is a host path, so the API reaches it with no mount and no copy; AF_BACKUPS_DIR tells it which.
//
// How: the whole file is rewritten (it holds ids, so it is small): the new content goes to `<file>.new`, is fsynced, and replaces the
// file by rename, so a reader (a restore) never sees a half-written list and a crash leaves either the old or the new file whole.
// `<file>.new` has one fixed name and is truncated by the next write, so no file is ever deleted here. The directory is fsynced too
// where the platform allows it (Windows cannot open a directory; there the rename itself is the commit point).
export const ERASURE_FILE_NAME = "af-erasures.json";

export const erasureFileIn = (backupsDir: string): string => join(backupsDir, ERASURE_FILE_NAME);

const absent = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

// The list in the file; undefined when the file does not exist. Anything else that is not a whole, well-formed list (unreadable,
// not JSON, a bad entry) throws: a list that cannot be read is never "empty" (a restore stops on it, the writer refuses to replace it).
export const readErasureFile = async (path: string): Promise<ListedErasure[] | undefined> => {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (absent(error)) return undefined;
		throw new Error(`the erasure file ${path} cannot be read (${error instanceof Error ? error.message : String(error)})`);
	}
	try {
		return parseListedErasures(JSON.parse(text));
	} catch (error) {
		throw new Error(`the erasure file ${path} is not a well-formed list (${error instanceof Error ? error.message : String(error)})`);
	}
};

const keyOf = (entry: ListedErasure): string => `${entry.targetTable}|${entry.targetId}`;

const syncDirectory = async (directory: string): Promise<void> => {
	let handle;
	try {
		handle = await open(directory, "r");
	} catch {
		return; // a platform that cannot open a directory (Windows)
	}
	try {
		await handle.sync();
	} catch {
		// some filesystems refuse fsync on a directory; the rename has happened either way
	} finally {
		await handle.close();
	}
};

const write = async (path: string, entries: readonly ListedErasure[]): Promise<void> => {
	const existing = (await readErasureFile(path)) ?? [];
	const known = new Set(existing.map(keyOf));
	if (entries.length > 0 && entries.every((entry) => known.has(keyOf(entry)))) return;
	const merged = mergeErasures(existing, entries);
	const next = `${path}.new`;
	const handle = await open(next, "w");
	try {
		await handle.writeFile(`${JSON.stringify(merged, null, 1)}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(next, path);
	await syncDirectory(dirname(path));
	// Proof, not hope: the file as a reader sees it now holds every entry.
	const written = new Set(((await readErasureFile(path)) ?? []).map(keyOf));
	for (const entry of entries) if (!written.has(keyOf(entry))) throw new Error(`the erasure file ${path} does not hold ${keyOf(entry)} after the write`);
};

// One write at a time per file in this process (the API is the only writer): two erasures at once cannot overwrite each other.
const queues = new Map<string, Promise<void>>();

// Adds the entries to the file, durably (see above); an entry already in the file is left as it is. Rejects when the file cannot be
// written or read back, or when the existing file is not a whole list (it is never replaced, so a damaged list is not lost).
export const recordErasures = (path: string, entries: readonly ListedErasure[]): Promise<void> => {
	const run = (queues.get(path) ?? Promise.resolve()).catch(() => {}).then(() => write(path, entries));
	queues.set(path, run);
	return run;
};
