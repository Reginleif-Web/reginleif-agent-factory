import type { RuntimePorts } from "./ports.js";

import { joinPath } from "./file-system.js";

// Which Claude Code channels the machine's managed settings approve (docs/superpowers/specs/station-autostart-design.md, "The channel
// approval"). Claude Code starts a development channel (`--dangerously-load-development-channels`) behind a warning dialog that blocks an
// unattended start; a channel approved by the managed settings (`channelsEnabled: true` and the plugin in `allowedChannelPlugins`) loads from
// `--channels` with no dialog. An unapproved plugin given to `--channels` starts silently without its channel, so the launch uses `--channels`
// only for a plugin the settings approve.

export const CHANNEL_PLUGIN = { plugin: "telegram-hub", marketplace: "telegram-hub" } as const;
export const CHANNEL_ID = `${CHANNEL_PLUGIN.plugin}@${CHANNEL_PLUGIN.marketplace}`;
export const CHANNELS_FLAG = "--channels";
export const DEVELOPMENT_CHANNELS_FLAG = "--dangerously-load-development-channels";

// The Windows place of Claude Code's managed settings file (the Claude Code documentation); `ProgramFiles` is the machine's own folder.
const DEFAULT_PROGRAM_FILES = "C:/Program Files";

export type ManagedSettings = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const missing = (error: unknown): boolean => isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");

export const managedSettingsPath = (runtime: RuntimePorts): string =>
	joinPath(runtime.environment.get("ProgramFiles") || DEFAULT_PROGRAM_FILES, "ClaudeCode", "managed-settings.json");

// "absent": no file. "invalid": the file cannot be read or is not one JSON object. "ok": `text` is the file as it is, `settings` its object.
export type ManagedSettingsRead = { state: "absent" } | { state: "invalid"; detail: string } | { state: "ok"; text: string; settings: ManagedSettings };

export const readManagedSettings = async (runtime: RuntimePorts): Promise<ManagedSettingsRead> => {
	let text: string;
	try { text = await runtime.fs.readText(managedSettingsPath(runtime)); }
	catch (error) { return missing(error) ? { state: "absent" } : { state: "invalid", detail: error instanceof Error ? error.message : String(error) }; }
	try {
		// A leading byte order mark is not part of the JSON.
		const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
		return isRecord(value) ? { state: "ok", text, settings: value } : { state: "invalid", detail: "not one JSON object" };
	} catch (error) { return { state: "invalid", detail: error instanceof Error ? error.message : String(error) }; }
};

export const entryMatches = (entry: unknown, plugin: string, marketplace: string): boolean => isRecord(entry) && entry.plugin === plugin && entry.marketplace === marketplace;

// The plugins (`name@marketplace`) the settings approve: none unless `channelsEnabled` is exactly true.
export const approvedChannels = (settings: ManagedSettings): string[] => {
	const list = settings.allowedChannelPlugins;
	if (settings.channelsEnabled !== true || !Array.isArray(list)) return [];
	return list.flatMap((entry): string[] => isRecord(entry) && typeof entry.plugin === "string" && typeof entry.marketplace === "string" ? [`${entry.plugin}@${entry.marketplace}`] : []);
};

// What the launcher reads: a missing, unreadable or malformed file, or another platform, approves nothing.
export const readApprovedChannels = async (runtime: RuntimePorts): Promise<string[]> => {
	if (runtime.platform !== "windows") return [];
	const read = await readManagedSettings(runtime);
	return read.state === "ok" ? approvedChannels(read.settings) : [];
};

// The one place that picks the flag of a plugin: every launch line takes it from here.
export const channelFlag = (approved: readonly string[], plugin: string): string => approved.includes(plugin) ? CHANNELS_FLAG : DEVELOPMENT_CHANNELS_FLAG;
