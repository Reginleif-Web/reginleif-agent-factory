import type { FileSystem } from "./file-system.js";
import type { Messages } from "./messages.js";
import type { MigrationMarker } from "./data-home.js";
import type { Platform } from "./feature.js";
import type { Result } from "./result.js";

import { copyFile, dataRootOf, legacyDataRootOf, listAllFiles, MARKER_FILE, readMarker, writeMarker } from "./data-home.js";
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
// is still a real folder (the rename was not possible yet). link-pending: the old folder was renamed but the link is missing.
// mismatch: both exist and are not the pair above; nothing is safe to do.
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
	if (link !== null) return rafExists && sameLocation(link, raf, platform) ? "bridged" : "mismatch";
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

// Puts every file of the backup back and removes the ones that did not exist before. Returns how many files it wrote or removed.
const restoreExternal = async (ports: MigrationPorts, directory: string): Promise<Result<number>> => {
	const { fs, messages } = ports;
	let entries: ExternalEntry[];
	try {
		const parsed: unknown = JSON.parse(await fs.readText(joinPath(directory, EXTERNAL_MANIFEST)));
		if (!Array.isArray(parsed)) throw new Error("manifest is not a list");
		entries = parsed as ExternalEntry[];
	} catch (error) {
		// No backup of the outside files was taken (an install from before it existed): nothing to restore.
		return isMissing(error) ? ok(0) : err(messages.migration.rollbackFailed(errorText(error)));
	}
	let touched = 0;
	for (const entry of entries) {
		try {
			if (entry.existed) {
				const written = await atomicWrite(fs, entry.path, await fs.readText(joinPath(directory, "files", entry.key)), messages);
				if (!written.ok) return err(messages.migration.rollbackFailed(written.error));
				touched += 1;
			} else if (await fs.stat(entry.path) !== null) {
				await fs.remove(entry.path);
				touched += 1;
			}
		} catch (error) {
			return err(messages.migration.rollbackFailed(errorText(error)));
		}
	}
	return ok(touched);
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

// Files the old folder got after the copy was verified (a new session record, an exec run that had not ended) are
// copied to `~/.raf`; a file `~/.raf` already has is never overwritten.
const carryMissing = async (fs: FileSystem, from: string, to: string): Promise<number> => {
	let carried = 0;
	for (const relative of await listAllFiles(fs, from, (path) => path === LOCK_FILE)) {
		const target = joinPath(to, relative);
		if (await fs.stat(target) !== null) continue;
		await copyFile(fs, joinPath(from, relative), target);
		carried += 1;
	}
	return carried;
};

export type BridgeOutcome =
	| { status: "none" }
	| { status: "already" }
	| { status: "bridged"; backup: string; carried: number }
	| { status: "pending"; reason: string };

// The last step of the move: after `~/.raf` is complete and verified, the old folder is renamed to the backup name and a
// link takes its place, so a program that still writes to `~/.agent-rig` writes into `~/.raf`. The two calls follow each
// other with nothing between them. A rename that fails (a file held open) is retried briefly; if it still fails nothing
// has changed, `~/.raf` stays complete, and the result is `pending` (a rerun does the step). A link that cannot be made
// puts the old folder back. A rerun on a finished migration does nothing.
export const bridgeLegacyHome = async (ports: MigrationPorts): Promise<Result<BridgeOutcome>> => {
	const { fs, home, messages } = ports;
	const raf = dataRootOf(home);
	const legacy = legacyDataRootOf(home);
	const backup = backupRootOf(home);
	const layout = await detectLayout(ports);
	if (layout === "bridged") return ok({ status: "already" });
	if (layout === "mismatch") return err((await migrationBlockers(ports, layout))[0]?.message ?? messages.migration.mismatch());
	if (layout !== "bridge-pending" && layout !== "link-pending") return ok({ status: "none" });
	if (layout === "bridge-pending") {
		if (await fs.modifiedAt(backup) !== null) return err(messages.migration.backupTaken(backup));
		const failure = await renameWithRetry(ports, legacy, backup);
		if (failure !== null) return ok({ status: "pending", reason: messages.migration.bridgePending(failure) });
	}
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
	const carried = await carryMissing(fs, backup, raf);
	const marker = await readMarker(fs, raf);
	if (marker !== null) {
		const written = await writeMarker(fs, raf, { ...marker, bridge: { backup, at: ports.now() } }, messages);
		if (!written.ok) return written;
	}
	return ok({ status: "bridged", backup, carried });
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

export type RollbackOutcome = { restoredFiles: number; unlinked: boolean; backup: string | null };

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
		if (layout === "bridged") {
			try {
				await fs.removeLink(legacy);
			} catch (error) {
				return err(messages.migration.rollbackFailed(errorText(error)));
			}
		}
		const failure = await renameWithRetry(ports, backup, legacy);
		if (failure !== null) {
			if (layout === "bridged") await fs.linkDirectory(raf, legacy).catch(() => undefined);
			return err(messages.migration.rollbackFailed(failure));
		}
		unlinked = layout === "bridged";
	} else if (layout === "mismatch" && marker.bridge !== null && await fs.modifiedAt(legacy) !== null && await fs.modifiedAt(marker.bridge.backup) === null) {
		// An earlier rollback already put the old folder back and stopped while restoring the outside files: go on from there.
		backup = marker.bridge.backup;
	} else if (layout !== "bridge-pending") {
		return err(messages.migration.rollbackFailed(messages.migration.mismatch()));
	}
	const restored = await restoreExternal(ports, externalBackupOf(legacy));
	if (!restored.ok) return restored;
	return ok({ restoredFiles: restored.value, unlinked, backup });
};
