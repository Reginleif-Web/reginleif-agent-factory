import { describe, expect, test } from "bun:test";

import { runCli } from "../src/cli.js";
import { elevatedCommand, setupAutologon, SETUP_RECORD } from "../src/station-autologon.js";
import { messagesFor } from "../src/messages.js";
import { DOCKER_VALUE, RUN_KEY, STARTUP_APPROVED_KEY } from "../src/station-docker.js";
import { PASSWORDLESS_KEY, WINLOGON_KEY } from "../src/station-registry.js";
import { installStationTasks, LOCK_TASK_NAME, removeStationTasks, RESTORE_TASK_NAME, stationTasks, taskXml, utf16File } from "../src/station-tasks.js";
import { CANARY_PASSWORD, createStationWorld, STATION_ROOT, STATION_USER } from "./fakes/station-world.js";
import type { StationWorld } from "./fakes/station-world.js";

const FACTORY_TASK = "RigFactoryExecutor";
// The owner's Fast Startup switch: nothing of the station reads or writes it (the test proves that), so only the test names the key.
const POWER_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power";
const decodeUtf16 = (bytes: Uint8Array): string => Buffer.from(bytes.subarray(2)).toString("utf16le");
const dword = (world: StationWorld, key: string, name: string): string | undefined => world.registry.get(`${key}|${name}`);
// The owner's choice to lock the screen at boot (off by default, src/station-config.ts).
const lockOn = (world: StationWorld): StationWorld => {
	world.harness.fs.seed(`${STATION_ROOT}/station/config.json`, JSON.stringify({ lockAtBoot: true }));
	return world;
};

// Everything the setup could have left behind or sent anywhere: process calls, files, the answer.
const everything = (world: StationWorld, answer: unknown): string => [
	...world.calls,
	...[...world.harness.fs.files.entries()].map(([path, text]) => `${path}\n${text}`),
	...[...world.tasks.values()].map((bytes) => decodeUtf16(bytes)),
	JSON.stringify(answer),
].join("\n");

describe("the logon tasks", () => {
	const world = createStationWorld();
	const specs = stationTasks(world.runtime, "/repo/src/cli.ts", "PC\\tester");

	test("the lock task starts at the logon of this user, at normal priority and at once, as an interactive token with ordinary rights", () => {
		const xml = taskXml(specs[0]!);
		expect(xml).toContain("<LogonTrigger>");
		expect(xml).toContain("<UserId>PC\\tester</UserId>");
		expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
		expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
		expect(xml).toContain("<Priority>4</Priority>");
		expect(xml).not.toContain("<Delay>");
		expect(xml).toContain("<ExecutionTimeLimit>PT2M</ExecutionTimeLimit>");
	});

	test("both tasks run through conhost --headless, so no window is ever created", () => {
		for (const spec of specs) {
			expect(spec.command).toBe("C:\\Windows\\System32\\conhost.exe");
			expect(spec.args.startsWith("--headless \"/bun/bun\"".replaceAll("/", "\\"))).toBe(true);
		}
		expect(specs[0]?.args).toBe("--headless \"\\bun\\bun\" \"\\repo\\src\\cli.ts\" station lock-at-boot");
		expect(specs[1]?.args).toBe("--headless \"\\bun\\bun\" \"\\repo\\src\\cli.ts\" session restore");
	});

	test("the restore task starts a little later and may run long; the lock task has no delay", () => {
		expect(taskXml(specs[1]!)).toContain("<Delay>PT15S</Delay>");
		expect(taskXml(specs[1]!)).toContain("<ExecutionTimeLimit>PT1H</ExecutionTimeLimit>");
	});

	test("a compiled rig is its own program: no script path", () => {
		const compiled = stationTasks({ ...world.runtime, compiled: true, executablePath: "C:/rig/raf.exe" }, "/repo/src/cli.ts", "PC\\tester");
		expect(compiled[0]?.args).toBe("--headless \"C:\\rig\\raf.exe\" station lock-at-boot");
	});

	test("text from the user name or the path is escaped in the XML", () => {
		const xml = taskXml({ ...specs[0]!, userId: "A&B\\<x>", args: "--headless \"C:\\a&b\"" });
		expect(xml).toContain("A&amp;B\\&lt;x&gt;");
		expect(xml).toContain("&quot;C:\\a&amp;b&quot;");
	});

	test("the file is UTF-16 with a byte order mark, as schtasks reads it", () => {
		const bytes = utf16File(taskXml(specs[0]!));
		expect([bytes[0], bytes[1]]).toEqual([0xff, 0xfe]);
		expect(decodeUtf16(bytes)).toStartWith("<?xml version=\"1.0\" encoding=\"UTF-16\"?>");
	});

	test("lockAtBoot false (the default): install registers only the restore task, and deletes a lock task that exists", async () => {
		const w = createStationWorld();
		const first = await installStationTasks(w.runtime);
		expect(first).toEqual({ ok: true, value: { lock: "disabled", restore: "enabled", factory: "disabled" } });
		expect(w.calls.some((call) => call.includes(LOCK_TASK_NAME) && call.startsWith("schtasks /Create"))).toBe(false);
		expect([...w.tasks.keys()]).toEqual([RESTORE_TASK_NAME]);
		// A lock task left by an earlier install (or disabled by hand) goes away; the other task stays.
		w.tasks.set(LOCK_TASK_NAME, new Uint8Array());
		expect(await installStationTasks(w.runtime)).toEqual(first);
		expect(w.calls.some((call) => call.startsWith(`schtasks /Delete /TN ${LOCK_TASK_NAME}`))).toBe(true);
		expect([...w.tasks.keys()]).toEqual([RESTORE_TASK_NAME]);
	});

	test("lockAtBoot true registers the lock task again; a settings file that is refused stops the install", async () => {
		const w = lockOn(createStationWorld());
		expect(await installStationTasks(w.runtime)).toMatchObject({ ok: true, value: { lock: "enabled", restore: "enabled" } });
		w.harness.fs.seed(`${STATION_ROOT}/station/config.json`, JSON.stringify({ lockAtBoot: "yes" }));
		expect(await installStationTasks(w.runtime)).toMatchObject({ ok: false, error: { code: "station-config" } });
		expect([...w.tasks.keys()].sort()).toEqual([LOCK_TASK_NAME, RESTORE_TASK_NAME]);
	});

	test("install registers both tasks from XML, reports the factory's state without touching it, and a repeat changes nothing", async () => {
		const w = lockOn(createStationWorld());
		const first = await installStationTasks(w.runtime);
		expect(first).toEqual({ ok: true, value: { lock: "enabled", restore: "enabled", factory: "disabled" } });
		const creates = w.calls.filter((call) => call.startsWith("schtasks /Create"));
		expect(creates.map((call) => call.split(" ").slice(0, 5).join(" "))).toEqual([`schtasks /Create /TN ${LOCK_TASK_NAME} /XML`, `schtasks /Create /TN ${RESTORE_TASK_NAME} /XML`]);
		expect(w.calls.some((call) => call.includes(FACTORY_TASK) && !call.startsWith("schtasks /Query"))).toBe(false);
		const bytes = w.tasks.get(LOCK_TASK_NAME);
		expect(bytes && decodeUtf16(bytes)).toContain("station lock-at-boot");
		const second = await installStationTasks(w.runtime);
		expect(second).toEqual(first);
		expect([...w.tasks.keys()].sort()).toEqual([LOCK_TASK_NAME, RESTORE_TASK_NAME]);
	});

	test("the factory's own task is reported as it is", async () => {
		const w = createStationWorld();
		w.tasks.set(FACTORY_TASK, new Uint8Array());
		expect(await installStationTasks(w.runtime)).toMatchObject({ ok: true, value: { factory: "enabled" } });
		expect(await removeStationTasks(w.runtime)).toEqual({ ok: true, value: { lock: "disabled", restore: "disabled", factory: "enabled" } });
		expect(w.tasks.has(FACTORY_TASK)).toBe(true);
	});

	test("without a raf state the tasks are refused", async () => {
		const w = createStationWorld();
		w.harness.fs.files.delete(`${STATION_ROOT}/state.json`);
		expect(await installStationTasks(w.runtime)).toMatchObject({ ok: false, error: { code: "station-tasks" } });
		expect(w.tasks.size).toBe(0);
	});
});

describe("the one-time setup, through a fake command runner", () => {
	test("the first run asks for administrator rights once, sets everything and registers the tasks", async () => {
		const world = lockOn(createStationWorld());
		world.seedDefaults();
		const result = await setupAutologon(world.runtime, false);
		expect(world.elevated).toEqual([{ mode: "Setup", flags: ["-DisablePasswordless", "-RunAutologon"], restore: {} }]);
		expect(result).toMatchObject({ ok: true, value: {
			mode: "setup", user: STATION_USER, elevation: "done",
			helloOnlySignIn: { before: 2, after: 0 },
			autologon: { before: false, after: true, user: STATION_USER },
			tasks: { lock: "enabled", restore: "enabled" },
		} });
		expect(JSON.parse(world.harness.fs.files.get(`${STATION_ROOT}/station/${SETUP_RECORD}`) ?? "{}")).toMatchObject({ passwordlessBefore: 2 });
	});

	test("Fast Startup is the owner's: the setup neither reads, changes nor records it", async () => {
		const world = createStationWorld();
		world.seedDefaults();
		world.setReg(POWER_KEY, "HiberbootEnabled", "0x1");
		const result = await setupAutologon(world.runtime, false);
		await setupAutologon(world.runtime, true);
		expect(world.reads.some((read) => read.includes("Power") || read.includes("Hiberboot"))).toBe(false);
		expect(world.elevated.every((step) => step.flags.every((flag) => !/FastStartup/.test(flag)) && Object.keys(step.restore).every((key) => !/FastStartup/.test(key)))).toBe(true);
		expect(world.registry.get(`${POWER_KEY}|HiberbootEnabled`)).toBe("0x1");
		expect(JSON.stringify(result)).not.toMatch(/fastStartup/i);
		expect(world.calls.some((call) => /Hiberboot|DisableFastStartup|RestoreFastStartup/.test(call))).toBe(false);
	});

	test("a repeat finds everything set, asks for nothing and keeps the first record of the old values", async () => {
		const world = lockOn(createStationWorld());
		world.seedDefaults();
		await setupAutologon(world.runtime, false);
		const second = await setupAutologon(world.runtime, false);
		expect(world.elevated).toHaveLength(1);
		expect(second).toMatchObject({ ok: true, value: { elevation: "not-needed", autologon: { before: true, after: true } } });
		expect(JSON.parse(world.harness.fs.files.get(`${STATION_ROOT}/station/${SETUP_RECORD}`) ?? "{}")).toMatchObject({ passwordlessBefore: 2 });
		expect([...world.tasks.keys()].sort()).toEqual([LOCK_TASK_NAME, RESTORE_TASK_NAME]);
	});

	test("a machine that never had the Hello-only switch is asked only for autologon", async () => {
		const world = createStationWorld();
		await setupAutologon(world.runtime, false);
		expect(world.elevated.map((step) => step.flags)).toEqual([["-RunAutologon"]]);
	});

	test("undo switches autologon off, puts the old values back, removes the tasks and the record; a second undo does nothing", async () => {
		const world = lockOn(createStationWorld());
		world.seedDefaults();
		await setupAutologon(world.runtime, false);
		const undone = await setupAutologon(world.runtime, true);
		expect(world.elevated[1]).toEqual({ mode: "Undo", flags: ["-RunAutologon"], restore: { RestorePasswordless: "2" } });
		expect(undone).toMatchObject({ ok: true, value: {
			mode: "undo", elevation: "done",
			helloOnlySignIn: { before: 0, after: 2 },
			autologon: { before: true, after: false },
			tasks: { lock: "disabled", restore: "disabled" },
		} });
		expect(dword(world, WINLOGON_KEY, "AutoAdminLogon")).toBe("0");
		expect(dword(world, PASSWORDLESS_KEY, "DevicePasswordLessBuildVersion")).toBe("0x2");
		expect(world.harness.fs.files.has(`${STATION_ROOT}/station/${SETUP_RECORD}`)).toBe(false);
		expect(world.tasks.size).toBe(0);
		const again = await setupAutologon(world.runtime, true);
		expect(world.elevated).toHaveLength(2);
		expect(again).toMatchObject({ ok: true, value: { elevation: "not-needed", autologon: { before: false, after: false } } });
	});

	test("a declined administrator prompt is an error that changed nothing: no tasks, and the old values stay recorded for a retry", async () => {
		const world = createStationWorld();
		world.seedDefaults();
		world.options.declineUac = true;
		expect(await setupAutologon(world.runtime, false)).toMatchObject({ ok: false, error: { code: "station-setup" } });
		expect(world.tasks.size).toBe(0);
		expect(dword(world, PASSWORDLESS_KEY, "DevicePasswordLessBuildVersion")).toBe("0x2");
		world.options.declineUac = false;
		expect(await setupAutologon(world.runtime, false)).toMatchObject({ ok: true });
	});

	test("an Autologon window closed without Enable is an error, not a success", async () => {
		const world = createStationWorld();
		world.options.cancelAutologon = true;
		const result = await setupAutologon(world.runtime, false);
		expect(result).toMatchObject({ ok: false, error: { code: "station-setup" } });
		expect(world.tasks.size).toBe(0);
	});

	test("a retry after a cancelled Autologon window keeps the first record of the old values, so the undo still restores them", async () => {
		const world = createStationWorld();
		world.seedDefaults();
		world.options.cancelAutologon = true;
		await setupAutologon(world.runtime, false);
		// The first attempt already switched the two values off; the retry must not take those for the originals.
		expect(dword(world, PASSWORDLESS_KEY, "DevicePasswordLessBuildVersion")).toBe("0x0");
		world.options.cancelAutologon = false;
		expect(await setupAutologon(world.runtime, false)).toMatchObject({ ok: true });
		await setupAutologon(world.runtime, true);
		expect(world.elevated.at(-1)?.restore).toEqual({ RestorePasswordless: "2" });
	});

	test("it refuses outside Windows and when the script is missing", async () => {
		const world = createStationWorld();
		expect(await setupAutologon({ ...world.runtime, platform: "linux" }, false)).toMatchObject({ ok: false, error: { code: "station-unsupported" } });
		world.harness.fs.files.delete("/repo/scripts/station/setup-elevated.ps1");
		expect(await setupAutologon(world.runtime, false)).toMatchObject({ ok: false, error: { code: "station-setup" } });
		expect(world.elevated).toEqual([]);
	});

	test("canary: the password is in the registry and the environment, and appears in no argument, file, log, event or answer, setup or undo", async () => {
		const world = createStationWorld();
		world.seedDefaults();
		expect(world.registry.get(`${WINLOGON_KEY}|DefaultPassword`)).toBe(CANARY_PASSWORD);
		const setup = await setupAutologon(world.runtime, false);
		const undo = await setupAutologon(world.runtime, true);
		await installStationTasks(world.runtime);
		const text = everything(world, [setup, undo]);
		expect(text).not.toContain(CANARY_PASSWORD);
		// No query names the password value, and no step is given a password-like argument.
		expect(world.reads.some((read) => read.includes("DefaultPassword"))).toBe(false);
		expect(world.calls.filter((call) => call.startsWith("powershell.exe")).every((call) => !/-Password\b/i.test(call))).toBe(true);
		// The environment of no child process carries it: the runner passes none of the caller's variables on.
		expect(world.calls.some((call) => call.includes("AUTOLOGON_PASSWORD"))).toBe(false);
	});

	test("the elevated command names the script, the mode and the user in quoted arguments, and ends with the script's exit code", () => {
		const text = elevatedCommand("/repo/scripts/station/setup-elevated.ps1", "PC\\tester", "Setup", ["-RunAutologon"], { passwordless: null });
		expect(text).toContain("-Verb RunAs -Wait -PassThru -WindowStyle Hidden");
		expect(text).toContain("'\"\\repo\\scripts\\station\\setup-elevated.ps1\"'");
		expect(text).toContain("'-Mode','Setup','-UserName','\"PC\\tester\"','-RunAutologon'");
		expect(text).toContain("exit $p.ExitCode");
		expect(text).toContain("exit 9");
	});
});

describe("the commands", () => {
	const run = async (world: StationWorld, ...args: string[]): Promise<{ code: number; out: unknown }> => {
		const lines: string[] = [];
		const code = await runCli(args, (line) => lines.push(line), world.runtime);
		return { code, out: JSON.parse(lines.at(-1) ?? "null") };
	};

	test("the owner's checklist is five to nine plain steps in each language", async () => {
		const world = createStationWorld();
		for (const language of ["en", "ru"]) {
			const { out } = await run(world, "station", "checklist", language);
			const steps = (out as { steps: string[] }).steps;
			expect(steps.length).toBeGreaterThanOrEqual(5);
			expect(steps.length).toBeLessThanOrEqual(9);
			expect(steps.join("\n")).toContain("Start Docker Desktop when you sign in");
			expect(steps.join("\n")).toContain("raf station setup-autologon");
			expect(steps.join("\n")).toContain("--undo");
		}
	});

	test("the checklist's restart step does not promise a lock (the lock is off by the owner's choice)", async () => {
		const world = createStationWorld();
		for (const language of ["en", "ru"]) {
			const { out } = await run(world, "station", "checklist", language);
			const step = (out as { steps: string[] }).steps[7] ?? "";
			expect(step).toContain("Telegram");
			expect(step.toLowerCase()).not.toMatch(/lock|\u0437\u0430\u0431\u043b\u043e\u043a|pin|\u0440\u0430\u0437\u0431\u043b\u043e\u043a/);
		}
	});

	test("unknown station arguments and unknown restore flags are usage errors", async () => {
		const world = createStationWorld();
		for (const args of [["station"], ["station", "nope"], ["station", "setup-autologon", "--password", "x"], ["station", "install", "--undo"], ["session", "restore", "--bogus"], ["session", "restore", "--force", "--force"]]) {
			const { code, out } = await run(world, ...args);
			expect(code).toBe(1);
			expect(out).toMatchObject({ error: { code: "usage" } });
		}
	});

	test("status shows the sign-in settings, the boot, the tasks and the settings in force", async () => {
		const world = createStationWorld();
		world.seedDefaults();
		const { code, out } = await run(world, "station", "status");
		expect(code).toBe(0);
		expect(out).toMatchObject({ autologon: { enabled: false }, helloOnlySignIn: 2, boot: { at: "2026-12-03T09:00:00.000Z" }, tasks: { lock: "disabled", restore: "disabled" }, settings: { restoreMax: 6, restoreMaxAgeHours: 48 } });
		expect(JSON.stringify(out)).not.toContain(CANARY_PASSWORD);
	});

	// Docker Desktop's own setting (src/station-docker.ts): the status reads it and warns only when the factory feature is on.
	const DOCKER_SETTINGS = "/appdata/Docker/settings-store.json";
	// `run`: the Run entry exists (default); `approved`: the StartupApproved value as hex (undefined: no value, the enabled default).
	type DockerSwitches = { factory: boolean; settings?: string; run?: boolean; approved?: string; language?: string };
	const dockerStatus = async (options: DockerSwitches) => {
		const world = createStationWorld();
		world.seedDefaults();
		world.harness.environment.set("APPDATA", "/appdata");
		if (options.factory) world.harness.fs.seed(`${STATION_ROOT}/state.json`, JSON.stringify({ mode: "dev", paths: { repo: "/repo", hub: "/hub" }, features: { factory: true }, records: {}, badPairs: [], pendingHubRestart: null }));
		if (options.settings !== undefined) world.harness.fs.seed(DOCKER_SETTINGS, options.settings);
		if (options.run !== false) world.setReg(RUN_KEY, DOCKER_VALUE, "\"C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe\" -Autostart");
		if (options.approved !== undefined) world.setReg(STARTUP_APPROVED_KEY, DOCKER_VALUE, `bin:${options.approved}`);
		if (options.language === "ru") world.runtime = { ...world.runtime, language: "ru" };
		return (await run(world, "station", "status")).out as { docker: { autoStart: string; reason: string }; warnings: string[] };
	};
	const ENABLED = "020000000000000000000000";
	const DISABLED = "030000000000000000000000";
	const ON = JSON.stringify({ AutoStart: true });

	test("status warns when Docker Desktop will not start at logon, naming the failing switch and how to turn it on", async () => {
		// This morning's defect: AutoStart true, the Run entry present, but the Windows Startup-apps toggle had disabled it (first byte 03).
		const startupOff = await dockerStatus({ factory: true, settings: ON, approved: DISABLED });
		expect(startupOff).toMatchObject({ docker: { autoStart: "off", reason: "startup-disabled" } });
		expect(startupOff.warnings).toEqual([messagesFor("en").station.dockerAutostartOff("startup-disabled")]);
		expect(startupOff.warnings[0]).toContain("Task Manager, Startup apps");
		expect(startupOff.warnings[0]).toContain("Enable");
		const runMissing = await dockerStatus({ factory: true, settings: ON, run: false });
		expect(runMissing).toMatchObject({ docker: { autoStart: "off", reason: "run-missing" } });
		expect(runMissing.warnings[0]).toContain("Start Docker Desktop when you sign in");
		const settingOff = await dockerStatus({ factory: true, settings: JSON.stringify({ AutoStart: false }), approved: ENABLED });
		expect(settingOff).toMatchObject({ docker: { autoStart: "off", reason: "autostart-off" } });
		expect(settingOff.warnings[0]).toContain("will not start at logon");
		expect(settingOff.warnings[0]).toContain("Start Docker Desktop when you sign in");
	});

	test("the warning is translated: the Russian text comes from the catalog", async () => {
		const ru = messagesFor("ru").station;
		const result = await dockerStatus({ factory: true, settings: ON, approved: DISABLED, language: "ru" });
		expect(result.warnings).toEqual([ru.dockerAutostartOff("startup-disabled")]);
		expect(ru.dockerAutostartOff("startup-disabled")).not.toBe(messagesFor("en").station.dockerAutostartOff("startup-disabled"));
	});

	test("an unreadable switch is unknown, an off switch wins over an unreadable one, all three on is quiet", async () => {
		expect(await dockerStatus({ factory: true })).toMatchObject({ docker: { autoStart: "unknown", reason: "autostart-unreadable" }, warnings: [expect.stringContaining("may not start at logon")] });
		expect(await dockerStatus({ factory: true, settings: "{ not json" })).toMatchObject({ docker: { autoStart: "unknown", reason: "autostart-unreadable" } });
		expect(await dockerStatus({ factory: true, settings: ON, approved: "zz" })).toMatchObject({ docker: { autoStart: "unknown", reason: "startup-unreadable" } });
		expect(await dockerStatus({ factory: true, run: false })).toMatchObject({ docker: { autoStart: "off", reason: "run-missing" } });
		expect(await dockerStatus({ factory: true, settings: ON })).toMatchObject({ docker: { autoStart: "on", reason: "ok" }, warnings: [] });
		// An even first byte other than 02 is also enabled (06 is seen on real machines); an odd one is disabled.
		expect(await dockerStatus({ factory: true, settings: ON, approved: "060000000000000000000000" })).toMatchObject({ docker: { autoStart: "on" } });
		expect(await dockerStatus({ factory: true, settings: ON, approved: ENABLED })).toMatchObject({ docker: { autoStart: "on" } });
	});

	test("without the factory feature the Docker switches are reported but never a warning", async () => {
		expect(await dockerStatus({ factory: false, settings: ON, approved: DISABLED })).toMatchObject({ docker: { autoStart: "off", reason: "startup-disabled" }, warnings: [] });
	});

	test("a settings file with a wrong value is refused with the key named", async () => {
		const world = createStationWorld();
		world.harness.fs.seed(`${STATION_ROOT}/station/config.json`, JSON.stringify({ restoreMax: -1 }));
		const { code, out } = await run(world, "station", "status");
		expect(code).toBe(1);
		expect(JSON.stringify(out)).toContain("restoreMax");
	});
});
