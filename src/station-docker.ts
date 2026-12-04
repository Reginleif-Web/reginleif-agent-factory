import type { RuntimePorts } from "./ports.js";

import { joinPath } from "./file-system.js";
import { readRigState } from "./commands/shared.js";
import { readRegistryValue } from "./station-registry.js";

// Docker Desktop at logon (docs/superpowers/specs/station-autostart-design.md, "Docker Desktop"). The factory needs Docker's engine; Docker's
// Run-key entry `Docker Desktop.exe -Autostart` exits at once while Docker's own setting `AutoStart` is false, and Windows' Startup-apps
// toggle can disable the Run entry on its own; all three must hold (dockerStartsAtLogon).

export type DockerAutoStart = "on" | "off" | "unknown";

// The `docker info` probe's limit, the same as the factory supervisor's probes (factory-supervisor.ts PROBE_TIMEOUT_MS).
const ENGINE_PROBE_TIMEOUT_MS = 15_000;
const ENGINE_POLL_MS = 5_000;
const MS_PER_MINUTE = 60_000;

export const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const STARTUP_APPROVED_KEY ="HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
export const DOCKER_VALUE ="Docker Desktop";

// Which of the three switches decided. "ok": all three are on. The "-unreadable" ones: that switch could not be read, so nothing is known about it.
export type DockerStartupReason = "ok" | "run-missing" | "startup-disabled" | "autostart-off" | "run-unreadable" | "startup-unreadable" | "autostart-unreadable";
export type DockerStartup = { state: DockerAutoStart; reason: DockerStartupReason };

type Switch = { state: DockerAutoStart; off: DockerStartupReason; unreadable: DockerStartupReason };

// Read-only: `%APPDATA%\Docker\settings-store.json`, key `AutoStart`. A missing or unreadable file, no key, or a non-boolean value is "unknown".
const readDockerAutoStart = async (runtime: RuntimePorts): Promise<DockerAutoStart> => {
	const appData = runtime.environment.get("APPDATA");
	if (appData === undefined || appData === "") return "unknown";
	try {
		const value: unknown = JSON.parse(await runtime.fs.readText(joinPath(appData, "Docker", "settings-store.json")));
		if (typeof value !== "object" || value === null || !("AutoStart" in value)) return "unknown";
		const flag = value.AutoStart;
		return typeof flag === "boolean" ? (flag ? "on" : "off") : "unknown";
	} catch { return "unknown"; }
};

// The Run entry `Docker Desktop` of the user's Run key: present is on, absent is off, a failed query is unknown.
const readRunEntry = async (runtime: RuntimePorts): Promise<DockerAutoStart> => {
	const read = await readRegistryValue(runtime, RUN_KEY, DOCKER_VALUE);
	return read.error !== null ? "unknown" : read.value === null ? "off" : "on";
};

// Windows' Startup-apps toggle (Task Manager, Startup apps) writes a REG_BINARY of 12 bytes under StartupApproved\Run, same name as the Run
// entry. Its first byte is the state: an even value (0x02, also 0x06) is enabled, an odd one (0x03) is disabled; a value that was never
// written means enabled. Source: observed on this PC (Docker Desktop disabled by the toggle held 03 00 .., enabled 02 00 ..); the even-enabled /
// odd-disabled reading (06 also enabled) is the convention community write-ups report, Microsoft does not document the format. The value
// is read as the hex text `reg query` prints.
const readStartupApproved = async (runtime: RuntimePorts): Promise<DockerAutoStart> => {
	const read = await readRegistryValue(runtime, STARTUP_APPROVED_KEY, DOCKER_VALUE);
	if (read.error !== null) return "unknown";
	if (read.value === null) return "on";
	const first = /^[0-9a-f]{2}/i.exec(read.value.trim());
	return first === null ? "unknown" : Number.parseInt(first[0], 16) % 2 === 0 ? "on" : "off";
};

// "Docker will start at logon" holds only when the Run entry exists, StartupApproved does not disable it and Docker's own AutoStart is true.
// One switch that is off decides "off" (the first one in that order names the reason); otherwise one that could not be read gives "unknown".
export const dockerStartsAtLogon = async (runtime: RuntimePorts): Promise<DockerStartup> => {
	const [run, approved, autoStart] = await Promise.all([readRunEntry(runtime), readStartupApproved(runtime), readDockerAutoStart(runtime)]);
	const switches: Switch[] = [
		{ state: run, off: "run-missing", unreadable: "run-unreadable" },
		{ state: approved, off: "startup-disabled", unreadable: "startup-unreadable" },
		{ state: autoStart, off: "autostart-off", unreadable: "autostart-unreadable" },
	];
	const failed = switches.find((item) => item.state === "off");
	if (failed !== undefined) return { state: "off", reason: failed.off };
	const unreadable = switches.find((item) => item.state === "unknown");
	return unreadable !== undefined ? { state: "unknown", reason: unreadable.unreadable } : { state: "on", reason: "ok" };
};

export const factoryEnabled = async (runtime: RuntimePorts): Promise<boolean> => {
	const state = await readRigState(runtime);
	return state.ok && state.value.features.factory === true;
};

const engineReachable = async (runtime: RuntimePorts): Promise<boolean> => {
	const probe = await runtime.process.run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: ENGINE_PROBE_TIMEOUT_MS });
	return probe.ok && probe.value.exitCode === 0;
};

// Polls the engine until `deadlineMs` (the hub wait window, counted from `startedMs`), at least once. True when it answered.
export const waitForDockerEngine = async (runtime: RuntimePorts, startedMs: number, minutes: number): Promise<boolean> => {
	const deadline = startedMs + minutes * MS_PER_MINUTE;
	for (;;) {
		if (await engineReachable(runtime)) return true;
		const remaining = deadline - runtime.clock.now().getTime();
		if (remaining <= 0) return false;
		await runtime.clock.sleep(Math.min(ENGINE_POLL_MS, remaining));
	}
};
