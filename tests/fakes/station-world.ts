import type { ProcessOptions, RuntimePorts } from "../../src/ports.js";
import type { StationHost } from "../../src/station-config.js";

import { ok } from "../../src/result.js";
import { PASSWORDLESS_KEY, POWER_KEY, WINLOGON_KEY } from "../../src/station-registry.js";
import { createMemoryRuntime } from "./memory-runtime.js";
import type { MemoryRuntimeHarness } from "./memory-runtime.js";

// A fake Windows for the station commands: a registry, Scheduled Tasks, the lock call and the elevated PowerShell step, all behind the
// process port. Nothing here touches the real machine. The elevated step is a model of scripts/station/setup-elevated.ps1 (what it
// changes for each flag); that the real script has the same shape is checked by tests/station-script.test.ts.

export const STATION_HOME = "/home/test";
export const STATION_ROOT = `${STATION_HOME}/.raf`;
export const STATION_REPO = "/repo";
export const STATION_USER = "tester";
// A password that must never show up anywhere: it is put where a careless reader of the Winlogon key would find it.
export const CANARY_PASSWORD = "CANARY-PASSWORD-9d1f3c7a";
export const BOOT_ZERO = Date.parse("2026-12-03T09:00:00.000Z");

export type StationWorld = {
	harness: MemoryRuntimeHarness;
	runtime: RuntimePorts;
	host: StationHost & { uptime: number };
	// Wall clock (ms) the runtime reports; tests move it.
	clock: { now: number };
	registry: Map<string, string>;
	tasks: Map<string, Uint8Array>;
	// Every process call with its arguments, input and environment, as one text: the canary must not be found in it.
	calls: string[];
	reads: string[];
	locks: number;
	elevated: Array<{ mode: string; flags: string[]; restore: Record<string, string> }>;
	options: { declineUac: boolean; cancelAutologon: boolean; lockExit: number };
	setReg: (key: string, name: string, value: string | null) => void;
	// The state before the owner ever ran the setup: Hello-only on, Fast Startup on, no autologon.
	seedDefaults: () => void;
};

const regKey = (key: string, name: string): string => `${key}|${name}`;
const dword = (value: number): string => `0x${value.toString(16)}`;

export const createStationWorld = (): StationWorld => {
	const harness = createMemoryRuntime("windows");
	harness.environment.set("USERNAME", STATION_USER);
	harness.environment.set("USERDOMAIN", "PC");
	harness.environment.set("SystemRoot", "C:\\Windows");
	harness.environment.set("AUTOLOGON_PASSWORD", CANARY_PASSWORD);
	harness.fs.seed(`${STATION_ROOT}/state.json`, `${JSON.stringify({ mode: "dev", paths: { repo: STATION_REPO, hub: "/hub" }, features: {}, records: {}, badPairs: [], pendingHubRestart: null })}\n`);
	harness.fs.seed(`${STATION_REPO}/scripts/station/setup-elevated.ps1`, "# fake\n");
	const clock = { now: BOOT_ZERO + 120_000 };
	const registry = new Map<string, string>();
	const tasks = new Map<string, Uint8Array>();
	const calls: string[] = [];
	const reads: string[] = [];
	const elevated: StationWorld["elevated"] = [];
	const options = { declineUac: false, cancelAutologon: false, lockExit: 0 };
	const world = { locks: 0 };

	const set = (key: string, name: string, value: string | null): void => {
		if (value === null) registry.delete(regKey(key, name)); else registry.set(regKey(key, name), value);
	};
	const reg = (key: string, name: string): string | undefined => registry.get(regKey(key, name));
	const output = (stdout: string, exitCode = 0, stderr = "") => ok({ stdout, stderr, exitCode });

	const elevatedStep = (text: string) => {
		const mode = /'-Mode','(Setup|Undo)'/.exec(text)?.[1] ?? "";
		const flags = [...text.matchAll(/'(-(?:DisablePasswordless|DisableFastStartup|RunAutologon))'/g)].map((match) => match[1] ?? "");
		const restore: Record<string, string> = {};
		for (const match of text.matchAll(/'-(RestorePasswordless|RestoreFastStartup)','(\d+)'/g)) restore[match[1] ?? ""] = match[2] ?? "";
		elevated.push({ mode, flags, restore });
		if (options.declineUac) return output("", 9, "The operation was canceled by the user.");
		if (mode === "Setup") {
			if (flags.includes("-DisablePasswordless")) set(PASSWORDLESS_KEY, "DevicePasswordLessBuildVersion", dword(0));
			if (flags.includes("-DisableFastStartup")) set(POWER_KEY, "HiberbootEnabled", dword(0));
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
		if (restore.RestoreFastStartup !== undefined) set(POWER_KEY, "HiberbootEnabled", dword(Number(restore.RestoreFastStartup)));
		return output("");
	};

	const run = async (command: string, args: readonly string[], processOptions?: ProcessOptions) => {
		calls.push([command, ...args, processOptions?.input ?? "", JSON.stringify(processOptions?.environment ?? {})].join(" "));
		if (command === "reg" && args[0] === "query") {
			const [key = "", , name = ""] = args.slice(1);
			reads.push(`${key} ${name}`);
			const value = reg(key, name);
			if (value === undefined) return output("", 1, "ERROR: The system was unable to find the specified registry key or value.");
			const type = value.startsWith("0x") ? "REG_DWORD" : "REG_SZ";
			return output(`\r\n${key.replace("HKLM", "HKEY_LOCAL_MACHINE")}\r\n    ${name}    ${type}    ${value}\r\n\r\n`);
		}
		if (command === "schtasks") {
			const name = args[args.indexOf("/TN") + 1] ?? "";
			if (args[0] === "/Create") {
				const file = args[args.indexOf("/XML") + 1];
				if (file !== undefined) tasks.set(name, harness.fs.binaries.get(file.replaceAll("\\", "/")) ?? new TextEncoder().encode(harness.fs.files.get(file.replaceAll("\\", "/")) ?? ""));
				else tasks.set(name, new Uint8Array());
				return output("SUCCESS\n");
			}
			if (args[0] === "/Delete") { tasks.delete(name); return output("SUCCESS\n"); }
			return tasks.has(name) ? output("task\n") : output("", 1, "ERROR: not found");
		}
		if (command === "rundll32.exe") { world.locks += 1; return output("", options.lockExit, options.lockExit === 0 ? "" : "lock failed"); }
		if (command === "powershell.exe" && args.includes("-Command") && (args.at(-1) ?? "").includes("-Verb RunAs")) return elevatedStep(args.at(-1) ?? "");
		return harness.runtime.process.run(command, args, processOptions);
	};

	const host: StationWorld["host"] = { uptime: 120_000, uptimeMs: () => host.uptime };
	const runtime: RuntimePorts = {
		...harness.runtime,
		process: { ...harness.runtime.process, run },
		clock: { ...harness.runtime.clock, now: () => new Date(clock.now), nowText: () => new Date(clock.now).toISOString(), sleep: async (milliseconds) => { harness.sleeps.push(milliseconds); clock.now += milliseconds; } },
	};
	// The text reads of the registry go through the process port; file reads are recorded by the memory file system.
	return {
		harness,
		runtime,
		host,
		clock,
		registry,
		tasks,
		calls,
		reads,
		get locks() { return world.locks; },
		elevated,
		options,
		setReg: set,
		seedDefaults: () => {
			set(PASSWORDLESS_KEY, "DevicePasswordLessBuildVersion", dword(2));
			set(POWER_KEY, "HiberbootEnabled", dword(1));
			set(WINLOGON_KEY, "DefaultPassword", CANARY_PASSWORD);
		},
	};
};
