import type { ApiResult } from "./output.js";
import type { RuntimePorts } from "./ports.js";
import type { ManagedSettings } from "./channel-approval.js";

import { approvedChannels, CHANNEL_ID, CHANNEL_PLUGIN, entryMatches, managedSettingsPath, readManagedSettings } from "./channel-approval.js";
import { readRigState } from "./commands/shared.js";
import { hashText } from "./content-hash.js";
import { stationFile, readStationState, writeStationState } from "./station-config.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, STATION_SETUP, STATION_UNSUPPORTED } from "./output.js";
import { elevatedScriptCommand, psQuote } from "./station-autologon.js";

// `raf station allow-channel [--undo]` (docs/superpowers/specs/station-autostart-design.md, "The channel approval"): approves the Telegram
// channel in Claude Code's managed settings so a session starts with no development-channel dialog. The merge is done here, on the owner's file
// as raf read it; the one elevated step (scripts/station/channel-elevated.ps1) only writes the result, and refuses when the file changed since.

export const CHANNEL_RECORD = "channel.json";
const ELEVATED_SCRIPT = ["scripts", "station", "channel-elevated.ps1"] as const;
// One UAC prompt and a file write: five minutes is longer than the owner needs to press Yes.
const ELEVATED_TIMEOUT_MS = 5 * 60_000;
const ABSENT = "absent";
const EXIT_WRITE_FAILED = 4;
const EXIT_CHANGED = 5;
const EXIT_BAD_CONTENT = 6;
const EXIT_ELEVATION = 9;

export type ChannelSummary = {
	mode: "allow" | "undo";
	file: string;
	// Whether the elevated step ran; false when the file was already as asked.
	elevation: "done" | "not-needed";
	approved: boolean;
	notes: string[];
};

// What raf set, so the undo removes only that. `enabledBefore`: how `channelsEnabled` stood when raf set it (null: raf did not set it).
type EnabledBefore = { present: false } | { present: true; value: unknown };
type ChannelRecord = { addedEntry: boolean; enabledBefore: EnabledBefore | null; createdList: boolean; createdFile: boolean };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const OUR_ENTRY = { plugin: CHANNEL_PLUGIN.plugin, marketplace: CHANNEL_PLUGIN.marketplace };
const isOurs = (entry: unknown): boolean => entryMatches(entry, CHANNEL_PLUGIN.plugin, CHANNEL_PLUGIN.marketplace);

const parseRecord = (raw: Record<string, unknown> | null): ChannelRecord | null => {
	if (raw === null) return null;
	const before = raw.enabledBefore;
	const enabledBefore: EnabledBefore | null = isRecord(before) && before.present === true ? { present: true, value: before.value }
		: isRecord(before) && before.present === false ? { present: false } : null;
	return { addedEntry: raw.addedEntry === true, enabledBefore, createdList: raw.createdList === true, createdFile: raw.createdFile === true };
};

const serialize = (settings: ManagedSettings): string => `${JSON.stringify(settings, null, 2)}\n`;
const sameSettings = (a: ManagedSettings, b: ManagedSettings): boolean => JSON.stringify(a) === JSON.stringify(b);

const exitMessage = (runtime: RuntimePorts, code: number, detail: string): string => {
	const m = messagesFor(runtime.language).station;
	if (code === EXIT_CHANGED) return m.channelFileChanged();
	if (code === EXIT_WRITE_FAILED || code === EXIT_BAD_CONTENT) return m.channelWriteFailed(detail);
	return m.elevationFailed(code, detail);
};

type Step = { action: "Write"; content: string } | { action: "Delete" };

// The one elevated write. `before` is the file as raf read it (null: absent): the step refuses when the file is no longer that.
const elevatedWrite = async (runtime: RuntimePorts, script: string, before: string | null, step: Step): Promise<ApiResult<void>> => {
	const parameters = [psQuote("-Action"), psQuote(step.action), psQuote("-ExpectedSha256"), psQuote(before === null ? ABSENT : hashText(before)),
		...(step.action === "Write" ? [psQuote("-ContentBase64"), psQuote(Buffer.from(step.content, "utf8").toString("base64"))] : [])];
	const run = await runtime.process.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", elevatedScriptCommand(script, parameters)], { timeoutMs: ELEVATED_TIMEOUT_MS });
	if (!run.ok) return apiFail(STATION_SETUP, messagesFor(runtime.language).station.elevationFailed(EXIT_ELEVATION, run.error));
	if (run.value.exitCode !== 0) return apiFail(STATION_SETUP, exitMessage(runtime, run.value.exitCode, run.value.stderr.trim()));
	return apiOk(undefined);
};

const recordValue = (record: ChannelRecord, savedAt: string): Record<string, unknown> => ({ ...record, savedAt });

export const allowChannel = async (runtime: RuntimePorts, undo: boolean): Promise<ApiResult<ChannelSummary>> => {
	const m = messagesFor(runtime.language).station;
	if (runtime.platform !== "windows") return apiFail(STATION_UNSUPPORTED, m.unsupportedPlatform());
	const state = await readRigState(runtime);
	if (!state.ok) return apiFail(STATION_SETUP, m.noState());
	const script = runtime.resolvePath(state.value.paths.repo, ...ELEVATED_SCRIPT);
	if (await runtime.fs.stat(script) === null) return apiFail(STATION_SETUP, m.channelScriptMissing(script));
	const file = managedSettingsPath(runtime);
	const read = await readManagedSettings(runtime);
	if (read.state === "invalid") return apiFail(STATION_SETUP, m.channelFileInvalid(file, read.detail));
	const current: ManagedSettings = read.state === "ok" ? read.settings : {};
	const beforeText = read.state === "ok" ? read.text : null;
	const rawRecord = await readStationState(runtime, CHANNEL_RECORD);
	const prior = parseRecord(rawRecord);
	const notes: string[] = [];
	const summary = (elevation: ChannelSummary["elevation"], approved: boolean): ApiResult<ChannelSummary> =>
		apiOk({ mode: undo ? "undo" : "allow", file, elevation, approved, notes });

	if (undo) {
		if (prior === null) {
			notes.push(m.channelNothingToUndo());
			return summary("not-needed", approvedChannels(current).includes(CHANNEL_ID));
		}
		const merged: ManagedSettings = { ...current };
		const list = merged.allowedChannelPlugins;
		if (prior.addedEntry && Array.isArray(list)) {
			const rest = list.filter((entry) => !isOurs(entry));
			if (rest.length === 0 && prior.createdList) delete merged.allowedChannelPlugins; else merged.allowedChannelPlugins = rest;
		}
		// `channelsEnabled` goes back only while it is still the value raf set.
		if (prior.enabledBefore !== null && merged.channelsEnabled === true) {
			if (prior.enabledBefore.present) merged.channelsEnabled = prior.enabledBefore.value; else delete merged.channelsEnabled;
		}
		let elevation: ChannelSummary["elevation"] = "not-needed";
		if (read.state === "ok" && !sameSettings(merged, current)) {
			const step: Step = prior.createdFile && Object.keys(merged).length === 0 ? { action: "Delete" } : { action: "Write", content: serialize(merged) };
			const done = await elevatedWrite(runtime, script, beforeText, step);
			if (!done.ok) return done;
			elevation = "done";
		}
		const after = await readManagedSettings(runtime);
		const approved = after.state === "ok" && approvedChannels(after.settings).includes(CHANNEL_ID);
		if (approved && prior.addedEntry) return apiFail(STATION_SETUP, m.channelStillApproved());
		try { await runtime.fs.remove(stationFile(runtime, CHANNEL_RECORD)); } catch { /* absent already */ }
		return summary(elevation, approved);
	}

	const list = current.allowedChannelPlugins;
	if (list !== undefined && !Array.isArray(list)) return apiFail(STATION_SETUP, m.channelListInvalid(file));
	const hasEntry = Array.isArray(list) && list.some(isOurs);
	const enabled = current.channelsEnabled === true;
	if (hasEntry && enabled) return summary("not-needed", true);

	const merged: ManagedSettings = { ...current };
	let enabledBefore = prior?.enabledBefore ?? null;
	if (!enabled) {
		enabledBefore ??= "channelsEnabled" in current ? { present: true, value: current.channelsEnabled } : { present: false };
		merged.channelsEnabled = true;
	}
	if (!hasEntry) merged.allowedChannelPlugins = [...(Array.isArray(list) ? list : []), { ...OUR_ENTRY }];
	// Kept from the first run: a repeat must not take its own earlier changes for the owner's.
	const record: ChannelRecord = {
		addedEntry: (prior?.addedEntry ?? false) || !hasEntry,
		enabledBefore,
		createdList: (prior?.createdList ?? false) || (!hasEntry && list === undefined),
		createdFile: (prior?.createdFile ?? false) || read.state === "absent",
	};
	const saved = await writeStationState(runtime, CHANNEL_RECORD, recordValue(record, runtime.clock.nowText()));
	if (!saved.ok) return apiFail(STATION_SETUP, m.io(saved.error));
	const done = await elevatedWrite(runtime, script, beforeText, { action: "Write", content: serialize(merged) });
	if (!done.ok) {
		// Nothing was written, so the record of what raf set goes back to what it was.
		if (rawRecord === null) { try { await runtime.fs.remove(stationFile(runtime, CHANNEL_RECORD)); } catch { /* absent already */ } }
		else await writeStationState(runtime, CHANNEL_RECORD, rawRecord);
		return done;
	}
	const after = await readManagedSettings(runtime);
	const approved = after.state === "ok" && approvedChannels(after.settings).includes(CHANNEL_ID);
	if (!approved) return apiFail(STATION_SETUP, m.channelNotApproved());
	notes.push(m.channelRestartSessions());
	return summary("done", true);
};
