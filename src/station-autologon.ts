import type { ApiResult } from "./output.js";
import type { RuntimePorts } from "./ports.js";
import type { SignInSettings } from "./station-registry.js";
import type { StationTasksStatus } from "./station-tasks.js";

import { readRigState } from "./commands/shared.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, STATION_SETUP, STATION_UNSUPPORTED } from "./output.js";
import { readStationState, stationFile, writeStationState } from "./station-config.js";
import { readSignInSettings } from "./station-registry.js";
import { installStationTasks, removeStationTasks } from "./station-tasks.js";

// The one-time setup the owner runs at the PC (docs/superpowers/specs/station-autostart-design.md, "The one-time setup").
// The password is never handled here: it is typed into Microsoft's Autologon window by the elevated script and nowhere else. This file
// reads three registry values, starts the script through one UAC prompt, reads the values again, and registers the two logon tasks.

export const SETUP_RECORD = "setup.json";
const ELEVATED_SCRIPT = ["scripts", "station", "setup-elevated.ps1"] as const;
// The owner types a password into a window; half an hour is longer than anyone needs and shorter than forever.
const ELEVATED_TIMEOUT_MS = 30 * 60_000;
const USER_NAME = /^[\p{L}\p{N} ._\\@-]{1,128}$/u;
const EXIT_NOT_ENABLED = 2;
const EXIT_TOOL = 3;
const EXIT_REGISTRY = 4;
const EXIT_ELEVATION = 9;

export type SetupSummary = {
	mode: "setup" | "undo";
	user: string;
	// Whether the elevated step ran; false when everything was already as asked (a repeat changes nothing).
	elevation: "done" | "not-needed";
	helloOnlySignIn: { before: number | null; after: number | null };
	fastStartup: { before: number | null; after: number | null };
	autologon: { before: boolean | "unknown"; after: boolean | "unknown"; user: string | null };
	tasks: StationTasksStatus;
	notes: string[];
};

const psQuote = (value: string): string => `'${value.replaceAll("'", "''")}'`;
// A Start-Process argument list does not quote its elements: an element with a space is wrapped in double quotes itself.
const argument = (value: string): string => psQuote(`"${value}"`);

// The PowerShell text that runs the script elevated, waits for it, and ends with its exit code (9 when the prompt was declined or could not start).
export const elevatedCommand = (script: string, user: string, mode: "Setup" | "Undo", flags: readonly string[], restore: { passwordless: number | null; fastStartup: number | null }): string => {
	const items = [
		psQuote("-NoProfile"), psQuote("-ExecutionPolicy"), psQuote("Bypass"), psQuote("-File"), argument(script.replaceAll("/", "\\")),
		psQuote("-Mode"), psQuote(mode), psQuote("-UserName"), argument(user),
		...flags.map(psQuote),
		...(restore.passwordless === null ? [] : [psQuote("-RestorePasswordless"), psQuote(String(restore.passwordless))]),
		...(restore.fastStartup === null ? [] : [psQuote("-RestoreFastStartup"), psQuote(String(restore.fastStartup))]),
	];
	return [
		"$ErrorActionPreference = 'Stop'; try { $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -WindowStyle Hidden",
		`-ArgumentList @(${items.join(",")}); exit $p.ExitCode } catch { [Console]::Error.WriteLine($_.Exception.Message); exit ${EXIT_ELEVATION} }`,
	].join(" ");
};

const dwordOrNull = (value: unknown): number | null => typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
const wasOn = (settings: SignInSettings, user: string): boolean | "unknown" =>
	settings.autologon.enabled === "unknown" ? "unknown" : settings.autologon.enabled && (settings.autologon.user ?? "").toLowerCase() === user.split("\\").at(-1)?.toLowerCase();

const exitMessage = (runtime: RuntimePorts, code: number, detail: string): string => {
	const m = messagesFor(runtime.language).station;
	if (code === EXIT_NOT_ENABLED) return m.autologonNotEnabled();
	if (code === EXIT_TOOL) return m.autologonToolFailed(detail);
	if (code === EXIT_REGISTRY) return m.registryWriteFailed(detail);
	return m.elevationFailed(code, detail);
};

export const setupAutologon = async (runtime: RuntimePorts, undo: boolean): Promise<ApiResult<SetupSummary>> => {
	const m = messagesFor(runtime.language).station;
	if (runtime.platform !== "windows") return apiFail(STATION_UNSUPPORTED, m.unsupportedPlatform());
	const user = runtime.environment.get("USERNAME") ?? "";
	if (!USER_NAME.test(user)) return apiFail(STATION_SETUP, m.noUserName());
	const state = await readRigState(runtime);
	if (!state.ok) return apiFail(STATION_SETUP, m.noState());
	// The script is in the repository this Rig runs from, the one the state names.
	const script = runtime.resolvePath(state.value.paths.repo, ...ELEVATED_SCRIPT);
	if (await runtime.fs.stat(script) === null) return apiFail(STATION_SETUP, m.scriptMissing(script));

	const before = await readSignInSettings(runtime);
	const record = await readStationState(runtime, SETUP_RECORD);
	const recordedPasswordless = record === null ? null : dwordOrNull(record.passwordlessBefore);
	const recordedFastStartup = record === null ? null : dwordOrNull(record.fastStartupBefore);
	const autologonBefore = wasOn(before, user);

	let flags: string[];
	let restore = { passwordless: null as number | null, fastStartup: null as number | null };
	if (undo) {
		// Autologon is switched off unless it is known to be off; a stored value is put back only where it differs now.
		flags = autologonBefore === true ? ["-RunAutologon"] : [];
		if (recordedPasswordless !== null && before.passwordless !== recordedPasswordless) restore = { ...restore, passwordless: recordedPasswordless };
		if (recordedFastStartup !== null && before.fastStartup !== recordedFastStartup) restore = { ...restore, fastStartup: recordedFastStartup };
	} else {
		flags = [];
		if (before.passwordless !== null && before.passwordless !== 0) flags.push("-DisablePasswordless");
		if (before.fastStartup !== 0) flags.push("-DisableFastStartup");
		if (autologonBefore !== true) flags.push("-RunAutologon");
	}
	const needsElevation = undo ? autologonBefore !== false || restore.passwordless !== null || restore.fastStartup !== null : flags.length > 0;

	const notes: string[] = [];
	if (needsElevation) {
		// What the settings were before the first change, kept once: a repeat must not record its own earlier changes as the originals.
		if (!undo && record === null) {
			const saved = await writeStationState(runtime, SETUP_RECORD, { passwordlessBefore: before.passwordless, fastStartupBefore: before.fastStartup, savedAt: runtime.clock.nowText() });
			if (!saved.ok) return apiFail(STATION_SETUP, m.io(saved.error));
		}
		const run = await runtime.process.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", elevatedCommand(script, user, undo ? "Undo" : "Setup", flags, restore)], { timeoutMs: ELEVATED_TIMEOUT_MS });
		if (!run.ok) return apiFail(STATION_SETUP, m.elevationFailed(EXIT_ELEVATION, run.error));
		const code = run.value.exitCode;
		if (code === EXIT_TOOL && undo) notes.push(m.undoNoWindow());
		else if (code !== 0) return apiFail(STATION_SETUP, exitMessage(runtime, code, run.value.stderr.trim()));
	}

	const after = await readSignInSettings(runtime);
	const autologonAfter = wasOn(after, user);
	if (!undo && autologonAfter !== true) return apiFail(STATION_SETUP, m.autologonNotEnabled());
	if (undo && autologonAfter === true) return apiFail(STATION_SETUP, m.autologonStillOn());

	let tasks: ApiResult<StationTasksStatus>;
	if (undo) {
		tasks = await removeStationTasks(runtime);
		if (tasks.ok && needsElevation) {
			// The values are back and the record has done its work.
			try { await runtime.fs.remove(stationFile(runtime, SETUP_RECORD)); } catch { /* absent already */ }
		}
		notes.push(m.undoPasswordRemains());
	} else {
		tasks = await installStationTasks(runtime);
		notes.push(m.passwordStoredByWindows());
	}
	if (!tasks.ok) return tasks;
	if (!undo && tasks.value.factory !== "enabled") notes.push(m.factoryAutostartOff());
	return apiOk({
		mode: undo ? "undo" : "setup",
		user,
		elevation: needsElevation ? "done" : "not-needed",
		helloOnlySignIn: { before: before.passwordless, after: after.passwordless },
		fastStartup: { before: before.fastStartup, after: after.fastStartup },
		autologon: { before: autologonBefore, after: autologonAfter, user: after.autologon.user },
		tasks: tasks.value,
		notes,
	});
};
