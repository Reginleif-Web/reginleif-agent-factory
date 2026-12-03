import type { FileSystem } from "./file-system.js";
import type { Messages } from "./messages.js";
import type { MigrationMarker } from "./data-home.js";
import type { Platform } from "./feature.js";
import type { Result } from "./result.js";

import { hashText } from "./content-hash.js";
import { copyFile, dataRootOf, legacyDataRootOf, listAllFiles, MARKER_FILE, readMarker, sameBytes, writeMarker } from "./data-home.js";
import { atomicWrite, joinPath, toSlashPath } from "./file-system.js";
import { err, errorText, ok } from "./result.js";

// The switch of a station from the installed Rig (`~/.agent-rig`) to raf (`~/.raf`), see
// docs/superpowers/specs/raf-migration-design.md. data-home.ts copies the folder; this file does what comes around it:
// the backup of the files outside the data folder, the rename of the old folder plus the link that takes its place
// (so running sessions, hooks and the hub that still write to `~/.agent-rig` write into `~/.raf`), the record of what
// `~/.raf` held at the end, and the rollback.

// The old folder, renamed. It stays until the owner deletes it.
export const BACKUP_DIRECTORY_NAME = ".agent-rig.pre-raf";
const EXTERNAL_DIRECTORY = "pre-raf-external";
const EXTERNAL_MANIFEST = "manifest.json";
const LOCK_FILE = "rig.lock";
// A folder with a file held open by a running program cannot be renamed on Windows; the program usually lets go within moments.
const RENAME_ATTEMPTS = 5;
const RENAME_PAUSE_MS = 300;

export type MigrationPorts = {
	fs: FileSystem;
	home: string;
	platform: Platform;
	sleep(milliseconds: number): Promise<void>;
	now(): string;
	messages: Messages;
};

// fresh: neither folder. legacy-only: only the old folder (not migrated yet). raf-only: only `~/.raf`.
// bridged: `~/.agent-rig` is a link to `~/.raf` (done). bridge-pending: `~/.raf` was made by the move but the old folder
// is still a real folder (the rename was not possible yet); until the bridge is complete `~/.agent-rig` stays the folder in use
// (resolveDataRoot). link-pending: the old folder was renamed but the link is missing, or the link exists and the end of the
// bridge (the carry-over, the note) was not recorded. mismatch: both exist and are not the pair above; nothing is safe to do.
export type Layout = "fresh" | "legacy-only" | "raf-only" | "bridged" | "bridge-pending" | "link-pending" | "mismatch";

export const backupRootOf = (home: string): string => joinPath(home, BACKUP_DIRECTORY_NAME);
export const externalBackupOf = (legacyOrBackup: string): string => joinPath(legacyOrBackup, EXTERNAL_DIRECTORY);

const normalizeLocation = (path: string, platform: Platform): string => {
	const text = toSlashPath(path).replace(/^\/\/\?\//, "").replace(/\/+$/, "");
	return platform === "windows" ? text.toLowerCase() : text;
};

export const sameLocation = (left: string, right: string, platform: Platform): boolean => normalizeLocation(left, platform) === normalizeLocation(right, platform);

export const detectLayout = async (ports: Pick<MigrationPorts, "fs" | "home" | "platform">): Promise<Layout> => {
	const { fs, home, platform } = ports;
	const raf = dataRootOf(home);
	const legacy = legacyDataRootOf(home);
	const rafExists = await fs.modifiedAt(raf) !== null;
	const link = await fs.linkTarget(legacy);
	if (link !== null) {
		if (!rafExists || !sameLocation(link, raf, platform)) return "mismatch";
		const linked = await readMarker(fs, raf);
		return linked !== null && linked.bridge === null && await fs.modifiedAt(backupRootOf(home)) !== null ? "link-pending" : "bridged";
	}
	const legacyExists = await fs.modifiedAt(legacy) !== null;
	if (!legacyExists) {
		if (!rafExists) return "fresh";
		const marker = await readMarker(fs, raf);
		return marker !== null && marker.bridge === null && await fs.modifiedAt(backupRootOf(home)) !== null ? "link-pending" : "raf-only";
	}
	// A plain file in the place of the folder is not something to move or replace.
	if (await fs.stat(legacy) !== null) return "mismatch";
	if (!rafExists) return "legacy-only";
	const marker = await readMarker(fs, raf);
	return marker !== null && marker.bridge === null ? "bridge-pending" : "mismatch";
};

// Layouts in which this run still has to change the old folder or `~/.raf`.
export const isMigrating = (layout: Layout): boolean => layout === "legacy-only" || layout === "bridge-pending" || layout === "link-pending";

export type Blocker = { code: string; message: string };

// What stops the migration from being done safely; empty means it can go on.
export const migrationBlockers = async (ports: Pick<MigrationPorts, "fs" | "home" | "platform" | "messages">, layout: Layout): Promise<Blocker[]> => {
	const { fs, home, messages } = ports;
	const blockers: Blocker[] = [];
	if (layout === "mismatch") {
		const legacy = legacyDataRootOf(home);
		blockers.push({ code: "mismatch", message: await fs.stat(legacy) !== null ? messages.migration.legacyNotFolder(legacy) : messages.migration.mismatch() });
	}
	const backup = backupRootOf(home);
	if ((layout === "legacy-only" || layout === "bridge-pending") && await fs.modifiedAt(backup) !== null) {
		blockers.push({ code: "backup-taken", message: messages.migration.backupTaken(backup) });
	}
	return blockers;
};

// ---- files outside the data folder -------------------------------------------------------------------------------

type ExternalEntry = { key: string; path: string; existed: boolean };

// What the install rewrites outside `~/.raf` and what the rollback restores: the Claude and Codex settings and rule files,
// the plugin marketplace list the claude CLI keeps, and the commands.
export const externalTargets = (home: string, platform: Platform): Array<{ key: string; path: string }> => {
	const bin = joinPath(home, ".local", "bin");
	const shims = ["raf", "rig"].flatMap((name) => platform === "windows"
		? [{ key: `shim-${name}`, path: joinPath(bin, name) }, { key: `shim-${name}-cmd`, path: joinPath(bin, `${name}.cmd`) }]
		: [{ key: `shim-${name}`, path: joinPath(bin, name) }]);
	return [
		{ key: "claude-settings", path: joinPath(home, ".claude", "settings.json") },
		{ key: "claude-rules", path: joinPath(home, ".claude", "CLAUDE.md") },
		{ key: "codex-rules", path: joinPath(home, ".codex", "AGENTS.md") },
		{ key: "known-marketplaces", path: joinPath(home, ".claude", "plugins", "known_marketplaces.json") },
		...shims,
	];
};

const isMissing = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

// Copies the files of externalTargets into `directory` before the first change, once: a manifest that is already there
// means a first run took the backup, and that earlier state is the one a rollback must return to. The manifest is written
// last, so a run killed halfway is redone from the start.
export const backupExternal = async (ports: MigrationPorts, directory: string): Promise<Result<string[]>> => {
	const { fs, messages } = ports;
	const manifestPath = joinPath(directory, EXTERNAL_MANIFEST);
	if (await fs.modifiedAt(manifestPath) !== null) return ok([]);
	const entries: ExternalEntry[] = [];
	const saved: string[] = [];
	for (const target of externalTargets(ports.home, ports.platform)) {
		let text: string | null = null;
		try {
			text = await fs.readText(target.path);
		} catch (error) {
			if (!isMissing(error)) return err(messages.migration.externalBackupFailed(target.path, errorText(error)));
		}
		if (text !== null) {
			const written = await atomicWrite(fs, joinPath(directory, "files", target.key), text, messages);
			if (!written.ok) return err(messages.migration.externalBackupFailed(target.path, written.error));
			saved.push(target.path);
		}
		entries.push({ key: target.key, path: target.path, existed: text !== null });
	}
	const manifest = await atomicWrite(fs, manifestPath, `${JSON.stringify(entries, null, 2)}\n`, messages);
	return manifest.ok ? ok(saved) : err(messages.migration.externalBackupFailed(manifestPath, manifest.error));
};

// The hash of what an outside file holds now; null when it does not exist.
const hashOutside = async (fs: FileSystem, path: string): Promise<string | null> => {
	try {
		return hashText(await fs.readText(path));
	} catch (error) {
		if (isMissing(error)) return null;
		throw error;
	}
};

// Called once the install has rewritten the outside files: records what each holds, so the rollback can tell a file the
// migration wrote from one the owner or Claude changed since. Recorded once: a rerun of a pending switch does not replace it
// (a file the rerun rewrote then reads as changed and is kept, which is the safe side).
export const recordExternalWrites = async (ports: MigrationPorts): Promise<Result<void>> => {
	const { fs, home, platform, messages } = ports;
	const raf = dataRootOf(home);
	const marker = await readMarker(fs, raf);
	if (marker === null || marker.written !== null) return ok(undefined);
	const written: Record<string, string | null> = {};
	try {
		for (const target of externalTargets(home, platform)) written[target.key] = await hashOutside(fs, target.path);
	} catch (error) {
		return err(messages.migration.externalBackupFailed(raf, errorText(error)));
	}
	return writeMarker(fs, raf, { ...marker, written }, messages);
};

type Restored = { touched: number; kept: string[] };

// Puts the backup of each outside file back and removes the ones that did not exist before, but only a file that still holds
// what the migration wrote (`written`): one the owner or Claude changed since is kept and reported, and the rest goes on.
// A file that already holds its original content is left alone, so a rollback stopped halfway can run again.
const restoreExternal = async (ports: MigrationPorts, directory: string, written: Record<string, string | null> | null): Promise<Result<Restored>> => {
	const { fs, messages } = ports;
	let entries: ExternalEntry[];
	try {
		const parsed: unknown = JSON.parse(await fs.readText(joinPath(directory, EXTERNAL_MANIFEST)));
		if (!Array.isArray(parsed)) throw new Error("manifest is not a list");
		entries = parsed as ExternalEntry[];
	} catch (error) {
		// No backup of the outside files was taken (an install from before it existed): nothing to restore.
		return isMissing(error) ? ok({ touched: 0, kept: [] }) : err(messages.migration.rollbackFailed(errorText(error)));
	}
	const restored: Restored = { touched: 0, kept: [] };
	for (const entry of entries) {
		try {
			const original = entry.existed ? await fs.readText(joinPath(directory, "files", entry.key)) : null;
			const current = await hashOutside(fs, entry.path);
			if (current === (original === null ? null : hashText(original))) continue;
			if (written === null || written[entry.key] === undefined || current !== written[entry.key]) {
				restored.kept.push(entry.path);
				continue;
			}
			if (original !== null) {
				const put = await atomicWrite(fs, entry.path, original, messages);
				if (!put.ok) return err(messages.migration.rollbackFailed(put.error));
			} else {
				await fs.remove(entry.path);
			}
			restored.touched += 1;
		} catch (error) {
			return err(messages.migration.rollbackFailed(errorText(error)));
		}
	}
	return ok(restored);
};

// ---- the old folder becomes a link ---------------------------------------------------------------------------------

// null when the folder was renamed, else the system's reason from the last attempt.
const renameWithRetry = async (ports: MigrationPorts, from: string, to: string): Promise<string | null> => {
	let failure = "";
	for (let attempt = 1; attempt <= RENAME_ATTEMPTS; attempt += 1) {
		try {
			await ports.fs.rename(from, to);
			return null;
		} catch (error) {
			failure = errorText(error);
			if (attempt < RENAME_ATTEMPTS) await ports.sleep(RENAME_PAUSE_MS);
		}
	}
	return failure;
};

// What the old folder holds that `~/.raf` must take over: every file whose old copy changed since the copy was verified (the
// note, `copied`, records its size and time on both sides), or that the copy never had (a new session record, an exec run that
// had not ended). The old folder is where the old programs write until the bridge is complete, so its change is the newer one
// and wins over the stale copy in `~/.raf`. A file that changed on both sides, with different bytes, is a conflict: it is not
// copied by anyone, and the caller stops. This only reads.
//
// The exception is the one list of files that programs only append to (relative to the data folder): both sides keep appending
// during a live migration (the old hub's and old commands' events go to the old folder, the install's own go to `~/.raf`), so
// both having changed is no conflict while the old file still starts with the bytes the copy took and so does `~/.raf`'s. Then
// the old side's tail (the bytes past the copied size) is merged in, BEFORE the appends `~/.raf` made on its own. Readers keep a
// byte offset into the file (the hub's `events.offset` counts the bytes of `events.jsonl` it has delivered). The old folder's
// offset file is carried as the newer side and counts bytes of the old file; with the old tail first, every byte up to the end
// of the old file sits where it did, so that offset stays right and the appends of `~/.raf` (which no reader has seen) follow
// it: no event is skipped or delivered twice. With the old tail after them, an offset that had passed the copied size would
// point into the middle of the `~/.raf` appends.
export const APPEND_ONLY_FILES: readonly string[] = ["events.jsonl", "update.log"];
const RANGE_CHUNK_BYTES = 4 * 1024 * 1024;

type CarryPlan = { copy: string[]; merge: Array<{ relative: string; prefix: number }>; conflicts: string[] };

const sameRange = async (fs: FileSystem, left: string, right: string, length: number): Promise<boolean> => {
	for (let start = 0; start < length; start += RANGE_CHUNK_BYTES) {
		const size = Math.min(RANGE_CHUNK_BYTES, length - start);
		const a = await fs.readRange(left, start, size);
		const b = await fs.readRange(right, start, size);
		if (a.length !== size || b.length !== size || !a.every((byte, index) => byte === b[index])) return false;
	}
	return true;
};

// "merge": both sides only appended to the copied bytes; "merged": `~/.raf` already holds all of the old file (a rerun after a
// kill); null: the prefix differs or a side got shorter, so the file was not only appended to.
const appendOnlyState = async (fs: FileSystem, source: string, target: string, prefix: number, sourceSize: number, targetSize: number): Promise<"merge" | "merged" | null> => {
	if (sourceSize < prefix || targetSize < prefix || !await sameRange(fs, source, target, prefix)) return null;
	return targetSize >= sourceSize && await sameRange(fs, source, target, sourceSize) ? "merged" : "merge";
};

const appendRange = async (fs: FileSystem, from: string, to: string, start: number, end: number): Promise<void> => {
	for (let at = start; at < end; at += RANGE_CHUNK_BYTES) await fs.appendBytes(to, await fs.readRange(from, at, Math.min(RANGE_CHUNK_BYTES, end - at)));
};

const MERGE_ATTEMPTS = 3;

// The merged file is built under a temporary name, flushed to disk and renamed over the `~/.raf` file. `~/.raf`'s size is read
// again before the rename and the build is redone when a writer appended meanwhile, so its appends are not replaced.
const mergeAppended = async (fs: FileSystem, from: string, to: string, relative: string, prefix: number): Promise<void> => {
	const source = joinPath(from, relative);
	const target = joinPath(to, relative);
	for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt += 1) {
		const sourceSize = (await fs.stat(source))?.size ?? 0;
		const targetSize = (await fs.stat(target))?.size ?? 0;
		const temporary = `${target}.tmp-${fs.uniqueSuffix()}`;
		try {
			await fs.writeBytes(temporary, new Uint8Array());
			await appendRange(fs, target, temporary, 0, prefix);
			await appendRange(fs, source, temporary, prefix, sourceSize);
			await appendRange(fs, target, temporary, prefix, targetSize);
			await fs.syncFile(temporary);
			if ((await fs.stat(target))?.size === targetSize) {
				await fs.rename(temporary, target);
				return;
			}
		} catch (error) {
			await fs.remove(temporary).catch(() => undefined);
			throw error;
		}
		await fs.remove(temporary).catch(() => undefined);
	}
	throw new Error(`${target} keeps growing while it is merged`);
};

const planCarry = async (fs: FileSystem, from: string, to: string, copied: MigrationMarker["copied"]): Promise<CarryPlan> => {
	const plan: CarryPlan = { copy: [], merge: [], conflicts: [] };
	for (const relative of await listAllFiles(fs, from, (path) => path === LOCK_FILE)) {
		const source = await fs.stat(joinPath(from, relative));
		if (source === null) continue;
		const base = copied?.[relative];
		if (base !== undefined && base.source.size === source.size && base.source.mtimeMs === source.mtimeMs) continue;
		const target = await fs.stat(joinPath(to, relative));
		if (target === null) {
			plan.copy.push(relative);
			continue;
		}
		const targetChanged = base === undefined || target.size !== base.copy.size || target.mtimeMs !== base.copy.mtimeMs;
		if (!targetChanged) {
			plan.copy.push(relative);
			continue;
		}
		const appended = APPEND_ONLY_FILES.includes(relative) && base !== undefined
			? await appendOnlyState(fs, joinPath(from, relative), joinPath(to, relative), base.copy.size, source.size, target.size)
			: null;
		if (appended === "merge") plan.merge.push({ relative, prefix: base?.copy.size ?? 0 });
		else if (appended === null && !await sameBytes(fs, joinPath(from, relative), joinPath(to, relative))) plan.conflicts.push(relative);
	}
	return plan;
};

// The file arrives whole or not at all: a run killed halfway leaves a temporary name, never a half-written `~/.raf` file that
// a rerun would read as changed on that side.
const carryFile = async (fs: FileSystem, from: string, to: string, relative: string): Promise<void> => {
	const temporary = `${joinPath(to, relative)}.tmp-${fs.uniqueSuffix()}`;
	try {
		await copyFile(fs, joinPath(from, relative), temporary);
		await fs.syncFile(temporary);
		await fs.rename(temporary, joinPath(to, relative));
	} catch (error) {
		await fs.remove(temporary).catch(() => undefined);
		throw error;
	}
};

const CONFLICT_EXAMPLES = 5;

export type BridgeOutcome =
	| { status: "none" }
	| { status: "already" }
	| { status: "bridged"; backup: string; carried: number; conflicts: string[] }
	| { status: "pending"; reason: string };

// The last step of the move: after `~/.raf` is complete and verified, the old folder is renamed to the backup name and a
// link takes its place, so a program that still writes to `~/.agent-rig` writes into `~/.raf`. The two calls follow each
// other with nothing between them. Before the rename the files are compared (planCarry): a file changed on both sides stops
// the step with nothing changed. A rename that fails (a file held open) is retried briefly; if it still fails nothing
// has changed, `~/.raf` stays complete, and the result is `pending` (a rerun does the step; `~/.agent-rig` stays the folder in
// use meanwhile). A link that cannot be made puts the old folder back. After the link the files the old programs changed since
// the copy are carried into `~/.raf`, then the end of the bridge is recorded. A rerun on a finished migration does nothing.
export const bridgeLegacyHome = async (ports: MigrationPorts): Promise<Result<BridgeOutcome>> => {
	const { fs, home, messages } = ports;
	const raf = dataRootOf(home);
	const legacy = legacyDataRootOf(home);
	const backup = backupRootOf(home);
	const layout = await detectLayout(ports);
	if (layout === "bridged") return ok({ status: "already" });
	if (layout === "mismatch") return err((await migrationBlockers(ports, layout))[0]?.message ?? messages.migration.mismatch());
	if (layout !== "bridge-pending" && layout !== "link-pending") return ok({ status: "none" });
	const copied = (await readMarker(fs, raf))?.copied ?? null;
	if (layout === "bridge-pending") {
		if (await fs.modifiedAt(backup) !== null) return err(messages.migration.backupTaken(backup));
		const before = await planCarry(fs, legacy, raf, copied);
		if (before.conflicts.length > 0) return err(messages.migration.bridgeConflict(before.conflicts.length, before.conflicts.slice(0, CONFLICT_EXAMPLES).join(", ")));
		const failure = await renameWithRetry(ports, legacy, backup);
		if (failure !== null) return ok({ status: "pending", reason: messages.migration.bridgePending(failure) });
	}
	// A link that exists already (a run killed after the link, before the end of the bridge was recorded) is kept.
	if (await fs.linkTarget(legacy) === null) {
		try {
			await fs.linkDirectory(raf, legacy);
		} catch (error) {
			try {
				await fs.rename(backup, legacy);
			} catch (restore) {
				return err(messages.migration.bridgeBroken(legacy, backup, `${errorText(error)}; ${errorText(restore)}`));
			}
			return err(messages.migration.bridgeLinkFailed(errorText(error)));
		}
	}
	const late = await planCarry(fs, backup, raf, copied);
	for (const relative of late.copy) await carryFile(fs, backup, raf, relative);
	for (const merge of late.merge) await mergeAppended(fs, backup, raf, merge.relative, merge.prefix);
	const marker = await readMarker(fs, raf);
	if (marker !== null) {
		const written = await writeMarker(fs, raf, { ...marker, bridge: { backup, at: ports.now() } }, messages);
		if (!written.ok) return written;
	}
	return ok({ status: "bridged", backup, carried: late.copy.length + late.merge.length, conflicts: late.conflicts });
};

// ---- what `~/.raf` held at the end ----------------------------------------------------------------------------------

type Snapshot = NonNullable<MigrationMarker["snapshot"]>;

// Left out of the record: the lock (it comes and goes), the marker itself, and half-written temporary files.
const isTransient = (relative: string): boolean => relative === LOCK_FILE || relative === MARKER_FILE || relative.includes(".tmp-") || relative.endsWith(".tmp");

const takeSnapshot = async (fs: FileSystem, root: string): Promise<Snapshot> => {
	const snapshot: Snapshot = {};
	for (const relative of await listAllFiles(fs, root)) {
		if (isTransient(relative)) continue;
		const info = await fs.stat(joinPath(root, relative));
		if (info !== null) snapshot[relative] = { size: info.size, mtimeMs: info.mtimeMs };
	}
	return snapshot;
};

// Called once the migration has ended: from here on any file that is new or different in `~/.raf` is data the rollback must not throw away.
export const recordSnapshot = async (ports: MigrationPorts): Promise<Result<void>> => {
	const raf = dataRootOf(ports.home);
	const marker = await readMarker(ports.fs, raf);
	if (marker === null) return ok(undefined);
	return writeMarker(ports.fs, raf, { ...marker, snapshot: await takeSnapshot(ports.fs, raf) }, ports.messages);
};

const changedSince = async (fs: FileSystem, root: string, snapshot: Snapshot): Promise<string[]> => {
	const now = await takeSnapshot(fs, root);
	const changed: string[] = [];
	for (const [relative, entry] of Object.entries(now)) {
		const before = snapshot[relative];
		if (before === undefined || before.size !== entry.size || before.mtimeMs !== entry.mtimeMs) changed.push(relative);
	}
	return changed;
};

// ---- rollback -------------------------------------------------------------------------------------------------------

// keptFiles: outside files left as they are because they changed after the migration (see restoreExternal).
export type RollbackOutcome = { restoredFiles: number; keptFiles: string[]; unlinked: boolean; backup: string | null };

// Returns the data folder to the old folder, with `~/.raf` still in place (the caller removes it after releasing the lock
// that lives in it). It refuses, changing nothing, when `~/.raf` holds anything the migration did not leave there.
// Order: check, remove the link, put the backup back (relinking if that fails), restore the files outside the data folder.
export const rollbackMigration = async (ports: MigrationPorts): Promise<Result<RollbackOutcome>> => {
	const { fs, home, messages } = ports;
	const raf = dataRootOf(home);
	const legacy = legacyDataRootOf(home);
	const marker = await readMarker(fs, raf);
	if (marker === null) return err(messages.migration.noMigration());
	if (marker.snapshot === null) return err(messages.migration.notFinished());
	const changed = await changedSince(fs, raf, marker.snapshot);
	if (changed.length > 0) return err(messages.migration.rollbackRefused(changed.length, changed[0] ?? ""));
	const layout = await detectLayout(ports);
	let unlinked = false;
	let backup: string | null = null;
	if (layout === "bridged" || layout === "link-pending") {
		backup = marker.bridge?.backup ?? backupRootOf(home);
		if (await fs.modifiedAt(backup) === null) return err(messages.migration.backupMissing(backup));
		const linked = await fs.linkTarget(legacy) !== null;
		if (linked) {
			try {
				await fs.removeLink(legacy);
			} catch (error) {
				return err(messages.migration.rollbackFailed(errorText(error)));
			}
		}
		const failure = await renameWithRetry(ports, backup, legacy);
		if (failure !== null) {
			if (linked) await fs.linkDirectory(raf, legacy).catch(() => undefined);
			return err(messages.migration.rollbackFailed(failure));
		}
		unlinked = linked;
	} else if (layout === "mismatch" && marker.bridge !== null && await fs.modifiedAt(legacy) !== null && await fs.modifiedAt(marker.bridge.backup) === null) {
		// An earlier rollback already put the old folder back and stopped while restoring the outside files: go on from there.
		backup = marker.bridge.backup;
	} else if (layout !== "bridge-pending") {
		return err(messages.migration.rollbackFailed(messages.migration.mismatch()));
	}
	const restored = await restoreExternal(ports, externalBackupOf(legacy), marker.written);
	if (!restored.ok) return restored;
	return ok({ restoredFiles: restored.value.touched, keptFiles: restored.value.kept, unlinked, backup });
};
