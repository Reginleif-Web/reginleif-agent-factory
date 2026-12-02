import type { RuntimePorts } from "./ports.js";
import type { ApiResult } from "./output.js";

import { atomicWrite, joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, FACTORY_AUTOSTART } from "./output.js";
import { layoutOf } from "./factory-release.js";
import { errorText } from "./result.js";
import { readState } from "./state.js";

export const AUTOSTART_TASK_NAME = "RigFactoryExecutor";
export const AUTOSTART_UNIT_NAME = "rig-factory-executor.service";
export type AutostartState = "enabled" | "disabled" | "unsupported";

const WINDOWS_SEPARATOR = /\//gu;

const backslashed = (path: string): string => path.replace(WINDOWS_SEPARATOR, "\\");

// The Windows launcher: the Scheduled Task runs this file at logon; it starts `rig factory start`, which detaches the executor.
// `cli` is the script bun runs; null when the executable is a compiled rig, which takes the command directly.
export const launcherText = (executable: string, cli: string | null): string =>
	`@echo off\r\n"${backslashed(executable)}" ${cli === null ? "" : `"${backslashed(cli)}" `}factory start\r\nexit /b %ERRORLEVEL%\r\n`;

// The task action is the launcher path with the quotes schtasks needs for a path that may hold spaces.
export const taskCreateArguments = (launcher: string): string[] =>
	["/Create", "/TN", AUTOSTART_TASK_NAME, "/SC", "ONLOGON", "/TR", `"${backslashed(launcher)}"`, "/RL", "LIMITED", "/F"];

export const taskDeleteArguments = (): string[] => ["/Delete", "/TN", AUTOSTART_TASK_NAME, "/F"];
export const taskQueryArguments = (): string[] => ["/Query", "/TN", AUTOSTART_TASK_NAME];

// A systemd user service: started with the user's session, `rig factory start` detaches the executor, so the unit is a
// one-shot that stays "active" after the start command returns.
export const unitText = (executable: string, cli: string | null): string => [
	"[Unit]",
	"Description=Rig factory executor",
	"",
	"[Service]",
	"Type=oneshot",
	"RemainAfterExit=yes",
	`ExecStart=${executable} ${cli === null ? "" : `${cli} `}factory start`,
	"",
	"[Install]",
	"WantedBy=default.target",
	"",
].join("\n");

const unitPath = (runtime: RuntimePorts): string => joinPath(runtime.home, ".config", "systemd", "user", AUTOSTART_UNIT_NAME);

// The Rig CLI entry of the repository this Rig runs from; the launcher, the unit and the supervisor all start `raf` through it.
export const cliPath = async (runtime: RuntimePorts): Promise<string | null> => {
	const state = await readState(runtime.fs, runtime.dataRoot, messagesFor(runtime.language));
	return state.ok ? runtime.resolvePath(state.value.paths.repo, "src", "cli.ts") : null;
};

const failure = (runtime: RuntimePorts, detail: string): ApiResult<never> => apiFail(FACTORY_AUTOSTART, messagesFor(runtime.language).factory.autostartFailed(detail));

const runProgram = async (runtime: RuntimePorts, program: string, args: string[]): Promise<string | null> => {
	const run = await runtime.process.run(program, args);
	if (!run.ok) return run.error;
	return run.value.exitCode === 0 ? null : (run.value.stderr.trim() || run.value.stdout.trim());
};

const applyWindows = async (runtime: RuntimePorts, enabled: boolean, cli: string): Promise<ApiResult<AutostartState>> => {
	const layout = layoutOf(runtime);
	if (!enabled) {
		if ((await autostartStatus(runtime)) === "disabled") return apiOk("disabled");
		const failed = await runProgram(runtime, "schtasks", taskDeleteArguments());
		return failed === null ? apiOk("disabled") : failure(runtime, failed);
	}
	const written = await atomicWrite(runtime.fs, layout.launcher, launcherText(runtime.executablePath, runtime.compiled ? null : cli), messagesFor(runtime.language));
	if (!written.ok) return failure(runtime, written.error);
	const failed = await runProgram(runtime, "schtasks", taskCreateArguments(layout.launcher));
	return failed === null ? apiOk("enabled") : failure(runtime, failed);
};

const applyLinux = async (runtime: RuntimePorts, enabled: boolean, cli: string): Promise<ApiResult<AutostartState>> => {
	const path = unitPath(runtime);
	if (!enabled) {
		if ((await autostartStatus(runtime)) === "disabled") return apiOk("disabled");
		const disabled = await runProgram(runtime, "systemctl", ["--user", "disable", AUTOSTART_UNIT_NAME]);
		if (disabled !== null) return failure(runtime, disabled);
		try { await runtime.fs.remove(path); } catch (error) { return failure(runtime, errorText(error)); }
		return apiOk("disabled");
	}
	const written = await atomicWrite(runtime.fs, path, unitText(runtime.executablePath, runtime.compiled ? null : cli), messagesFor(runtime.language));
	if (!written.ok) return failure(runtime, written.error);
	const reloaded = await runProgram(runtime, "systemctl", ["--user", "daemon-reload"]);
	if (reloaded !== null) return failure(runtime, reloaded);
	const enabledResult = await runProgram(runtime, "systemctl", ["--user", "enable", AUTOSTART_UNIT_NAME]);
	return enabledResult === null ? apiOk("enabled") : failure(runtime, enabledResult);
};

export const autostartStatus = async (runtime: RuntimePorts): Promise<AutostartState> => {
	if (runtime.platform === "windows") {
		const run = await runtime.process.run("schtasks", taskQueryArguments());
		return run.ok && run.value.exitCode === 0 ? "enabled" : "disabled";
	}
	if (runtime.platform === "linux") {
		if ((await runtime.fs.stat(unitPath(runtime))) === null) return "disabled";
		const run = await runtime.process.run("systemctl", ["--user", "is-enabled", AUTOSTART_UNIT_NAME]);
		return run.ok && run.value.exitCode === 0 ? "enabled" : "disabled";
	}
	return "unsupported";
};

// Turns the executor's start after logon on or off. A failure leaves the installed release alone.
export const applyAutostart = async (runtime: RuntimePorts, enabled: boolean): Promise<ApiResult<AutostartState>> => {
	if (runtime.platform === "darwin") return apiOk("unsupported");
	const cli = await cliPath(runtime);
	if (cli === null) return failure(runtime, "state");
	return runtime.platform === "windows" ? await applyWindows(runtime, enabled, cli) : await applyLinux(runtime, enabled, cli);
};
