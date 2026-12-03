import type { FileSystem } from "./file-system.js";
import type { Messages } from "./messages.js";
import type { Result } from "./result.js";

import { atomicWrite, joinPath } from "./file-system.js";
import { err, errorText, ok } from "./result.js";

// The data folder of raf is `~/.raf`. Before `raf install` has moved it, a machine has only the old `~/.agent-rig`;
// while only the old folder exists, both names mean the same data: raf reads and writes the old folder.
export const DATA_DIRECTORY_NAME = ".raf";
export const LEGACY_DATA_DIRECTORY_NAME = ".agent-rig";
// The copy is built here and renamed to `~/.raf` only after it is verified, so `~/.raf` exists only when it is complete.
export const STAGING_DIRECTORY_NAME = ".raf.moving";

const LOCK_FILE = "rig.lock";
const EXEC_DIRECTORY = "exec";
const EXEC_END_FILE = "exit.json";
// A copy chunk: whole files of a clone fit, and a large one never sits in memory at once.
const CHUNK_BYTES = 4 * 1024 * 1024;
// Passes of copy-and-verify: a file that changed while it was copied (a running writer) is copied again.
const MOVE_PASSES = 3;

export const dataRootOf = (home: string): string => joinPath(home, DATA_DIRECTORY_NAME);
export const legacyDataRootOf = (home: string): string => joinPath(home, LEGACY_DATA_DIRECTORY_NAME);
const stagingRootOf = (home: string): string => joinPath(home, STAGING_DIRECTORY_NAME);

// The folder this run uses: `~/.raf` when it exists, else the old folder when only that exists, else `~/.raf` (a fresh machine).
export const resolveDataRoot = async (fs: Pick<FileSystem, "modifiedAt">, home: string): Promise<string> => {
	if (await fs.modifiedAt(dataRootOf(home)) !== null) return dataRootOf(home);
	if (await fs.modifiedAt(legacyDataRootOf(home)) !== null) return legacyDataRootOf(home);
	return dataRootOf(home);
};

export type DataMove = { moved: boolean; root: string; files: number };

class Mismatch extends Error {
	constructor(readonly path: string) { super(path); }
}

type Entry = { relative: string; absolute: string };

// Every file to move, as relative paths. Left behind: the lock of the running command and exec runs that have not
// ended (their runner still writes to the old folder; raf finds them there).
const listFiles = async (fs: FileSystem, root: string): Promise<Entry[]> => {
	const found: Entry[] = [];
	const walk = async (relative: string): Promise<void> => {
		const directory = relative === "" ? root : joinPath(root, relative);
		for (const entry of await fs.listDirectory(directory)) {
			const next = relative === "" ? entry.name : `${relative}/${entry.name}`;
			if (relative === "" && entry.name === LOCK_FILE) continue;
			if (relative === EXEC_DIRECTORY && entry.directory && await fs.stat(joinPath(root, next, EXEC_END_FILE)) === null) continue;
			if (entry.directory) await walk(next);
			else found.push({ relative: next, absolute: joinPath(root, next) });
		}
	};
	await walk("");
	return found;
};

const sameBytes = async (fs: FileSystem, source: string, target: string): Promise<boolean> => {
	const left = await fs.stat(source);
	const right = await fs.stat(target);
	if (left === null) return true;
	if (right === null || left.size !== right.size) return false;
	for (let start = 0; start < left.size; start += CHUNK_BYTES) {
		const a = await fs.readRange(source, start, CHUNK_BYTES);
		const b = await fs.readRange(target, start, CHUNK_BYTES);
		if (a.length !== b.length || !a.every((byte, index) => byte === b[index])) return false;
	}
	return true;
};

// The note `raf install` leaves in `~/.raf` about the move: it is how a later run, and the rollback, know that this `~/.raf`
// came from the old folder, whether the old folder was already replaced by a link, and what `~/.raf` held at the end.
export const MARKER_FILE = "migration.json";
export type MigrationMarker = {
	version: 1;
	movedAt: string;
	// Set once the old folder was renamed to `backup` and `~/.agent-rig` became a link to `~/.raf`.
	bridge: { backup: string; at: string } | null;
	// Every file of `~/.raf` (relative path) with its size and modification time when the migration ended; null until then.
	snapshot: Record<string, { size: number; mtimeMs: number }> | null;
};

const isRecordValue = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const readMarker = async (fs: FileSystem, root: string): Promise<MigrationMarker | null> => {
	let value: unknown;
	try {
		value = JSON.parse(await fs.readText(joinPath(root, MARKER_FILE)));
	} catch {
		return null;
	}
	if (!isRecordValue(value) || value.version !== 1 || typeof value.movedAt !== "string") return null;
	const bridge = value.bridge;
	if (!(bridge === null || (isRecordValue(bridge) && typeof bridge.backup === "string" && typeof bridge.at === "string"))) return null;
	const snapshot = value.snapshot;
	if (!(snapshot === null || (isRecordValue(snapshot) && Object.values(snapshot).every((entry) => isRecordValue(entry) && typeof entry.size === "number" && typeof entry.mtimeMs === "number")))) return null;
	return { version: 1, movedAt: value.movedAt, bridge: bridge === null ? null : { backup: String(bridge.backup), at: String(bridge.at) }, snapshot: snapshot === null ? null : snapshot as MigrationMarker["snapshot"] };
};

export const writeMarker = async (fs: FileSystem, root: string, marker: MigrationMarker, messages: Messages): Promise<Result<void>> =>
	atomicWrite(fs, joinPath(root, MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`, messages);

// Every file under `root` as a relative path; `skip` names a relative path that is left out (files and folders alike).
export const listAllFiles = async (fs: FileSystem, root: string, skip: (relative: string) => boolean = () => false): Promise<string[]> => {
	const found: string[] = [];
	const walk = async (relative: string): Promise<void> => {
		for (const entry of await fs.listDirectory(relative === "" ? root : joinPath(root, relative))) {
			const next = relative === "" ? entry.name : `${relative}/${entry.name}`;
			if (skip(next)) continue;
			if (entry.directory) await walk(next);
			else found.push(next);
		}
	};
	await walk("");
	return found;
};

export const copyFile = async (fs: FileSystem, source: string, target: string): Promise<void> => {
	const info = await fs.stat(source);
	if (info === null) return;
	await fs.ensureDirectory(target.slice(0, target.lastIndexOf("/")));
	await fs.writeBytes(target, new Uint8Array());
	for (let start = 0; start < info.size; start += CHUNK_BYTES) {
		await fs.appendBytes(target, await fs.readRange(source, start, CHUNK_BYTES));
	}
};

// Moves `~/.agent-rig` to `~/.raf` once: copy into the staging folder, verify every file byte for byte, rename the
// staging folder to `~/.raf`. The old folder is never changed or deleted; it stays as the backup. Nothing to do when
// `~/.raf` exists (a second run, or a fresh machine) or when there is no old folder. A run interrupted at any point
// leaves `~/.raf` absent, so the next run resumes from the staging folder (files already equal are kept). The staging
// folder also gets the migration note (MARKER_FILE) before the rename, so `~/.raf` never exists without it. Replacing the
// old folder by a link to `~/.raf` is a separate step (migration.ts), not part of the move.
export const moveDataHome = async (fs: FileSystem, home: string, messages: Messages, now: () => string = () => new Date().toISOString()): Promise<Result<DataMove>> => {
	const target = dataRootOf(home);
	const legacy = legacyDataRootOf(home);
	if (await fs.modifiedAt(target) !== null) return ok({ moved: false, root: target, files: 0 });
	if (await fs.modifiedAt(legacy) === null) return ok({ moved: false, root: target, files: 0 });
	const staging = stagingRootOf(home);
	try {
		await fs.ensureDirectory(staging);
		let verified = 0;
		for (let pass = 1; pass <= MOVE_PASSES; pass += 1) {
			const files = await listFiles(fs, legacy);
			for (const file of files) {
				const copy = joinPath(staging, file.relative);
				if (!await sameBytes(fs, file.absolute, copy)) await copyFile(fs, file.absolute, copy);
			}
			try {
				for (const file of await listFiles(fs, legacy)) {
					if (!await sameBytes(fs, file.absolute, joinPath(staging, file.relative))) throw new Mismatch(file.absolute);
				}
				verified = (await listFiles(fs, legacy)).length;
				break;
			} catch (error) {
				if (!(error instanceof Mismatch) || pass === MOVE_PASSES) throw error;
			}
		}
		const marked = await writeMarker(fs, staging, { version: 1, movedAt: now(), bridge: null, snapshot: null }, messages);
		if (!marked.ok) throw new Error(marked.error);
		await fs.rename(staging, target);
		return ok({ moved: true, root: target, files: verified });
	} catch (error) {
		return err(error instanceof Mismatch ? messages.dataMove.mismatch(error.path) : messages.dataMove.failed(errorText(error)));
	}
};
