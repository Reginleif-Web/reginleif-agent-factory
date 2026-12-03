import type { RuntimePorts } from "./ports.js";

import { joinPath } from "./file-system.js";
import { readRigState } from "./commands/shared.js";

// Docker Desktop at logon (docs/superpowers/specs/station-autostart-design.md, "Docker Desktop"). The factory needs Docker's engine; Docker's
// Run-key entry `Docker Desktop.exe -Autostart` exits at once while Docker's own setting `AutoStart` is false.

export type DockerAutoStart = "on" | "off" | "unknown";

// The `docker info` probe's limit, the same as the factory supervisor's probes (factory-supervisor.ts PROBE_TIMEOUT_MS).
const ENGINE_PROBE_TIMEOUT_MS = 15_000;
const ENGINE_POLL_MS = 5_000;
const MS_PER_MINUTE = 60_000;

// Read-only: `%APPDATA%\Docker\settings-store.json`, key `AutoStart`. A missing or unreadable file, no key, or a non-boolean value is "unknown".
export const readDockerAutoStart = async (runtime: RuntimePorts): Promise<DockerAutoStart> => {
	const appData = runtime.environment.get("APPDATA");
	if (appData === undefined || appData === "") return "unknown";
	try {
		const value: unknown = JSON.parse(await runtime.fs.readText(joinPath(appData, "Docker", "settings-store.json")));
		if (typeof value !== "object" || value === null || !("AutoStart" in value)) return "unknown";
		const flag = value.AutoStart;
		return typeof flag === "boolean" ? (flag ? "on" : "off") : "unknown";
	} catch { return "unknown"; }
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
