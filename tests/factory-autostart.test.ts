import { describe, expect, test } from "bun:test";

import {
	applyAutostart, AUTOSTART_TASK_NAME, AUTOSTART_UNIT_NAME, autostartStatus, launcherText, taskCreateArguments, taskDeleteArguments, taskQueryArguments, unitText,
} from "../src/factory-autostart.js";
import { createFactoryWorld, WORLD_HOME, WORLD_ROOT } from "./fakes/factory-world.js";

const UNIT_PATH = `${WORLD_HOME}/.config/systemd/user/${AUTOSTART_UNIT_NAME}`;

describe("autostart text", () => {
	test("the Windows task starts at logon, with limited rights, from the launcher path", () => {
		expect(taskCreateArguments("C:/Users/x/.agent-rig/factory/executor-start.cmd")).toEqual([
			"/Create", "/TN", "RigFactoryExecutor", "/SC", "ONLOGON", "/TR", "\"C:\\Users\\x\\.agent-rig\\factory\\executor-start.cmd\"", "/RL", "LIMITED", "/F",
		]);
		expect(taskDeleteArguments()).toEqual(["/Delete", "/TN", AUTOSTART_TASK_NAME, "/F"]);
		expect(taskQueryArguments()).toEqual(["/Query", "/TN", AUTOSTART_TASK_NAME]);
	});

	test("the launcher runs `rig factory start` with the Bun and the CLI of this Rig", () => {
		expect(launcherText("C:/bun/bun.exe", "C:/rig/src/cli.ts")).toBe("@echo off\r\n\"C:\\bun\\bun.exe\" \"C:\\rig\\src\\cli.ts\" factory start\r\nexit /b %ERRORLEVEL%\r\n");
	});

	test("the systemd user unit is a one-shot that stays active and is wanted by the default target", () => {
		expect(unitText("/bun/bun", "/repo/src/cli.ts")).toBe([
			"[Unit]", "Description=Rig factory executor", "", "[Service]", "Type=oneshot", "RemainAfterExit=yes",
			"ExecStart=/bun/bun /repo/src/cli.ts factory start", "", "[Install]", "WantedBy=default.target", "",
		].join("\n"));
	});
});

describe("applyAutostart on Windows", () => {
	test("enable writes the launcher and registers the task; the status reads it back", async () => {
		const world = createFactoryWorld("windows");
		expect(await autostartStatus(world.runtime)).toBe("disabled");
		expect(await applyAutostart(world.runtime, true)).toEqual({ ok: true, value: "enabled" });
		expect(world.tasks.has(AUTOSTART_TASK_NAME)).toBe(true);
		expect(world.harness.fs.files.get(`${WORLD_ROOT}/executor-start.cmd`)).toBe(launcherText("/bun/bun", "/repo/src/cli.ts"));
		expect(world.calls.some((call) => call.startsWith("schtasks /Create /TN RigFactoryExecutor /SC ONLOGON"))).toBe(true);
		expect(await autostartStatus(world.runtime)).toBe("enabled");
	});

	test("disable deletes the task, and is a no-op when there is none", async () => {
		const world = createFactoryWorld("windows");
		expect(await applyAutostart(world.runtime, false)).toEqual({ ok: true, value: "disabled" });
		expect(world.calls.some((call) => call.startsWith("schtasks /Delete"))).toBe(false);
		await applyAutostart(world.runtime, true);
		expect(await applyAutostart(world.runtime, false)).toEqual({ ok: true, value: "disabled" });
		expect(world.tasks.size).toBe(0);
	});

	test("without a Rig state there is no CLI path and the autostart fails", async () => {
		const world = createFactoryWorld("windows", { state: false });
		expect(await applyAutostart(world.runtime, true)).toMatchObject({ ok: false, error: { code: "factory-autostart" } });
		expect(world.tasks.size).toBe(0);
	});

	test("a failing schtasks is reported as an autostart failure", async () => {
		const world = createFactoryWorld("windows");
		const failing = { ...world.runtime, process: { ...world.runtime.process, run: async () => ({ ok: true as const, value: { stdout: "", stderr: "access denied", exitCode: 1 } }) } };
		expect(await applyAutostart(failing, true)).toMatchObject({ ok: false, error: { code: "factory-autostart" } });
	});
});

describe("applyAutostart on Linux and elsewhere", () => {
	test("enable writes the unit, reloads systemd and enables it", async () => {
		const world = createFactoryWorld("linux");
		expect(await applyAutostart(world.runtime, true)).toEqual({ ok: true, value: "enabled" });
		expect(world.harness.fs.files.get(UNIT_PATH)).toBe(unitText("/bun/bun", "/repo/src/cli.ts"));
		const systemctl = world.calls.filter((call) => call.startsWith("systemctl"));
		expect(systemctl.slice(0, 2)).toEqual(["systemctl --user daemon-reload", `systemctl --user enable ${AUTOSTART_UNIT_NAME}`]);
		expect(await autostartStatus(world.runtime)).toBe("enabled");
	});

	test("disable disables the unit and removes its file", async () => {
		const world = createFactoryWorld("linux");
		await applyAutostart(world.runtime, true);
		expect(await applyAutostart(world.runtime, false)).toEqual({ ok: true, value: "disabled" });
		expect(world.harness.fs.files.has(UNIT_PATH)).toBe(false);
		expect(world.units.size).toBe(0);
		expect(await autostartStatus(world.runtime)).toBe("disabled");
	});

	test("macOS is reported unsupported and nothing is written", async () => {
		const world = createFactoryWorld("darwin");
		expect(await applyAutostart(world.runtime, true)).toEqual({ ok: true, value: "unsupported" });
		expect(await autostartStatus(world.runtime)).toBe("unsupported");
		expect(world.harness.fs.operations).toEqual([]);
	});
});
