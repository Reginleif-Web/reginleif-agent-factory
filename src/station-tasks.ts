import type { ApiResult } from "./output.js";
import type { RuntimePorts } from "./ports.js";
import type { AutostartState } from "./factory-autostart.js";

import { autostartStatus, cliPath } from "./factory-autostart.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, STATION_CONFIG, STATION_TASKS } from "./output.js";
import { errorText } from "./result.js";
import { readStationConfig, stationFile } from "./station-config.js";

// The two logon tasks of the unattended station. Both run as the signed-in user with an interactive token and ordinary rights (no
// administrator step), so `raf station install` needs no UAC. The factory has its own task (`raf factory install`, factory-autostart.ts);
// this file does not register or change it, it only reports its state.

export const LOCK_TASK_NAME = "RigStationLock";
export const RESTORE_TASK_NAME = "RigStationRestore";
// "absent": no such task. "disabled": the task exists and its owner turned it off (in Task Scheduler or with schtasks).
export type TaskState = "enabled" | "disabled" | "absent";

export type TaskSpec = {
	name: string;
	description: string;
	userId: string;
	command: string;
	args: string;
	// Windows Task Scheduler priority, 0 (highest) to 10. The default, 7, runs the task below normal priority; the lock must not wait behind the logon rush.
	priority: number;
	// The trigger's delay (ISO 8601 duration), or null for none.
	delay: string | null;
	// The longest the task may run (ISO 8601 duration).
	limit: string;
};

const xmlEscape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");

// The task as XML, because only XML can state a trigger for this user alone, a priority and a delay (`schtasks /Create` flags cannot). The
// program is `conhost.exe --headless`, which runs the command with no console window at all: a logon task that starts a console program
// otherwise shows a window for as long as the program runs, and the whole point of the lock is a desktop that is seen as briefly as possible.
export const taskXml = (spec: TaskSpec): string => [
	"<?xml version=\"1.0\" encoding=\"UTF-16\"?>",
	"<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">",
	`  <RegistrationInfo><Description>${xmlEscape(spec.description)}</Description></RegistrationInfo>`,
	"  <Triggers>",
	"    <LogonTrigger>",
	"      <Enabled>true</Enabled>",
	`      <UserId>${xmlEscape(spec.userId)}</UserId>`,
	...(spec.delay === null ? [] : [`      <Delay>${spec.delay}</Delay>`]),
	"    </LogonTrigger>",
	"  </Triggers>",
	"  <Principals>",
	"    <Principal id=\"Author\">",
	`      <UserId>${xmlEscape(spec.userId)}</UserId>`,
	"      <LogonType>InteractiveToken</LogonType>",
	"      <RunLevel>LeastPrivilege</RunLevel>",
	"    </Principal>",
	"  </Principals>",
	"  <Settings>",
	"    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
	"    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
	"    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
	"    <AllowHardTerminate>true</AllowHardTerminate>",
	"    <StartWhenAvailable>false</StartWhenAvailable>",
	"    <AllowStartOnDemand>true</AllowStartOnDemand>",
	"    <Enabled>true</Enabled>",
	"    <Hidden>false</Hidden>",
	`    <ExecutionTimeLimit>${spec.limit}</ExecutionTimeLimit>`,
	`    <Priority>${spec.priority}</Priority>`,
	"  </Settings>",
	"  <Actions Context=\"Author\">",
	"    <Exec>",
	`      <Command>${xmlEscape(spec.command)}</Command>`,
	`      <Arguments>${xmlEscape(spec.args)}</Arguments>`,
	"    </Exec>",
	"  </Actions>",
	"</Task>",
	"",
].join("\r\n");

// schtasks reads a task file in UTF-16 with a byte order mark.
export const utf16File = (text: string): Uint8Array => {
	const body = Buffer.from(text, "utf16le");
	return Buffer.concat([Buffer.from([0xff, 0xfe]), body]);
};

const backslashed = (path: string): string => path.replaceAll("/", "\\");
const quoted = (path: string): string => `"${backslashed(path)}"`;

export const taskFile = (runtime: RuntimePorts, name: string): string => stationFile(runtime, `${name}.xml`);

const userOf = (runtime: RuntimePorts): string | null => {
	const name = runtime.environment.get("USERNAME");
	if (name === undefined || name === "") return null;
	const domain = runtime.environment.get("USERDOMAIN");
	return domain === undefined || domain === "" ? name : `${domain}\\${name}`;
};

// The launch of `raf <arguments>` under conhost: Rig's own executable (bun with the CLI, or the compiled rig), as the factory launcher names it.
const rafCommand = (runtime: RuntimePorts, cli: string, subcommand: string[]): { command: string; args: string } => {
	const systemRoot = runtime.environment.get("SystemRoot") ?? "C:\\Windows";
	const program = [quoted(runtime.executablePath), ...(runtime.compiled ? [] : [quoted(cli)]), ...subcommand];
	return { command: `${backslashed(systemRoot)}\\System32\\conhost.exe`, args: ["--headless", ...program].join(" ") };
};

export const stationTasks = (runtime: RuntimePorts, cli: string, userId: string): TaskSpec[] => [
	{
		name: LOCK_TASK_NAME,
		description: "Locks the workstation after the boot's own autologon (raf station lock-at-boot).",
		userId,
		...rafCommand(runtime, cli, ["station", "lock-at-boot"]),
		// Normal priority (4 to 6), not the default 7; two minutes is far beyond what a lock takes.
		priority: 4,
		delay: null,
		limit: "PT2M",
	},
	{
		name: RESTORE_TASK_NAME,
		description: "Reopens the Claude sessions that a reboot cut short (raf session restore).",
		userId,
		...rafCommand(runtime, cli, ["session", "restore"]),
		priority: 7,
		// A short delay so the shell and the hub's own task are up first; the restore also waits for the hub itself.
		delay: "PT15S",
		// One launch waits up to 90 s for its session to register; one hour covers the cap with room.
		limit: "PT1H",
	},
];

const runSchtasks = async (runtime: RuntimePorts, args: string[]): Promise<string | null> => {
	const run = await runtime.process.run("schtasks", args);
	if (!run.ok) return run.error;
	return run.value.exitCode === 0 ? null : (run.value.stderr.trim() || run.value.stdout.trim() || `exit ${run.value.exitCode}`);
};

// The state is read from the task's XML, not from schtasks' status text: that text is printed in the Windows display language (a Russian
// Windows prints a localized word), so comparing it with an English word would read a disabled task as enabled. The XML is language-neutral.
// The task's own "Enabled" in <Settings> says whether it is turned off; triggers have their own <Enabled>, so the match is scoped to <Settings>.
// The Task Scheduler schema defaults an absent Settings Enabled to true, so only an explicit "false" is disabled.
const SETTINGS_BLOCK = /<Settings>([\s\S]*?)<\/Settings>/;
const ENABLED_ELEMENT = /<Enabled>\s*([^<]*?)\s*<\/Enabled>/;

export const taskState = async (runtime: RuntimePorts, name: string): Promise<TaskState> => {
	const run = await runtime.process.run("schtasks", ["/Query", "/TN", name, "/XML"]);
	if (!run.ok || run.value.exitCode !== 0) return "absent";
	const enabled = ENABLED_ELEMENT.exec(SETTINGS_BLOCK.exec(run.value.stdout)?.[1] ?? "")?.[1];
	return enabled === "false" ? "disabled" : "enabled";
};

export type StationTasksStatus = { lock: TaskState; restore: TaskState; factory: AutostartState };

export const stationTasksStatus = async (runtime: RuntimePorts): Promise<StationTasksStatus> => ({
	lock: await taskState(runtime, LOCK_TASK_NAME),
	restore: await taskState(runtime, RESTORE_TASK_NAME),
	factory: await autostartStatus(runtime),
});

// Registers the tasks; a repeat replaces them (`/F`), so it changes nothing that is already right. The lock task is registered only when the
// owner's setting `lockAtBoot` is on (off by default); with it off an existing lock task is deleted, so the machine matches the setting
// whether the task was left by an earlier install or disabled by hand.
export const installStationTasks = async (runtime: RuntimePorts): Promise<ApiResult<StationTasksStatus>> => {
	const m = messagesFor(runtime.language).station;
	const failure = (detail: string): ApiResult<never> => apiFail(STATION_TASKS, m.tasksFailed(detail));
	const config = await readStationConfig(runtime);
	if (!config.ok) return apiFail(STATION_CONFIG, config.error);
	const user = userOf(runtime);
	if (user === null) return apiFail(STATION_TASKS, m.noUserName());
	const cli = await cliPath(runtime);
	if (cli === null) return apiFail(STATION_TASKS, m.noState());
	if (!config.value.lockAtBoot && await taskState(runtime, LOCK_TASK_NAME) !== "absent") {
		const deleted = await runSchtasks(runtime, ["/Delete", "/TN", LOCK_TASK_NAME, "/F"]);
		if (deleted !== null) return failure(deleted);
	}
	for (const spec of stationTasks(runtime, cli, user)) {
		if (spec.name === LOCK_TASK_NAME && !config.value.lockAtBoot) continue;
		const path = taskFile(runtime, spec.name);
		try {
			await runtime.fs.ensureDirectory(path.slice(0, path.lastIndexOf("/")));
			await runtime.fs.writeBytes(path, utf16File(taskXml(spec)));
		} catch (error) { return failure(errorText(error)); }
		const failed = await runSchtasks(runtime, ["/Create", "/TN", spec.name, "/XML", backslashed(path), "/F"]);
		if (failed !== null) return failure(failed);
	}
	return apiOk(await stationTasksStatus(runtime));
};

export const removeStationTasks = async (runtime: RuntimePorts): Promise<ApiResult<StationTasksStatus>> => {
	for (const name of [LOCK_TASK_NAME, RESTORE_TASK_NAME]) {
		if (await taskState(runtime, name) === "absent") continue;
		const failed = await runSchtasks(runtime, ["/Delete", "/TN", name, "/F"]);
		if (failed !== null) return apiFail(STATION_TASKS, messagesFor(runtime.language).station.tasksFailed(failed));
	}
	return apiOk(await stationTasksStatus(runtime));
};
