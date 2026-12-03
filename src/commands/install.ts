import type { PluginChanges } from "../apply.js";
import type { FeatureManifest } from "../feature.js";
import type { ApiResult, ProgressEvent } from "../output.js";
import type { BridgeOutcome, Layout, MigrationPorts } from "../migration.js";
import type { RigState } from "../state.js";
import type { Result } from "../result.js";
import type { RuntimePorts } from "../ports.js";
import type { MissingSystemProgram } from "./programs.js";

import { isAlwaysOn } from "../feature.js";
import { applyRig } from "../apply.js";
import { toSlashPath } from "../file-system.js";
import { loadFeatures } from "../feature-graph.js";
import { buildCronEntries, mergeCronEntries } from "../update/cron.js";
import { dataRootOf, legacyDataRootOf, moveDataHome } from "../data-home.js";
import { backupExternal, backupRootOf, bridgeLegacyHome, detectLayout, externalBackupOf, externalTargets, isMigrating, migrationBlockers, recordExternalWrites, recordSnapshot, rollbackMigration } from "../migration.js";
import { messagesFor } from "../messages.js";
import { apiFail, apiOk, PROGRESS_CODE_DATA_BRIDGE_PENDING, PROGRESS_CODE_DATA_BRIDGED, PROGRESS_CODE_DATA_MOVED } from "../output.js";
import { parseState } from "../state.js";
import { err, errorText, ok } from "../result.js";
import { PROCESS_SUCCESS_EXIT_CODE } from "../ports.js";
import { pathJoin, stateWithFeatureDefaults, withRigLock } from "./shared.js";
import { installMissingPrograms } from "./programs.js";

const SERVER_REPO_PATH = ".raf/repo";
const SERVER_HUB_PATH = ".raf/hub";
// The command is `raf`; `rig` is the same program under the old name, so running sessions, hooks and agents keep working.
const COMMAND_NAMES = ["raf", "rig"] as const;
const CRON_INSTALL_COMMAND = "sudo apt-get install cron";
// The "no crontab for" message is localized; the C locale makes the match below language-independent.
const CRON_LIST_LOCALE = "C";
const UPDATE_LOG_PATH = ".raf/update.log";

// Failure code of `raf install`; the message is the text of whatever step failed.
export const INSTALL_ERROR_FAILED = "install-failed";
// `raf install --check` found something that makes the migration unsafe; the message lists it.
export const INSTALL_CHECK_REFUSED = "install-check-refused";
export const INSTALL_ROLLBACK_FAILED = "install-rollback-failed";

// What the crontab step did: `skipped` on a dev install, `unchanged` when the entries were already there.
export type CronOutcome = "skipped" | "unchanged" | "updated";

export type InstallOptions = {
	// The hub checkout, named by the owner; without it the path recorded in the state stays.
	hub?: string;
};

// What happened to the data folder: `moved` is true only on the run that copied `~/.agent-rig` to `~/.raf`.
// `bridge`: none (nothing to bridge), already (done earlier), bridged (this run), pending (the old folder could not
// be renamed yet; rerun `raf install`).
export type DataHomeData = {
	moved: boolean;
	bridge: BridgeOutcome["status"];
	backup: string | null;
	carriedFiles: number;
	pendingReason: string | null;
};

// What install did. `missingPrograms` are system packages the user must install (name and the command that does it).
export type InstallData = {
	mode: RigState["mode"];
	paths: { repo: string; hub: string };
	enabledFeatures: string[];
	missingPrograms: MissingSystemProgram[];
	changedFiles: string[];
	pluginChanges: PluginChanges;
	cron: CronOutcome;
	dataHome: DataHomeData;
};

type InstallPaths = { repo: string; hub: string };
type ResolvedPaths = { paths: InstallPaths; hubFrom: "option" | "state" | "server" };

export const installRig = async (
	runtime: RuntimePorts,
	dev: boolean,
	writeProgress: (event: ProgressEvent) => void,
	options: InstallOptions = {},
): Promise<ApiResult<InstallData>> => {
	const result = await installLocked(runtime, dev, writeProgress, options);
	return result.ok ? apiOk(result.value) : apiFail(INSTALL_ERROR_FAILED, result.error);
};

const migrationPorts = (runtime: RuntimePorts): MigrationPorts => ({
	fs: runtime.fs,
	home: runtime.home,
	platform: runtime.platform,
	sleep: (milliseconds) => runtime.clock.sleep(milliseconds),
	now: () => runtime.clock.nowText(),
	messages: messagesFor(runtime.language),
});

// The same run, working in `~/.raf` (the folder the move just made) and under its lock.
const inFolder = (runtime: RuntimePorts): RuntimePorts => {
	const root = dataRootOf(runtime.home);
	return { ...runtime, dataRoot: root, lock: { ...runtime.lock, dataRoot: root, lockPath: undefined } };
};

const installLocked = async (
	runtime: RuntimePorts,
	dev: boolean,
	writeProgress: (event: ProgressEvent) => void,
	options: InstallOptions,
): Promise<Result<InstallData>> => {
	const messages = messagesFor(runtime.language);
	const ports = migrationPorts(runtime);
	// Everything that can make the migration unsafe is found before the first change.
	const layout = await detectLayout(ports);
	const blockers = await migrationBlockers(ports, layout);
	// A pending switch: the old folder is still the one other programs use (runtime.dataRoot), but this install's own work lives
	// in `~/.raf`, where the first run did it; a rerun reads and changes the same files, so the old folder is not touched by it.
	const pending = layout === "bridge-pending";
	const existing = await readExistingState(pending ? inFolder(runtime) : runtime);
	if (!existing.ok) return existing;
	const resolved = await resolveInstallPaths(runtime, dev, options.hub, existing.value);
	if (!resolved.ok) return resolved;
	if (isMigrating(layout) && await runtime.fs.modifiedAt(resolved.value.paths.hub) === null) {
		blockers.push({ code: "hub-missing", message: messages.migration.hubMissing(resolved.value.paths.hub) });
	}
	if (blockers.length > 0) return err(messages.migration.checkRefused(blockers.map((blocker) => blocker.message).join(" ")));
	// The files outside the data folder are copied before anything is rewritten; the rollback restores them from there.
	if (layout === "legacy-only") {
		const saved = await backupExternal(ports, externalBackupOf(legacyDataRootOf(runtime.home)));
		if (!saved.ok) return saved;
	}
	let movedNow = false;
	const installed = await withRigLock(runtime, writeProgress, async () => {
		// The data folder moves from ~/.agent-rig to ~/.raf once, under the lock of the old folder; the rest of the install
		// then runs against the new folder under its own lock. The old folder is replaced by a link after both locks are released.
		const moved = await moveDataHome(runtime.fs, runtime.home, messages, () => runtime.clock.nowText());
		if (!moved.ok) return moved;
		if (!moved.value.moved) {
			if (!pending) return installInFolder(runtime, dev, resolved.value.paths, writeProgress);
			const own = inFolder(runtime);
			return withRigLock(own, writeProgress, () => installInFolder(own, dev, resolved.value.paths, writeProgress));
		}
		movedNow = true;
		writeProgress({ code: PROGRESS_CODE_DATA_MOVED, data: { files: moved.value.files, message: messages.dataMove.moved(moved.value.files) } });
		const active = inFolder(runtime);
		return withRigLock(active, writeProgress, () => installInFolder(active, dev, resolved.value.paths, writeProgress));
	});
	if (!installed.ok) return installed;
	const bridge = await finishMigration(runtime, ports, layout, movedNow, writeProgress);
	if (!bridge.ok) return bridge;
	const backup = bridge.value.status === "bridged" ? bridge.value.backup : null;
	return ok({
		...installed.value,
		dataHome: {
			moved: movedNow,
			bridge: bridge.value.status,
			backup,
			carriedFiles: bridge.value.status === "bridged" ? bridge.value.carried : 0,
			pendingReason: bridge.value.status === "pending" ? bridge.value.reason : null,
		},
	});
};

// After the install: the old folder becomes a link to `~/.raf` and the record of `~/.raf` is taken, under the lock of `~/.raf`.
// Not part of the lock of the old folder: that lock file is in the folder that is being renamed.
const finishMigration = async (
	runtime: RuntimePorts,
	ports: MigrationPorts,
	layout: Layout,
	movedNow: boolean,
	writeProgress: (event: ProgressEvent) => void,
): Promise<Result<BridgeOutcome>> => {
	if (!isMigrating(layout) && !movedNow) return ok({ status: layout === "bridged" ? "already" : "none" });
	const messages = ports.messages;
	return withRigLock(inFolder(runtime), writeProgress, async () => {
		// What the install wrote outside the data folder, recorded before anything else can change it: the rollback restores only that.
		const recordedWrites = await recordExternalWrites(ports);
		if (!recordedWrites.ok) return recordedWrites;
		const outcome = await bridgeLegacyHome(ports);
		if (!outcome.ok) return outcome;
		if (movedNow || outcome.value.status === "bridged") {
			const recorded = await recordSnapshot(ports);
			if (!recorded.ok) return recorded;
		}
		if (outcome.value.status === "bridged") {
			writeProgress({ code: PROGRESS_CODE_DATA_BRIDGED, data: { backup: outcome.value.backup, carried: outcome.value.carried, message: messages.migration.bridged(outcome.value.backup, outcome.value.carried, outcome.value.conflicts) } });
		} else if (outcome.value.status === "pending") {
			writeProgress({ code: PROGRESS_CODE_DATA_BRIDGE_PENDING, data: { message: outcome.value.reason } });
		}
		return outcome;
	});
};

const installInFolder = async (
	runtime: RuntimePorts,
	dev: boolean,
	paths: InstallPaths,
	writeProgress: (event: ProgressEvent) => void,
): Promise<Result<Omit<InstallData, "dataHome">>> => {
	const loaded = await loadFeatures(runtime.fs, paths.repo, messagesFor(runtime.language));
	if (!loaded.ok) return loaded;
	const existing = await readExistingState(runtime);
	if (!existing.ok) return existing;
	const baseState: RigState = existing.value ?? {
		mode: dev ? "dev" : "server",
		paths,
		features: {},
		records: {},
		badPairs: [],
		pendingHubRestart: null,
	};
	const withPaths: RigState = { ...baseState, mode: dev ? "dev" : "server", paths };
	const initialized = existing.value === null
		? stateWithFeatureDefaults(withPaths, loaded.value, runtime.platform)
		: withPaths;
	const enabled = enabledNames(initialized, loaded.value);
	const programs = await installMissingPrograms(runtime, loaded.value, new Set(enabled), writeProgress);
	if (!programs.ok) return programs;
	const applied = await applyRig(runtime, { state: initialized, mode: "install" }, writeProgress);
	if (!applied.ok) return applied;
	const shim = await installShim(runtime, paths.repo);
	if (!shim.ok) return shim;
	const cron = dev ? ok<CronOutcome>("skipped") : await installCron(runtime, paths.repo);
	if (!cron.ok) return cron;
	return ok({
		mode: initialized.mode,
		paths,
		enabledFeatures: enabled,
		missingPrograms: programs.value,
		changedFiles: applied.value.changedFiles,
		pluginChanges: applied.value.pluginChanges,
		cron: cron.value,
	});
};

// The clone path is the checkout the install runs from. The hub path is never guessed: it stays as the state records it
// (a dev state), unless the owner names another with --hub; with neither the install stops. A server install keeps both
// inside the data folder, which is where the move puts them.
const resolveInstallPaths = async (runtime: RuntimePorts, dev: boolean, hubOption: string | undefined, existing: RigState | null): Promise<Result<ResolvedPaths>> => {
	const messages = messagesFor(runtime.language);
	if (!dev) return ok({ paths: { repo: pathJoin(runtime.home, SERVER_REPO_PATH), hub: pathJoin(runtime.home, SERVER_HUB_PATH) }, hubFrom: "server" });
	const repo = await resolveCloneRoot(runtime);
	if (!repo.ok) return repo;
	if (hubOption !== undefined) return ok({ paths: { repo: repo.value, hub: toSlashPath(runtime.resolvePath(hubOption)) }, hubFrom: "option" });
	if (existing !== null && existing.mode === "dev" && existing.paths.hub.length > 0) return ok({ paths: { repo: repo.value, hub: existing.paths.hub }, hubFrom: "state" });
	return err(messages.install.hubUnknown());
};

const resolveCloneRoot = async (runtime: RuntimePorts): Promise<Result<string>> => {
	const messages = messagesFor(runtime.language);
	const result = await runtime.process.run("git", ["rev-parse", "--show-toplevel"], { cwd: runtime.currentDirectory });
	if (!result.ok) return err(messages.install.cloneNotFound(result.error));
	if (result.value.exitCode !== PROCESS_SUCCESS_EXIT_CODE) return err(messages.install.notGitClone(result.value.stderr || result.value.stdout));
	const repo = result.value.stdout.trim();
	if (repo.length === 0) return err(messages.install.clonePathUnknown());
	return ok(toSlashPath(repo));
};

// ---- raf install --check ---------------------------------------------------------------------------------------------

export type CheckStep = { action: string; from?: string; to?: string; paths?: string[] };

export type InstallCheckData = {
	mode: RigState["mode"];
	paths: InstallPaths;
	hubFrom: ResolvedPaths["hubFrom"];
	layout: Layout;
	steps: CheckStep[];
};

// Lists what `raf install` would do on this machine, and changes nothing (no lock, no write, no process but `git rev-parse`).
// Refuses, with the reasons, when a step cannot be done safely.
export const checkInstall = async (runtime: RuntimePorts, dev: boolean, options: InstallOptions = {}): Promise<ApiResult<InstallCheckData>> => {
	const messages = messagesFor(runtime.language);
	const ports = migrationPorts(runtime);
	const refuse = (reasons: string[]): ApiResult<never> => apiFail(INSTALL_CHECK_REFUSED, messages.migration.checkRefused(reasons.join(" ")));
	const layout = await detectLayout(ports);
	const reasons = (await migrationBlockers(ports, layout)).map((blocker) => blocker.message);
	const existing = await readExistingState(runtime);
	if (!existing.ok) return refuse([...reasons, existing.error]);
	const resolved = await resolveInstallPaths(runtime, dev, options.hub, existing.value);
	if (!resolved.ok) return refuse([...reasons, resolved.error]);
	const { paths, hubFrom } = resolved.value;
	if (await runtime.fs.modifiedAt(paths.hub) === null) reasons.push(messages.migration.hubMissing(paths.hub));
	const loaded = await loadFeatures(runtime.fs, paths.repo, messages);
	if (!loaded.ok) reasons.push(loaded.error);
	if (reasons.length > 0) return refuse(reasons);
	const raf = dataRootOf(runtime.home);
	const legacy = legacyDataRootOf(runtime.home);
	const backup = backupRootOf(runtime.home);
	const targets = externalTargets(runtime.home, runtime.platform);
	const present: string[] = [];
	for (const target of targets) if (await runtime.fs.stat(target.path) !== null) present.push(target.path);
	const shimPaths = targets.filter((target) => target.key.startsWith("shim-")).map((target) => target.path);
	const rewritten = [...targets.filter((target) => !target.key.startsWith("shim-") && target.key !== "known-marketplaces").map((target) => target.path), pathJoin(raf, "generated", "CLAUDE.md"), pathJoin(raf, "state.json")];
	const steps: CheckStep[] = [];
	if (layout === "legacy-only") {
		steps.push({ action: "backup-outside-files", to: externalBackupOf(legacy), paths: present });
		steps.push({ action: "copy-data-folder", from: legacy, to: raf });
	}
	steps.push({ action: "apply", paths: rewritten }, { action: "write-commands", paths: shimPaths });
	if (layout === "legacy-only" || layout === "bridge-pending") steps.push({ action: "rename-old-folder", from: legacy, to: backup });
	if (isMigrating(layout)) steps.push({ action: "link-old-folder", from: legacy, to: raf }, { action: "carry-late-files", from: backup, to: raf });
	if (layout === "bridged") steps.push({ action: "nothing-to-migrate", from: legacy, to: raf });
	return apiOk({ mode: dev ? "dev" : "server", paths, hubFrom, layout, steps });
};

// ---- raf install --rollback ------------------------------------------------------------------------------------------

export type RollbackData = { restoredFiles: number; keptFiles: string[]; unlinked: boolean; backup: string | null; message: string };

// Undoes the migration: the old folder comes back under its old name, `~/.raf` is removed, and the settings, rule files,
// plugin list and commands that install rewrote are restored from the copy it took, each only while it still holds what install
// wrote (one changed since is kept and named in the message). Refuses, changing nothing, when `~/.raf` holds anything written
// after the migration.
export const rollbackInstall = async (runtime: RuntimePorts, writeProgress: (event: ProgressEvent) => void): Promise<ApiResult<RollbackData>> => {
	const messages = messagesFor(runtime.language);
	const ports = migrationPorts(runtime);
	const raf = dataRootOf(runtime.home);
	if (await runtime.fs.modifiedAt(raf) === null) return apiFail(INSTALL_ROLLBACK_FAILED, messages.migration.noMigration());
	const outcome = await withRigLock(inFolder(runtime), writeProgress, () => rollbackMigration(ports));
	if (!outcome.ok) return apiFail(INSTALL_ROLLBACK_FAILED, outcome.error);
	// The lock lived in `~/.raf`; it is released, and nothing links to the folder any more, so it can go.
	if (await runtime.fs.linkTarget(legacyDataRootOf(runtime.home)) === null) {
		try {
			await runtime.fs.removeDirectoryTree(raf);
		} catch (error) {
			return apiFail(INSTALL_ROLLBACK_FAILED, messages.migration.leftover(raf, errorText(error)));
		}
	}
	const kept = outcome.value.keptFiles.length > 0 ? ` ${messages.migration.externalKept(outcome.value.keptFiles.join(", "))}` : "";
	return apiOk({ ...outcome.value, message: `${messages.migration.rolledBack(outcome.value.restoredFiles)}${kept}` });
};

const readExistingState = async (runtime: RuntimePorts): Promise<Result<RigState | null>> => {
	const path = pathJoin(runtime.dataRoot, "state.json");
	try {
		const parsed = parseState(await runtime.fs.readText(path), messagesFor(runtime.language));
		return parsed.ok ? ok(parsed.value) : parsed;
	} catch (error) {
		if (isNotFound(error)) return ok(null);
		return err(messagesFor(runtime.language).install.stateReadFailed(errorText(error)));
	}
};

const installShim = async (runtime: RuntimePorts, repoPath: string): Promise<Result<void>> => {
	const binPath = pathJoin(runtime.home, ".local", "bin");
	const cliPath = runtime.resolvePath(repoPath, "src", "cli.ts");
	if (runtime.platform === "windows") {
		const bashShim = `#!/usr/bin/env bash\nexec ${shellQuote(toGitBashPath(runtime.executablePath))} run ${shellQuote(toGitBashPath(cliPath))} "$@"\n`;
		const cmdShim = `@echo off\r\n"${runtime.executablePath}" run "${cliPath.replaceAll("/", "\\")}" %*\r\nexit /b %ERRORLEVEL%\r\n`;
		for (const name of COMMAND_NAMES) {
			const bashWritten = await runtime.writeExecutable(pathJoin(binPath, name), bashShim);
			if (!bashWritten.ok) return bashWritten;
			const cmdWritten = await runtime.writeExecutable(pathJoin(binPath, `${name}.cmd`), cmdShim);
			if (!cmdWritten.ok) return cmdWritten;
		}
		return ok(undefined);
	}
	const content = `#!/usr/bin/env bash\nexec ${shellQuote(runtime.executablePath)} run ${shellQuote(cliPath)} "$@"\n`;
	for (const name of COMMAND_NAMES) {
		const written = await runtime.writeExecutable(pathJoin(binPath, name), content);
		if (!written.ok) return written;
	}
	return ok(undefined);
};

const installCron = async (runtime: RuntimePorts, repoPath: string): Promise<Result<CronOutcome>> => {
	const messages = messagesFor(runtime.language);
	if (!await runtime.process.isAvailable("crontab")) {
		return err(messages.install.crontabMissing(CRON_INSTALL_COMMAND));
	}
	const entries = buildCronEntries({
		bunPath: runtime.executablePath,
		rigPath: runtime.resolvePath(repoPath, "src", "cli.ts"),
		path: runtime.pathEnvironment,
		logPath: pathJoin(runtime.home, UPDATE_LOG_PATH),
	}, messages);
	if (!entries.ok) return entries;
	const listed = await runtime.process.run("crontab", ["-l"], { environment: { LC_ALL: CRON_LIST_LOCALE } });
	if (!listed.ok) return listed;
	if (listed.value.exitCode !== PROCESS_SUCCESS_EXIT_CODE && !listed.value.stderr.toLowerCase().includes("no crontab for")) {
		return err(messages.install.crontabReadFailed(listed.value.stderr || listed.value.stdout));
	}
	const existing = listed.value.exitCode === PROCESS_SUCCESS_EXIT_CODE ? listed.value.stdout : "";
	const merged = mergeCronEntries(existing, entries.value);
	if (merged === existing) return ok("unchanged");
	const updated = await runtime.process.run("crontab", ["-"], { input: merged });
	return updated.ok && updated.value.exitCode === PROCESS_SUCCESS_EXIT_CODE
		? ok("updated")
		: err(updated.ok ? messages.install.crontabWriteFailed(updated.value.stderr || updated.value.stdout) : updated.error);
};

const enabledNames = (state: RigState, features: readonly FeatureManifest[]): string[] =>
	features.filter((feature) => isAlwaysOn(feature) || state.features[feature.name] === true).map((feature) => feature.name);

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const toGitBashPath = (path: string): string => path
	.replaceAll("\\", "/")
	.replace(/^([A-Za-z]):\//, (_match, drive: string) => `/${drive.toLowerCase()}/`);

const isNotFound = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
