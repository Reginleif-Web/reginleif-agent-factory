import { createHash } from "node:crypto";

import type { ProcessOptions, RuntimePorts } from "../../src/ports.js";

import { ok } from "../../src/result.js";
import { PASSWORDLESS_KEY, WINLOGON_KEY } from "../../src/station-registry.js";
import { createMemoryRuntime } from "./memory-runtime.js";
import type { MemoryRuntimeHarness } from "./memory-runtime.js";

// A fake Windows for the station commands: a registry, a System event log (the Kernel-Boot events), Scheduled Tasks, the lock call and
// the elevated PowerShell step, all behind the process port. Nothing here touches the real machine. The elevated step is a model of scripts/station/setup-elevated.ps1 (what it
// changes for each flag); that the real script has the same shape is checked by tests/station-script.test.ts.

export const STATION_HOME = "/home/test";
export const STATION_ROOT = `${STATION_HOME}/.raf`;
export const STATION_REPO = "/repo";
export const STATION_USER = "tester";
// A password that must never show up anywhere: it is put where a careless reader of the Winlogon key would find it.
export const CANARY_PASSWORD = "CANARY-PASSWORD-9d1f3c7a";
export const BOOT_ZERO = Date.parse("2026-12-03T09:00:00.000Z");
// Claude Code's managed settings on the fake machine (no ProgramFiles variable is set, so the default folder applies).
export const MANAGED_SETTINGS = "C:/Program Files/ClaudeCode/managed-settings.json";

// How the machine started, as event 27 of Microsoft-Windows-Kernel-Boot records it (BootType 0x0 / 0x1), and what each does to the uptime:
// a cold start and a restart begin the uptime again, a start from the Fast Startup image keeps counting it (that is the trap).
export type BootKind = "cold" | "restart" | "fast-startup";

export type StationWorld = {
	harness: MemoryRuntimeHarness;
	runtime: RuntimePorts;
	// Wall clock (ms) the runtime reports; tests move it.
	clock: { now: number };
	// Milliseconds the system reports as up: what an uptime-based boot identity would read (the old rule), kept here only to show it fails.
	uptimeMs: () => number;
	// The machine starts again now: the event is written, the uptime follows the kind.
	boot: (kind: BootKind) => void;
	// The System log: its Kernel-Boot events (newest last), and whether the query works at all.
	eventLog: { events: Array<{ recordId: number; atMs: number; bootType: number }>; readable: boolean; queries: number };
	registry: Map<string, string>;
	tasks: Map<string, Uint8Array>;
		// The tasks that are turned off: their Settings Enabled reads false in the XML query; a task created again is enabled.
		disabledTasks: Set<string>;
	// Every process call with its arguments, input and environment, as one text: the canary must not be found in it.
	calls: string[];
	reads: string[];
	locks: number;
	elevated: Array<{ mode: string; flags: string[]; restore: Record<string, string> }>;
	// The elevated channel steps: the action, the hash of the file raf read, and the new content (null for a delete).
	channelSteps: Array<{ action: string; expected: string; content: string | null }>;
	// Claude Code's managed settings file in the fake machine, and a way to set it (null: remove).
	managedSettings: () => string | undefined;
	setManagedSettings: (text: string | null) => void;
	// channelWriteExit: the exit code of a channel step that fails to write; beforeChannelWrite: runs just before the step checks the file (a change made while the owner answers the UAC prompt).
	options: { declineUac: boolean; cancelAutologon: boolean; lockExit: number; channelWriteExit: number; beforeChannelWrite: (() => void) | null };
	setReg: (key: string, name: string, value: string | null) => void;
	// The state before the owner ever ran the setup: Hello-only on, no autologon.
	seedDefaults: () => void;
};

const regKey = (key: string, name: string): string => `${key}|${name}`;
// A task's definition as `schtasks /Query /XML` prints it: a logon trigger and the Settings block, whose Enabled says whether the task is turned off.
const taskDocument = (disabled: boolean): string => [
	"<?xml version=\"1.0\" encoding=\"UTF-16\"?>",
	"<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">",
	"  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>",
	`  <Settings><Enabled>${disabled ? "false" : "true"}</Enabled></Settings>`,
	"</Task>",
].join("\r\n");
const dword = (value: number): string => `0x${value.toString(16)}`;

export const createStationWorld = (): StationWorld => {
	const harness = createMemoryRuntime("windows");
	harness.environment.set("USERNAME", STATION_USER);
	harness.environment.set("USERDOMAIN", "PC");
	harness.environment.set("SystemRoot", "C:\\Windows");
	harness.environment.set("AUTOLOGON_PASSWORD", CANARY_PASSWORD);
	harness.fs.seed(`${STATION_ROOT}/state.json`, `${JSON.stringify({ mode: "dev", paths: { repo: STATION_REPO, hub: "/hub" }, features: {}, records: {}, badPairs: [], pendingHubRestart: null })}\n`);
	harness.fs.seed(`${STATION_REPO}/scripts/station/setup-elevated.ps1`, "# fake\n");
	harness.fs.seed(`${STATION_REPO}/scripts/station/channel-elevated.ps1`, "# fake\n");
	const clock = { now: BOOT_ZERO + 120_000 };
	// The machine cold-started at BOOT_ZERO, two minutes before the clock now.
	const eventLog: StationWorld["eventLog"] = { events: [{ recordId: 72_000, atMs: BOOT_ZERO, bootType: 0 }], readable: true, queries: 0 };
	const uptimeOrigin = { at: BOOT_ZERO };
	const registry = new Map<string, string>();
	const tasks = new Map<string, Uint8Array>();
		const disabledTasks = new Set<string>();
	const calls: string[] = [];
	const reads: string[] = [];
	const elevated: StationWorld["elevated"] = [];
	const options: StationWorld["options"] = { declineUac: false, cancelAutologon: false, lockExit: 0, channelWriteExit: 0, beforeChannelWrite: null };
	const channelSteps: StationWorld["channelSteps"] = [];
	const world = { locks: 0 };

	const set = (key: string, name: string, value: string | null): void => {
		if (value === null) registry.delete(regKey(key, name)); else registry.set(regKey(key, name), value);
	};
	const reg = (key: string, name: string): string | undefined => registry.get(regKey(key, name));
	const output = (stdout: string, exitCode = 0, stderr = "") => ok({ stdout, stderr, exitCode });

	// A model of scripts/station/channel-elevated.ps1: refuses when the file is not what raf read, then writes or deletes the one fixed file.
	const channelStep = (text: string) => {
		const action = /'-Action','(Write|Delete)'/.exec(text)?.[1] ?? "";
		const expected = /'-ExpectedSha256','([0-9a-f]+|absent)'/.exec(text)?.[1] ?? "";
		const encoded = /'-ContentBase64','([A-Za-z0-9+/=]*)'/.exec(text)?.[1];
		const content = encoded === undefined ? null : Buffer.from(encoded, "base64").toString("utf8");
		channelSteps.push({ action, expected, content });
		if (options.declineUac) return output("", 9, "The operation was canceled by the user.");
		options.beforeChannelWrite?.();
		const current = harness.fs.files.get(MANAGED_SETTINGS);
		if ((current === undefined ? "absent" : createHash("sha256").update(current, "utf8").digest("hex")) !== expected) return output("", 5, "managed settings changed since raf read them");
		if (options.channelWriteExit !== 0) return output("", options.channelWriteExit, "managed settings write failed");
		if (action === "Delete") harness.fs.files.delete(MANAGED_SETTINGS);
		else harness.fs.seed(MANAGED_SETTINGS, content ?? "");
		return output("");
	};

	const elevatedStep = (text: string) => {
		if (text.includes("channel-elevated.ps1")) return channelStep(text);
		const mode = /'-Mode','(Setup|Undo)'/.exec(text)?.[1] ?? "";
		const flags = [...text.matchAll(/'(-(?:DisablePasswordless|RunAutologon))'/g)].map((match) => match[1] ?? "");
		const restore: Record<string, string> = {};
		for (const match of text.matchAll(/'-(RestorePasswordless)','(\d+)'/g)) restore[match[1] ?? ""] = match[2] ?? "";
		elevated.push({ mode, flags, restore });
		if (options.declineUac) return output("", 9, "The operation was canceled by the user.");
		if (mode === "Setup") {
			if (flags.includes("-DisablePasswordless")) set(PASSWORDLESS_KEY, "DevicePasswordLessBuildVersion", dword(0));
			if (flags.includes("-RunAutologon")) {
				if (options.cancelAutologon) return output("", 2);
				set(WINLOGON_KEY, "AutoAdminLogon", "1");
				set(WINLOGON_KEY, "DefaultUserName", STATION_USER);
			}
			return output("");
		}
		set(WINLOGON_KEY, "AutoAdminLogon", "0");
		set(WINLOGON_KEY, "DefaultPassword", null);
		if (restore.RestorePasswordless !== undefined) set(PASSWORDLESS_KEY, "DevicePasswordLessBuildVersion", dword(Number(restore.RestorePasswordless)));
		return output("");
	};

	const run = async (command: string, args: readonly string[], processOptions?: ProcessOptions) => {
		calls.push([command, ...args, processOptions?.input ?? "", JSON.stringify(processOptions?.environment ?? {})].join(" "));
		if (command === "reg" && args[0] === "query") {
			const [key = "", , name = ""] = args.slice(1);
			reads.push(`${key} ${name}`);
			const value = reg(key, name);
			if (value === undefined) return output("", 1, "ERROR: The system was unable to find the specified registry key or value.");
			// "bin:<hex>" is a REG_BINARY, printed as the bare hex string like the real tool.
			const type = value.startsWith("0x") ? "REG_DWORD" : value.startsWith("bin:") ? "REG_BINARY" : "REG_SZ";
			const shown = value.startsWith("bin:") ? value.slice(4) : value;
			return output(`\r\n${key.replace("HKLM", "HKEY_LOCAL_MACHINE").replace("HKCU", "HKEY_CURRENT_USER")}\r\n    ${name}    ${type}    ${shown}\r\n\r\n`);
		}
		if (command === "schtasks") {
			const name = args[args.indexOf("/TN") + 1] ?? "";
			if (args[0] === "/Create") {
				const file = args[args.indexOf("/XML") + 1];
				if (file !== undefined) tasks.set(name, harness.fs.binaries.get(file.replaceAll("\\", "/")) ?? new TextEncoder().encode(harness.fs.files.get(file.replaceAll("\\", "/")) ?? ""));
				else tasks.set(name, new Uint8Array());
					disabledTasks.delete(name);
				return output("SUCCESS\n");
			}
			if (args[0] === "/Delete") { tasks.delete(name); disabledTasks.delete(name); return output("SUCCESS\n"); }
				// `/Query /TN <name> /XML` prints the task's definition; its Settings Enabled is false when the task is turned off, as the real tool does.
				if (args.includes("/XML")) return tasks.has(name) ? output(taskDocument(disabledTasks.has(name))) : output("", 1, "ERROR: The system cannot find the file specified.");
			return tasks.has(name) ? output("task\n") : output("", 1, "ERROR: not found");
		}
		// `wevtutil qe System /q:<Kernel-Boot event 27> /c:1 /rd:true /f:xml`: the newest matching event, as the real tool prints it.
		if (command === "wevtutil" && args[0] === "qe") {
			eventLog.queries += 1;
			const newest = eventLog.events.at(-1);
			if (!eventLog.readable) return output("", 5, "Failed to query logs. Access is denied.");
			if (newest === undefined) return output("");
			const time = new Date(newest.atMs).toISOString().replace("Z", "1234Z");
			return output(`<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Microsoft-Windows-Kernel-Boot' Guid='{15ca44ff-4d7a-4baa-bba5-0998955e531e}'/><EventID>27</EventID><TimeCreated SystemTime='${time}'/><EventRecordID>${newest.recordId}</EventRecordID><Channel>System</Channel></System><EventData><Data Name='BootType'>${newest.bootType}</Data></EventData></Event>`);
		}
		if (command === "rundll32.exe") { world.locks += 1; return output("", options.lockExit, options.lockExit === 0 ? "" : "lock failed"); }
		if (command === "powershell.exe" && args.includes("-Command") && (args.at(-1) ?? "").includes("-Verb RunAs")) return elevatedStep(args.at(-1) ?? "");
		return harness.runtime.process.run(command, args, processOptions);
	};

	const runtime: RuntimePorts = {
		...harness.runtime,
		process: { ...harness.runtime.process, run },
		clock: { ...harness.runtime.clock, now: () => new Date(clock.now), nowText: () => new Date(clock.now).toISOString(), sleep: async (milliseconds) => { harness.sleeps.push(milliseconds); clock.now += milliseconds; } },
	};
	// The text reads of the registry go through the process port; file reads are recorded by the memory file system.
	return {
		harness,
		runtime,
		clock,
		uptimeMs: () => clock.now - uptimeOrigin.at,
		boot: (kind) => {
			eventLog.events.push({ recordId: (eventLog.events.at(-1)?.recordId ?? 72_000) + 37, atMs: clock.now, bootType: kind === "fast-startup" ? 1 : 0 });
			if (kind !== "fast-startup") uptimeOrigin.at = clock.now;
		},
		eventLog,
		registry,
		tasks,
		disabledTasks,
		calls,
		reads,
		get locks() { return world.locks; },
		elevated,
		channelSteps,
		managedSettings: () => harness.fs.files.get(MANAGED_SETTINGS),
		setManagedSettings: (text) => { if (text === null) harness.fs.files.delete(MANAGED_SETTINGS); else harness.fs.seed(MANAGED_SETTINGS, text); },
		options,
		setReg: set,
		seedDefaults: () => {
			set(PASSWORDLESS_KEY, "DevicePasswordLessBuildVersion", dword(2));
			set(WINLOGON_KEY, "DefaultPassword", CANARY_PASSWORD);
		},
	};
};
