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

// The folder this run uses; every file has exactly one live home at any moment. `~/.raf` when it exists, except while the
// bridge is pending: `~/.raf` is a complete copy made by the move (it has the migration note without a bridge) but
// `~/.agent-rig` is still a real folder, the old programs keep writing there, and the copy goes stale. Until the bridge is
// complete (the old folder renamed, `~/.agent-rig` a link to `~/.raf`) the live home stays `~/.agent-rig`, so no writer
// splits the data between the two folders. Else the old folder when only that exists, else `~/.raf` (a fresh machine).
export const resolveDataRoot = async (fs: Pick<FileSystem, "modifiedAt" | "readText" | "stat" | "linkTarget">, home: string): Promise<string> => {
	const raf = dataRootOf(home);
	const legacy = legacyDataRootOf(home);
	if (await fs.modifiedAt(raf) === null) return await fs.modifiedAt(legacy) !== null ? legacy : raf;
	if (await fs.linkTarget(legacy) !== null || await fs.modifiedAt(legacy) === null || await fs.stat(legacy) !== null) return raf;
	const marker = await readMarker(fs, raf);
	return marker !== null && marker.bridge === null ? legacy : raf;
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

export const sameBytes = async (fs: FileSystem, source: string, target: string): Promise<boolean> => {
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
type FileStamp = { size: number; mtimeMs: number };

export type MigrationMarker = {
	version: 1;
	movedAt: string;
	// Set once the old folder was renamed to `backup` and `~/.agent-rig` became a link to `~/.raf`.
	bridge: { backup: string; at: string } | null;
	// Every file of `~/.raf` (relative path) with its size and modification time when the migration ended; null until then.
	snapshot: Record<string, FileStamp> | null;
	// What the copy took from the old folder, per relative path: the old file's size and time when the copy was verified (`source`)
	// and the copy's own (`copy`). The bridge compares both sides with it to tell which side changed since; null for a marker
	// written before this record existed (then every file present on both sides that differs is a conflict).
	copied: Record<string, { source: FileStamp; copy: FileStamp }> | null;
	// The hash of each file outside the data folder (key of `externalTargets`, null when missing) as the migration left it; the
	// rollback restores a file only while it still has this content. null until the install has written them.
	written: Record<string, string | null> | null;
};

const isRecordValue = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStamp = (value: unknown): value is FileStamp => isRecordValue(value) && typeof value.size === "number" && typeof value.mtimeMs === "number";

export const readMarker = async (fs: Pick<FileSystem, "readText">, root: string): Promise<MigrationMarker | null> => {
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
	if (!(snapshot === null || (isRecordValue(snapshot) && Object.values(snapshot).every(isStamp)))) return null;
	const copied = value.copied ?? null;
	if (!(copied === null || (isRecordValue(copied) && Object.values(copied).every((entry) => isRecordValue(entry) && isStamp(entry.source) && isStamp(entry.copy))))) return null;
	const written = value.written ?? null;
	if (!(written === null || (isRecordValue(written) && Object.values(written).every((entry) => entry === null || typeof entry === "string")))) return null;
	return {
		version: 1,
		movedAt: value.movedAt,
		bridge: bridge === null ? null : { backup: String(bridge.backup), at: String(bridge.at) },
		snapshot: snapshot === null ? null : snapshot as MigrationMarker["snapshot"],
		copied: copied === null ? null : copied as MigrationMarker["copied"],
		written: written === null ? null : written as MigrationMarker["written"],
	};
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
		let copied: NonNullable<MigrationMarker["copied"]> = {};
		for (let pass = 1; pass <= MOVE_PASSES; pass += 1) {
			const files = await listFiles(fs, legacy);
			for (const file of files) {
				const copy = joinPath(staging, file.relative);
				if (!await sameBytes(fs, file.absolute, copy)) await copyFile(fs, file.absolute, copy);
			}
			try {
				copied = {};
				for (const file of await listFiles(fs, legacy)) {
					const copy = joinPath(staging, file.relative);
					// The source is stamped before its bytes are compared: a write after the stamp shows as a later time, never as "unchanged".
					const source = await fs.stat(file.absolute);
					if (!await sameBytes(fs, file.absolute, copy)) throw new Mismatch(file.absolute);
					const copyStamp = await fs.stat(copy);
					if (source !== null && copyStamp !== null) copied[file.relative] = { source: { size: source.size, mtimeMs: source.mtimeMs }, copy: { size: copyStamp.size, mtimeMs: copyStamp.mtimeMs } };
				}
				verified = (await listFiles(fs, legacy)).length;
				break;
			} catch (error) {
				if (!(error instanceof Mismatch) || pass === MOVE_PASSES) throw error;
			}
		}
		const marked = await writeMarker(fs, staging, { version: 1, movedAt: now(), bridge: null, snapshot: null, copied, written: null }, messages);
		if (!marked.ok) throw new Error(marked.error);
		await fs.rename(staging, target);
		return ok({ moved: true, root: target, files: verified });
	} catch (error) {
		return err(error instanceof Mismatch ? messages.dataMove.mismatch(error.path) : messages.dataMove.failed(errorText(error)));
	}
};
