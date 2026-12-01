import type { PluginChanges } from "../apply.js";
import type { FeatureManifest } from "../feature.js";
import type { ApiResult, ProgressEvent } from "../output.js";
import type { RigState } from "../state.js";
import type { Result } from "../result.js";
import type { RuntimePorts } from "../ports.js";
import type { MissingSystemProgram } from "./programs.js";

import { isAlwaysOn } from "../feature.js";
import { applyRig } from "../apply.js";
import { toSlashPath } from "../file-system.js";
import { loadFeatures } from "../feature-graph.js";
import { buildCronEntries, mergeCronEntries } from "../update/cron.js";
import { dataRootOf, moveDataHome } from "../data-home.js";
import { messagesFor } from "../messages.js";
import { apiFail, apiOk, PROGRESS_CODE_DATA_MOVED } from "../output.js";
import { parseState } from "../state.js";
import { err, errorText, ok } from "../result.js";
import { PROCESS_SUCCESS_EXIT_CODE } from "../ports.js";
import { pathJoin, stateWithFeatureDefaults, withRigLock } from "./shared.js";
import { installMissingPrograms } from "./programs.js";

const SERVER_REPO_PATH = ".raf/repo";
const SERVER_HUB_PATH = ".raf/hub";
// The command is `raf`; `rig` is the same program under the old name, so running sessions, hooks and agents keep working.
const COMMAND_NAMES = ["raf", "rig"] as const;
const HUB_DIRECTORY_NAME = "claude-telegram-hub";
const CRON_INSTALL_COMMAND = "sudo apt-get install cron";
// The "no crontab for" message is localized; the C locale makes the match below language-independent.
const CRON_LIST_LOCALE = "C";
const UPDATE_LOG_PATH = ".raf/update.log";

// Failure code of `raf install`; the message is the text of whatever step failed.
export const INSTALL_ERROR_FAILED = "install-failed";

// What the crontab step did: `skipped` on a dev install, `unchanged` when the entries were already there.
export type CronOutcome = "skipped" | "unchanged" | "updated";

// What install did. `missingPrograms` are system packages the user must install (name and the command that does it).
export type InstallData = {
	mode: RigState["mode"];
	paths: { repo: string; hub: string };
	enabledFeatures: string[];
	missingPrograms: MissingSystemProgram[];
	changedFiles: string[];
	pluginChanges: PluginChanges;
	cron: CronOutcome;
};

export const installRig = async (
	runtime: RuntimePorts,
	dev: boolean,
	writeProgress: (event: ProgressEvent) => void,
): Promise<ApiResult<InstallData>> => {
	const result = await installLocked(runtime, dev, writeProgress);
	return result.ok ? apiOk(result.value) : apiFail(INSTALL_ERROR_FAILED, result.error);
};

const installLocked = (
	runtime: RuntimePorts,
	dev: boolean,
	writeProgress: (event: ProgressEvent) => void,
): Promise<Result<InstallData>> => withRigLock(runtime, writeProgress, async () => {
	// The data folder moves from ~/.agent-rig to ~/.raf once, under the lock of the old folder; the rest of the install
	// then runs against the new folder under its own lock. The old folder stays as a backup.
	const moved = await moveDataHome(runtime.fs, runtime.home, messagesFor(runtime.language));
	if (!moved.ok) return moved;
	if (!moved.value.moved) return installInFolder(runtime, dev, writeProgress);
	writeProgress({ code: PROGRESS_CODE_DATA_MOVED, data: { files: moved.value.files, message: messagesFor(runtime.language).dataMove.moved(moved.value.files) } });
	const root = dataRootOf(runtime.home);
	const active: RuntimePorts = { ...runtime, dataRoot: root, lock: { ...runtime.lock, dataRoot: root, lockPath: undefined } };
	return withRigLock(active, writeProgress, () => installInFolder(active, dev, writeProgress));
});

const installInFolder = async (
	runtime: RuntimePorts,
	dev: boolean,
	writeProgress: (event: ProgressEvent) => void,
): Promise<Result<InstallData>> => {
	const paths = dev
		? await resolveDevPaths(runtime)
		: ok({ repo: pathJoin(runtime.home, SERVER_REPO_PATH), hub: pathJoin(runtime.home, SERVER_HUB_PATH) });
	if (!paths.ok) return paths;
	const loaded = await loadFeatures(runtime.fs, paths.value.repo, messagesFor(runtime.language));
	if (!loaded.ok) return loaded;
	const existing = await readExistingState(runtime);
	if (!existing.ok) return existing;
	const baseState: RigState = existing.value ?? {
		mode: dev ? "dev" : "server",
		paths: paths.value,
		features: {},
		records: {},
		badPairs: [],
		pendingHubRestart: null,
	};
	const withPaths: RigState = { ...baseState, mode: dev ? "dev" : "server", paths: paths.value };
	const initialized = existing.value === null
		? stateWithFeatureDefaults(withPaths, loaded.value, runtime.platform)
		: withPaths;
	const enabled = enabledNames(initialized, loaded.value);
	const programs = await installMissingPrograms(runtime, loaded.value, new Set(enabled), writeProgress);
	if (!programs.ok) return programs;
	const applied = await applyRig(runtime, { state: initialized, mode: "install" }, writeProgress);
	if (!applied.ok) return applied;
	const shim = await installShim(runtime, paths.value.repo);
	if (!shim.ok) return shim;
	const cron = dev ? ok<CronOutcome>("skipped") : await installCron(runtime, paths.value.repo);
	if (!cron.ok) return cron;
	return ok({
		mode: initialized.mode,
		paths: paths.value,
		enabledFeatures: enabled,
		missingPrograms: programs.value,
		changedFiles: applied.value.changedFiles,
		pluginChanges: applied.value.pluginChanges,
		cron: cron.value,
	});
};

const resolveDevPaths = async (runtime: RuntimePorts): Promise<Result<{ repo: string; hub: string }>> => {
	const messages = messagesFor(runtime.language);
	const result = await runtime.process.run("git", ["rev-parse", "--show-toplevel"], { cwd: runtime.currentDirectory });
	if (!result.ok) return err(messages.install.cloneNotFound(result.error));
	if (result.value.exitCode !== PROCESS_SUCCESS_EXIT_CODE) return err(messages.install.notGitClone(result.value.stderr || result.value.stdout));
	const repo = result.value.stdout.trim();
	if (repo.length === 0) return err(messages.install.clonePathUnknown());
	const normalized = repo.replaceAll("\\", "/");
	const worktreeMarker = "/.worktrees/";
	const worktreeIndex = normalized.lastIndexOf(worktreeMarker);
	const projectRoot = worktreeIndex < 0 ? repo : normalized.slice(0, worktreeIndex);
	const hub = runtime.resolvePath(projectRoot, "..", HUB_DIRECTORY_NAME);
	return ok({ repo: toSlashPath(repo), hub: toSlashPath(hub) });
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
