import { describe, expect, test } from "bun:test";

import { runCli } from "../src/cli.js";
import { approvedChannels, CHANNEL_ID, channelFlag, readApprovedChannels } from "../src/channel-approval.js";
import { prepareLaunch } from "../src/commands/session-run.js";
import { buildLaunchCommand } from "../src/launch-command.js";
import { messagesFor } from "../src/messages.js";
import { allowChannel, CHANNEL_RECORD } from "../src/station-channel.js";
import { baseManifest, createMemoryRuntime, seedFeature, seedHubManifest } from "./fakes/memory-runtime.js";
import { createStationWorld, MANAGED_SETTINGS, STATION_ROOT } from "./fakes/station-world.js";
import type { StationWorld } from "./fakes/station-world.js";

const OURS = { plugin: "telegram-hub", marketplace: "telegram-hub" };
const DEV_FLAG = "--dangerously-load-development-channels";
const APPROVED = JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [OURS] });
const RECORD = `${STATION_ROOT}/station/${CHANNEL_RECORD}`;
const settingsOf = (world: StationWorld): unknown => JSON.parse(world.managedSettings() ?? "null");
const recordOf = (world: StationWorld): Record<string, unknown> | null => {
	const text = world.harness.fs.files.get(RECORD);
	return text === undefined ? null : JSON.parse(text) as Record<string, unknown>;
};
const withSettings = (value: unknown): StationWorld => {
	const world = createStationWorld();
	world.setManagedSettings(typeof value === "string" ? value : JSON.stringify(value));
	return world;
};

describe("which flag a plugin gets", () => {
	test("approved only when channelsEnabled is exactly true and the plugin is listed with its marketplace", () => {
		expect(approvedChannels({ channelsEnabled: true, allowedChannelPlugins: [OURS] })).toEqual([CHANNEL_ID]);
		expect(approvedChannels({ channelsEnabled: false, allowedChannelPlugins: [OURS] })).toEqual([]);
		expect(approvedChannels({ channelsEnabled: "true", allowedChannelPlugins: [OURS] })).toEqual([]);
		expect(approvedChannels({ allowedChannelPlugins: [OURS] })).toEqual([]);
		expect(approvedChannels({ channelsEnabled: true })).toEqual([]);
		expect(approvedChannels({ channelsEnabled: true, allowedChannelPlugins: "telegram-hub" })).toEqual([]);
		expect(approvedChannels({ channelsEnabled: true, allowedChannelPlugins: [{ plugin: "telegram-hub" }, "x", null, { plugin: "a", marketplace: "b" }] })).toEqual(["a@b"]);
	});

	test("the one function: an approved plugin gets --channels, any other the development flag", () => {
		expect(channelFlag([CHANNEL_ID], CHANNEL_ID)).toBe("--channels");
		expect(channelFlag([], CHANNEL_ID)).toBe(DEV_FLAG);
		expect(channelFlag(["other@market"], CHANNEL_ID)).toBe(DEV_FLAG);
	});

	const facts = { platform: "linux" as const, cwd: "/work", session: "sid", account: "", mode: null, plugins: [CHANNEL_ID, "other@market"], cswap: null, terminal: "/usr/bin/term", tmux: null };
	const relay = { node: "/bin/node", script: "/hub/terminal/main.mjs", home: "/home/owner", transcript: null, claude: "/bin/claude" };
	const relayArgs = (command: string[] | null): string[] => JSON.parse(Buffer.from(command![2]!, "base64url").toString()).args;

	test("every launch line takes the flag per plugin, with or without the terminal relay", () => {
		const plain = buildLaunchCommand({ ...facts, approvedChannels: [CHANNEL_ID] })!;
		expect(plain.join(" ")).toContain(`--channels plugin:${CHANNEL_ID} ${DEV_FLAG} plugin:other@market --resume sid`);
		expect(relayArgs(buildLaunchCommand({ ...facts, approvedChannels: [CHANNEL_ID], relay }))).toEqual(["--channels", `plugin:${CHANNEL_ID}`, DEV_FLAG, "plugin:other@market", "--resume", "sid"]);
		expect(relayArgs(buildLaunchCommand({ ...facts, approvedChannels: [], relay }))).toEqual([DEV_FLAG, `plugin:${CHANNEL_ID}`, DEV_FLAG, "plugin:other@market", "--resume", "sid"]);
		expect(buildLaunchCommand({ ...facts, approvedChannels: [] })!.join(" ")).not.toContain("--channels");
	});

	// The real launcher: prepareLaunch reads the managed settings file and hands the plugins it approves to the launch line.
	const launcherFlag = async (managed: string | null): Promise<string | undefined> => {
		const h = createMemoryRuntime("windows");
		const id = "11111111-1111-1111-1111-111111111111";
		h.fs.directories.add("C:/work");
		h.fs.seed(`${h.runtime.home}/.raf/state.json`, JSON.stringify({ mode: "dev", paths: { repo: "/repo", hub: "/hub" }, features: { telegram: true }, records: {}, badPairs: [], pendingHubRestart: null }));
		seedFeature(h.fs, "/repo", { ...baseManifest(), name: "telegram", plugins: ["telegram-hub"] });
		seedHubManifest(h.fs, "/hub", "telegram-hub");
		for (const file of ["/hub/terminal/main.mjs", "/hub/terminal/node_modules/node-pty/package.json", "C:/bin/node.exe", "C:/bin/claude.cmd"]) h.fs.seed(file, "");
		if (managed !== null) h.fs.seed(MANAGED_SETTINGS, managed);
		const result = await prepareLaunch(h.runtime, { id, cwd: "C:/work", transcriptPath: "/transcript", startedAt: "2026-01-01", processes: [] }, "", null, null);
		expect(result.ok).toBe(true);
		return result.ok ? relayArgs(result.value)[0] : undefined;
	};

	test("the launcher reads the managed settings: approved, not approved, file absent, malformed", async () => {
		expect(await launcherFlag(APPROVED)).toBe("--channels");
		expect(await launcherFlag(JSON.stringify({ channelsEnabled: false, allowedChannelPlugins: [OURS] }))).toBe(DEV_FLAG);
		expect(await launcherFlag(JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [{ plugin: "telegram-hub", marketplace: "another" }] }))).toBe(DEV_FLAG);
		expect(await launcherFlag(null)).toBe(DEV_FLAG);
		expect(await launcherFlag("{ not json")).toBe(DEV_FLAG);
		expect(await launcherFlag("[]")).toBe(DEV_FLAG);
	});

	test("outside Windows nothing is read: the development flag stays", async () => {
		const h = createMemoryRuntime("linux");
		h.fs.seed(MANAGED_SETTINGS, APPROVED);
		expect(await readApprovedChannels(h.runtime)).toEqual([]);
		expect(await readApprovedChannels({ ...h.runtime, platform: "windows" })).toEqual([CHANNEL_ID]);
	});
});

describe("raf station allow-channel", () => {
	test("with no file it creates the file with the two keys through one elevated step, and records what it created", async () => {
		const world = createStationWorld();
		const result = await allowChannel(world.runtime, false);
		expect(result).toMatchObject({ ok: true, value: { mode: "allow", elevation: "done", approved: true } });
		expect(settingsOf(world)).toEqual({ channelsEnabled: true, allowedChannelPlugins: [OURS] });
		expect(world.channelSteps).toEqual([{ action: "Write", expected: "absent", content: world.managedSettings() ?? "" }]);
		expect(recordOf(world)).toMatchObject({ addedEntry: true, createdList: true, createdFile: true, enabledBefore: { present: false } });
	});

	test("the merge keeps every other key and every other approved plugin, in place", async () => {
		const original = { model: "opus", env: { A: "1" }, allowedChannelPlugins: [{ plugin: "other", marketplace: "m" }], channelsEnabled: false, hooks: { Stop: [] } };
		const world = withSettings(original);
		await allowChannel(world.runtime, false);
		const merged = settingsOf(world) as Record<string, unknown>;
		expect(merged).toEqual({ ...original, channelsEnabled: true, allowedChannelPlugins: [{ plugin: "other", marketplace: "m" }, OURS] });
		expect(Object.keys(merged)).toEqual(["model", "env", "allowedChannelPlugins", "channelsEnabled", "hooks"]);
		expect(world.channelSteps[0]?.expected).toMatch(/^[0-9a-f]{64}$/);
	});

	test("undo removes only raf's entry and the channelsEnabled it set, and gives back what the owner had", async () => {
		const original = { model: "opus", allowedChannelPlugins: [{ plugin: "other", marketplace: "m" }], channelsEnabled: false };
		const world = withSettings(original);
		await allowChannel(world.runtime, false);
		const undone = await allowChannel(world.runtime, true);
		expect(undone).toMatchObject({ ok: true, value: { mode: "undo", elevation: "done", approved: false } });
		expect(settingsOf(world)).toEqual(original);
		expect(recordOf(world)).toBeNull();
	});

	test("undo of a file raf created deletes it; a second undo has nothing to do", async () => {
		const world = createStationWorld();
		await allowChannel(world.runtime, false);
		await allowChannel(world.runtime, true);
		expect(world.managedSettings()).toBeUndefined();
		expect(world.channelSteps.map((step) => step.action)).toEqual(["Write", "Delete"]);
		const again = await allowChannel(world.runtime, true);
		expect(again).toMatchObject({ ok: true, value: { elevation: "not-needed" } });
		expect(world.channelSteps).toHaveLength(2);
	});

	test("undo keeps keys raf created but the owner added to since", async () => {
		const world = createStationWorld();
		await allowChannel(world.runtime, false);
		const now = settingsOf(world) as Record<string, unknown>;
		world.setManagedSettings(JSON.stringify({ ...now, model: "opus" }));
		await allowChannel(world.runtime, true);
		expect(settingsOf(world)).toEqual({ model: "opus" });
		expect(world.channelSteps.map((step) => step.action)).toEqual(["Write", "Write"]);
	});

	test("an approval the owner wrote by hand is left alone: allow changes nothing, undo removes nothing", async () => {
		const world = withSettings(APPROVED);
		expect(await allowChannel(world.runtime, false)).toMatchObject({ ok: true, value: { elevation: "not-needed", approved: true } });
		expect(await allowChannel(world.runtime, true)).toMatchObject({ ok: true, value: { elevation: "not-needed", approved: true } });
		expect(world.channelSteps).toEqual([]);
		expect(world.managedSettings()).toBe(APPROVED);
	});

	test("with channelsEnabled already true raf adds only its entry, and undo removes only that", async () => {
		const world = withSettings({ channelsEnabled: true });
		await allowChannel(world.runtime, false);
		expect(recordOf(world)).toMatchObject({ addedEntry: true, enabledBefore: null });
		await allowChannel(world.runtime, true);
		expect(settingsOf(world)).toEqual({ channelsEnabled: true });
	});

	test("a repeat finds the approval in place, asks for nothing and keeps the first record", async () => {
		const world = createStationWorld();
		await allowChannel(world.runtime, false);
		const record = world.harness.fs.files.get(RECORD);
		expect(await allowChannel(world.runtime, false)).toMatchObject({ ok: true, value: { elevation: "not-needed", approved: true } });
		expect(world.channelSteps).toHaveLength(1);
		expect(world.harness.fs.files.get(RECORD)).toBe(record);
	});

	test("a repeat that must write again (the owner switched channelsEnabled off) keeps the first record, so the undo still removes the entry", async () => {
		const world = createStationWorld();
		await allowChannel(world.runtime, false);
		const now = settingsOf(world) as Record<string, unknown>;
		world.setManagedSettings(JSON.stringify({ ...now, channelsEnabled: false }));
		expect(await allowChannel(world.runtime, false)).toMatchObject({ ok: true, value: { elevation: "done", approved: true } });
		expect(recordOf(world)).toMatchObject({ addedEntry: true, createdList: true, createdFile: true });
		await allowChannel(world.runtime, true);
		expect(world.managedSettings()).toBeUndefined();
	});

	test("a file that is not one JSON object, or whose plugin list is not a list, is refused untouched, with no elevated step", async () => {
		for (const text of ["{ not json", "[]", "", JSON.stringify({ allowedChannelPlugins: "telegram-hub" })]) {
			const world = withSettings(text);
			expect(await allowChannel(world.runtime, false)).toMatchObject({ ok: false, error: { code: "station-setup" } });
			// The undo reads the file first too; a valid object with a bad list but no record of raf's has nothing to undo.
			expect(await allowChannel(world.runtime, true)).toMatchObject({ ok: text.includes("allowedChannelPlugins") });
			expect(world.channelSteps).toEqual([]);
			expect(world.managedSettings()).toBe(text);
			expect(recordOf(world)).toBeNull();
		}
	});

	test("a file changed while the owner answered the prompt is not overwritten, and nothing is recorded", async () => {
		const world = withSettings({ model: "opus" });
		world.options.beforeChannelWrite = () => world.setManagedSettings(JSON.stringify({ model: "sonnet" }));
		const result = await allowChannel(world.runtime, false);
		expect(result).toMatchObject({ ok: false, error: { message: messagesFor("en").station.channelFileChanged() } });
		expect(settingsOf(world)).toEqual({ model: "sonnet" });
		expect(world.harness.fs.files.has(RECORD)).toBe(false);
	});

	test("a declined prompt or a failed write changes nothing and gives the earlier record back", async () => {
		const world = createStationWorld();
		world.options.declineUac = true;
		expect(await allowChannel(world.runtime, false)).toMatchObject({ ok: false, error: { code: "station-setup" } });
		expect(world.managedSettings()).toBeUndefined();
		expect(world.harness.fs.files.has(RECORD)).toBe(false);
		world.options.declineUac = false;
		const earlier = { addedEntry: true, enabledBefore: null, createdList: false, createdFile: false };
		world.harness.fs.seed(RECORD, JSON.stringify(earlier));
		world.options.channelWriteExit = 4;
		expect(await allowChannel(world.runtime, false)).toMatchObject({ ok: false, error: { message: messagesFor("en").station.channelWriteFailed("managed settings write failed") } });
		expect(recordOf(world)).toEqual(earlier);
		world.options.channelWriteExit = 0;
		expect(await allowChannel(world.runtime, false)).toMatchObject({ ok: true });
	});

	test("it refuses outside Windows and when the script is missing, and answers in the owner's language", async () => {
		const world = createStationWorld();
		expect(await allowChannel({ ...world.runtime, platform: "linux" }, false)).toMatchObject({ ok: false, error: { code: "station-unsupported" } });
		world.harness.fs.files.delete("/repo/scripts/station/channel-elevated.ps1");
		expect(await allowChannel(world.runtime, false)).toMatchObject({ ok: false, error: { code: "station-setup" } });
		const ru = createStationWorld();
		ru.runtime.language = "ru";
		ru.setManagedSettings("{ not json");
		const result = await allowChannel(ru.runtime, false);
		expect(result.ok ? "" : result.error.message).toContain(messagesFor("ru").station.channelFileInvalid("", "").slice(0, 20));
		expect(world.channelSteps).toEqual([]);
	});
});

describe("the commands", () => {
	const run = async (world: StationWorld, ...args: string[]): Promise<{ code: number; out: unknown }> => {
		const lines: string[] = [];
		const code = await runCli(args, (line) => lines.push(line), world.runtime);
		return { code, out: JSON.parse(lines.at(-1) ?? "null") };
	};

	test("allow-channel and --undo run through the command line; other arguments are usage errors", async () => {
		const world = createStationWorld();
		expect(await run(world, "station", "allow-channel")).toMatchObject({ code: 0, out: { mode: "allow", approved: true } });
		expect(await run(world, "station", "allow-channel", "--undo")).toMatchObject({ code: 0, out: { mode: "undo", approved: false } });
		for (const args of [["station", "allow-channel", "--force"], ["station", "allow-channel", "--undo", "--undo"]]) {
			expect(await run(world, ...args)).toMatchObject({ code: 1, out: { error: { code: "usage" } } });
		}
	});

	test("status shows whether the channel is approved and which flag a session gets", async () => {
		const world = createStationWorld();
		world.seedDefaults();
		const before = (await run(world, "station", "status")).out as { channel: unknown };
		expect(before.channel).toEqual({ approved: false, plugin: CHANNEL_ID, managedSettings: MANAGED_SETTINGS, flag: DEV_FLAG });
		world.setManagedSettings(APPROVED);
		const after = (await run(world, "station", "status")).out as { channel: unknown };
		expect(after.channel).toEqual({ approved: true, plugin: CHANNEL_ID, managedSettings: MANAGED_SETTINGS, flag: "--channels" });
		world.setManagedSettings("{ not json");
		expect(((await run(world, "station", "status")).out as { channel: { approved: boolean } }).channel.approved).toBe(false);
	});

	test("the checklist names allow-channel and its undo in both languages", async () => {
		const world = createStationWorld();
		for (const language of ["en", "ru"]) {
			const steps = ((await run(world, "station", "checklist", language)).out as { steps: string[] }).steps;
			const step = steps.find((line) => line.includes("raf station allow-channel") && !line.includes("--undo"));
			expect(step).toBeDefined();
			expect(steps.at(-1)).toContain("raf station allow-channel --undo");
		}
	});
});
