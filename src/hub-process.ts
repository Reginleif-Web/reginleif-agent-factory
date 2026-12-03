import type { ProcessPorts, RuntimePorts } from "./ports.js";
import type { Messages } from "./messages.js";
import type { Result } from "./result.js";

import { messagesFor } from "./messages.js";
import { err, ok } from "./result.js";

// The hub's liveness and its stop, on Windows, come from the hub's own process, never from the state of its Scheduled Task
// (docs/superpowers/specs/station-autostart-design.md, "The hub"). The task starts the hub and goes back to `Ready` while the hub keeps running
// (its parent is gone), so `Running` is no signal that the hub is up, and `Stop-ScheduledTask` on a `Ready` task stops nothing. Everything that
// asks "is the hub up", stops it, or waits for it to start goes through this file. Elsewhere the hub is a systemd unit, which is the process.

// The hub is `bun.exe ...\raf-hub\plugin\src\hub\main.ts [--always-on]`; restart-hub.ps1 of the hub finds it the same way. The telegram plugins
// of the sessions run other scripts and do not match. One pid per line.
export const HUB_PIDS_SCRIPT = String.raw`Get-CimInstance Win32_Process -Filter "Name='bun.exe'" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match 'hub[\\/]main\.ts' } | ForEach-Object { $_.ProcessId }`;

// Process creation is immediate once the task is started; this is the time to see the process, not the hub's readiness. 20 polls of half a second.
const POLL_MS = 500;
const START_POLLS = 20;
// After a kill by pid the process table follows within a moment; the same 10 polls (5 s) the bridge waited after its kills before.
const EXIT_POLLS = 10;

type HubRunner = Pick<ProcessPorts, "run">;

// The pids of the hub's processes now. An error means the process table could not be read: the hub's state is unknown.
export const findHubPids = async (runner: HubRunner, messages: Messages): Promise<Result<number[]>> => {
	const listed = await runner.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", HUB_PIDS_SCRIPT]);
	if (!listed.ok) return err(messages.runtime.hubQueryFailed(listed.error));
	if (listed.value.exitCode !== 0) return err(messages.runtime.hubQueryFailed(listed.value.stderr.trim() || `exit ${listed.value.exitCode}`));
	const pids = listed.value.stdout.split(/\r?\n/).map((line) => Number(line.trim())).filter((pid) => Number.isSafeInteger(pid) && pid > 0);
	return ok([...new Set(pids)]);
};

// The one liveness question: at least one hub process on Windows (by command line), the service elsewhere.
export const hubAlive = async (runtime: RuntimePorts): Promise<Result<boolean>> => {
	if (runtime.platform !== "windows") return runtime.service.isRunning();
	const pids = await findHubPids(runtime.process, messagesFor(runtime.language));
	return pids.ok ? ok(pids.value.length > 0) : pids;
};

export type HubStop = {
	// The hub processes that are still alive after the stop (empty when the hub is down or its state could not be read).
	alive: number[];
	// What went wrong (the task could not be stopped, the process table could not be read, processes outlived the kill); null when nothing did.
	problem: string | null;
};

// Stops the hub: the task is stopped (it ends the hub of a task that is still `Running`), then every hub process found by its command line is
// killed by pid and waited for. Never throws and never leaves out the kill because the task stop failed.
export const stopHub = async (runtime: RuntimePorts): Promise<HubStop> => {
	const messages = messagesFor(runtime.language);
	const stopped = await runtime.service.stop();
	if (runtime.platform !== "windows") return { alive: [], problem: stopped.ok ? null : stopped.error };
	const found = await findHubPids(runtime.process, messages);
	if (!found.ok) return { alive: [], problem: found.error };
	for (const pid of found.value) await runtime.process.killTree(pid, true);
	let alive = found.value;
	for (let poll = 0; poll <= EXIT_POLLS && alive.length > 0; poll += 1) {
		if (poll > 0) await runtime.clock.sleep(POLL_MS);
		const now = await findHubPids(runtime.process, messages);
		if (!now.ok) return { alive: [], problem: now.error };
		alive = now.value;
	}
	if (alive.length > 0) return { alive, problem: messages.runtime.hubProcessesAlive(alive.join(", ")) };
	return { alive: [], problem: stopped.ok ? null : stopped.error };
};

// Starts the hub's task, then waits until a hub process exists (Windows). Returns the failure text, or null.
export const startHub = async (runtime: RuntimePorts): Promise<string | null> => {
	const started = await runtime.service.start();
	if (!started.ok) return started.error;
	if (runtime.platform !== "windows") return null;
	const messages = messagesFor(runtime.language);
	for (let poll = 0; poll <= START_POLLS; poll += 1) {
		if (poll > 0) await runtime.clock.sleep(POLL_MS);
		const found = await findHubPids(runtime.process, messages);
		if (!found.ok) return found.error;
		if (found.value.length > 0) return null;
	}
	return messages.runtime.hubNotAppeared();
};
