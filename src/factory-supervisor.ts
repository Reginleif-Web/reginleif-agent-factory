import type { RuntimePorts } from "./ports.js";
import type { ApiResult, JsonValue } from "./output.js";

import { atomicWrite } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, FACTORY_LAUNCH, FACTORY_NOT_INSTALLED } from "./output.js";
import { cliPath } from "./factory-autostart.js";
import { rigCommand } from "./self-command.js";
import { isAlive, processesOf, readIdentity, removeFile, START_ORDER, startProcess, startProcesses, withProcessLock } from "./factory-executor.js";
import type { StartOutcome } from "./factory-executor.js";
import { completePendingSetup, readPendingSetup, setSupervisorNotice } from "./factory-provision.js";
import type { SupervisorNoticeKind } from "./factory-provision.js";
import { readPointer, layoutOf } from "./factory-release.js";
import type { FactoryLayout, HostProcessName } from "./factory-release.js";
import { readServerConfig } from "./factory-server.js";
import type { ServerConfigState } from "./factory-server.js";

// The supervisor keeps the factory's host processes up (deployment.md "Supervisor"). `raf factory start` leaves it running, detached,
// beside the processes; autostart at logon is still the one Scheduled Task (systemd unit) that runs `raf factory start`, so after a
// reboot the supervisor is the first thing that comes back, and it waits for what the processes need (the Docker stack) instead of
// failing once and giving up. It is one process with its state in memory: a repeating trigger would have no place to remember how often
// a process crashed. Every number below is an estimate for a home PC with Docker Desktop, not a measurement.
//
// Rules, each tested with fake processes and a fake clock (tests/factory-supervisor.test.ts):
//  - a process is started again only when it is not running and its stop file `<name>.stop` is not there: the stop file is how
//    `raf factory stop` (and a person) stops a process on purpose, so a stopped process is never started again;
//  - the supervisor's own stop file ends it; it leaves the processes (and so every agent) running;
//  - nothing is started before the dependencies are ready: Docker answers and the PostgreSQL and Temporal containers are healthy;
//  - a process that fails to start, or ends before STABLE_MS, counts as a failure; after CRASH_LIMIT failures in a row it is given up
//    on (status shows `gaveUp`), and only a new `raf factory start` tries it again;
//  - a server setup that `install --server` left pending (the database was not up: `setup-pending.json`) is finished here once PostgreSQL
//    answers, looking again after the same doubling pause as for the dependencies and giving up after the same limit. The owner token it
//    makes is kept in the credential store for `raf factory status` to show once; nothing secret passes through this process.

// How often the supervisor looks at the processes. A crash is noticed within this; one `stat` and one process-table read per process.
export const SUPERVISOR_POLL_MS = 5000;
// A process that has run this long has finished its start work and connected to what it needs; its later end is a new crash, not part of
// a loop, so the failure count starts again from that end.
export const STABLE_MS = 120_000;
// Failures in a row (a start that did not hold, or a process that ended before STABLE_MS) after which the supervisor stops trying it.
export const CRASH_LIMIT = 5;
// The wait before the next start of a failed process: BASE after the first failure, doubled per failure, never more than MAX
// (5, 10, 20, 40 s before the fifth failure ends the tries).
export const RESTART_BASE_MS = 5000;
export const RESTART_MAX_MS = 60_000;
// Waiting for the dependencies: the first look after DEPENDENCY_FIRST_MS, doubled up to DEPENDENCY_MAX_MS, for at most
// DEPENDENCY_LIMIT_MS (Docker Desktop at logon plus the start period of the containers' health checks take minutes, not tens of minutes).
export const DEPENDENCY_FIRST_MS = 2000;
export const DEPENDENCY_MAX_MS = 30_000;
export const DEPENDENCY_LIMIT_MS = 30 * 60 * 1000;
// One dependency probe may not hold the loop longer than this (the Docker CLI hangs while its daemon starts).
const PROBE_TIMEOUT_MS = 15_000;
// The supervisor is up when it is still alive this long after its spawn (it fails at once on a bad argument or a missing runtime).
const SUPERVISOR_START_GRACE_MS = 2000;
const STDERR_LIMIT = 4000;
// The containers of deploy/compose.yml (project `agent-factory`, services `postgres` and `temporal`; both have a health check).
export const POSTGRES_CONTAINER = "agent-factory-postgres-1";
export const TEMPORAL_CONTAINER = "agent-factory-temporal-1";

export type SupervisorPhase = "starting" | "running" | "waiting-dependencies" | "stopped" | "gave-up" | "dependencies-unavailable";
// The pending server setup: `none` (nothing pending), `pending` (waiting for the database), `done`, `failed` (refused or broken: only a new
// `install --server` changes it), `gave-up` (the database never came within DEPENDENCY_LIMIT_MS: a new `raf factory start` tries again).
export type SetupState = "none" | "pending" | "done" | "failed" | "gave-up";

type Tracker = { failures: number; nextAt: number; upSince: number | null; gaveUp: boolean; starts: number; lastError: string | null };

export const backoffMs = (failures: number): number => Math.min(RESTART_BASE_MS * 2 ** Math.max(0, failures - 1), RESTART_MAX_MS);

const exists = async (runtime: RuntimePorts, path: string): Promise<boolean> => (await runtime.fs.stat(path)) !== null;

// The dependencies the server's processes need that are not ready, by name; empty means ready. A machine that is not a server has none.
// `docker` first: while the daemon is down nothing else can answer, so it alone is named.
const missingDependencies = async (runtime: RuntimePorts, server: ServerConfigState): Promise<string[]> => {
	if (server.kind !== "ok") return [];
	const docker = await runtime.process.run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: PROBE_TIMEOUT_MS });
	if (!docker.ok || docker.value.exitCode !== 0) return ["docker"];
	const missing: string[] = [];
	for (const [name, container] of [["postgres", POSTGRES_CONTAINER], ["temporal", TEMPORAL_CONTAINER]] as const) {
		const health = await runtime.process.run("docker", ["inspect", "--format", "{{.State.Health.Status}}", container], { timeoutMs: PROBE_TIMEOUT_MS });
		if (!health.ok || health.value.exitCode !== 0 || health.value.stdout.trim() !== "healthy") missing.push(name);
	}
	return missing;
};

export const superviseFactory = async (runtime: RuntimePorts): Promise<number> => {
	const layout = layoutOf(runtime);
	const messages = messagesFor(runtime.language);
	const trackers: Record<HostProcessName, Tracker> = {
		executor: { failures: 0, nextAt: 0, upSince: null, gaveUp: false, starts: 0, lastError: null },
		api: { failures: 0, nextAt: 0, upSince: null, gaveUp: false, starts: 0, lastError: null },
		control: { failures: 0, nextAt: 0, upSince: null, gaveUp: false, starts: 0, lastError: null },
	};
	const now = (): number => runtime.clock.now().getTime();
	const stopRequested = (): Promise<boolean> => exists(runtime, layout.supervisor.stop);
	// `stamp` is the `writtenAt` of the setup being worked on: a new one is a new request and starts over.
	const setup = { state: "none" as SetupState, error: null as string | null, stamp: null as string | null, began: 0, nextAt: 0, pause: DEPENDENCY_FIRST_MS };

	// The state file is for `raf factory status`; it is rewritten only when something in it changed. A write that fails costs the report, not the work.
	let lastPublished = "";
	const publish = async (phase: SupervisorPhase, waiting: readonly string[] = []): Promise<void> => {
		const body = {
			phase,
			waiting,
			gaveUp: (Object.keys(trackers) as HostProcessName[]).filter((name) => trackers[name].gaveUp),
			starts: Object.fromEntries((Object.keys(trackers) as HostProcessName[]).map((name) => [name, trackers[name].starts])),
			lastError: Object.fromEntries((Object.keys(trackers) as HostProcessName[]).filter((name) => trackers[name].lastError !== null).map((name) => [name, trackers[name].lastError])),
			setup: setup.state,
			setupError: setup.error,
		};
		const text = JSON.stringify(body);
		if (text === lastPublished) return;
		lastPublished = text;
		await atomicWrite(runtime.fs, layout.supervisorState, `${JSON.stringify({ ...body, updatedAt: runtime.clock.nowText() })}\n`, messages);
	};

	const fail = (name: HostProcessName, tracker: Tracker, detail: string): void => {
		tracker.failures += 1;
		tracker.lastError = detail;
		if (tracker.failures >= CRASH_LIMIT) tracker.gaveUp = true;
		else tracker.nextAt = now() + backoffMs(tracker.failures);
	};

	// Waits until the dependencies are ready, looking again after a doubling pause. "stop" when the supervisor was told to end meanwhile,
	// "timeout" when they were not ready within DEPENDENCY_LIMIT_MS.
	const awaitDependencies = async (server: ServerConfigState): Promise<"ready" | "stop" | "timeout"> => {
		const began = now();
		let pause = DEPENDENCY_FIRST_MS;
		for (;;) {
			const missing = await missingDependencies(runtime, server);
			if (missing.length === 0) return "ready";
			await publish("waiting-dependencies", missing);
			// A database that is up is enough for the pending setup, whatever else the processes are still waiting for.
			await stepSetup(server, missing);
			if (now() - began >= DEPENDENCY_LIMIT_MS) { await publish("dependencies-unavailable", missing); return "timeout"; }
			if (await stopRequested()) return "stop";
			await runtime.clock.sleep(pause);
			pause = Math.min(pause * 2, DEPENDENCY_MAX_MS);
		}
	};

	// One step of the pending server setup, never waiting: not due yet, or the database not answering, only moves `nextAt`.
	// `known`: the dependencies already found missing by the caller (the wait below), so they are not probed twice.
	const stepSetup = async (server: ServerConfigState, known?: readonly string[]): Promise<void> => {
		if (server.kind !== "ok") return;
		const pending = await readPendingSetup(runtime, layout);
		if (pending.kind === "absent") {
			// Finished or withdrawn by a later `install --server`; `done` stays as the report of what this supervisor did.
			if (setup.state !== "done") { setup.state = "none"; setup.error = null; }
			return;
		}
		const stamp = pending.kind === "ok" ? pending.setup.writtenAt : "invalid";
		if (setup.stamp !== stamp) Object.assign(setup, { state: "pending", error: null, stamp, began: now(), nextAt: 0, pause: DEPENDENCY_FIRST_MS });
		if (pending.kind === "invalid") { setup.state = "failed"; setup.error = `setup-pending.json:${pending.problem}`; return; }
		if (setup.state !== "pending" || now() < setup.nextAt) return;
		const later = (reason: string | null): void => {
			setup.error = reason;
			setup.nextAt = now() + setup.pause;
			setup.pause = Math.min(setup.pause * 2, DEPENDENCY_MAX_MS);
		};
		if (now() - setup.began >= DEPENDENCY_LIMIT_MS) { setup.state = "gave-up"; return; }
		// Only the database matters for the setup (the API and the Control Worker are not asked for).
		const missing = (known ?? await missingDependencies(runtime, server)).filter((name) => name === "docker" || name === "postgres");
		if (missing.length > 0) { later(`waiting:${missing.join(",")}`); return; }
		const attempt = await completePendingSetup(runtime, layout, pending.setup);
		if (attempt.kind === "done") { setup.state = "done"; setup.error = null; }
		else if (attempt.kind === "not-ready") later(attempt.reason);
		else { setup.state = "failed"; setup.error = attempt.reason; }
	};

	// The owner's notice (server only: only the server reaches the database). What it should say is a function of the trackers: some process
	// given up on = "gave-up", none = "recovered", which also closes the notice an earlier supervisor left open (a new supervisor starts with every
	// count at zero, so a new `raf factory start` is the recovery). It is said once per change: `said` is what the database was last told, and a
	// database that does not answer (or a script that fails) is asked again after the doubling pause, for at most DEPENDENCY_LIMIT_MS.
	const notice = { said: null as SupervisorNoticeKind | null, wanted: null as SupervisorNoticeKind | null, since: now(), nextAt: 0, pause: DEPENDENCY_FIRST_MS, abandoned: false };
	const noticeWanted = (): SupervisorNoticeKind => (Object.values(trackers).some((tracker) => tracker.gaveUp) ? "gave-up" : "recovered");
	// True when nothing more is to be said (told, abandoned or not a server).
	const stepNotice = async (server: ServerConfigState): Promise<boolean> => {
		if (server.kind !== "ok") return true;
		const wanted = noticeWanted();
		if (notice.said === wanted) return true;
		if (notice.wanted !== wanted) Object.assign(notice, { wanted, since: now(), nextAt: 0, pause: DEPENDENCY_FIRST_MS, abandoned: false });
		if (notice.abandoned) return true;
		if (now() < notice.nextAt) return false;
		const attempt = await setSupervisorNotice(runtime, layout, wanted);
		if (attempt.kind === "done") { notice.said = wanted; return true; }
		if (now() - notice.since >= DEPENDENCY_LIMIT_MS) { notice.abandoned = true; return true; }
		notice.nextAt = now() + notice.pause;
		notice.pause = Math.min(notice.pause * 2, DEPENDENCY_MAX_MS);
		return false;
	};
	// Before the supervisor ends because everything is given up on: the notice is the only way the owner learns of it.
	const settleNotice = async (server: ServerConfigState): Promise<void> => {
		while (!(await stepNotice(server))) {
			if (await stopRequested()) return;
			await runtime.clock.sleep(Math.max(1, Math.min(notice.nextAt - now(), DEPENDENCY_MAX_MS)));
		}
	};

	await publish("starting");
	for (;;) {
		if (await stopRequested()) { await publish("stopped"); return 0; }
		const pointer = await readPointer(runtime, layout);
		const server = await readServerConfig(runtime, layout);
		// Nothing installed or a server.json that is refused starts nothing (as `start` does); the loop keeps looking, so a fixed file is picked up.
		if (pointer !== null && server.kind !== "invalid") {
			const config = server.kind === "ok" ? server.config : null;
			const supervised = processesOf(server).filter((name) => !trackers[name].gaveUp);
			const due: HostProcessName[] = [];
			for (const name of START_ORDER) {
				if (!supervised.includes(name)) continue;
				const tracker = trackers[name];
				const files = layout.processes[name];
				// A stop file means the process was stopped on purpose, by `raf factory stop` or a person: it is not a crash and is not started again.
				if (await exists(runtime, files.stop)) { tracker.upSince = null; continue; }
				const identity = await readIdentity(runtime, layout, name);
				if (identity !== null && await isAlive(runtime, identity.pid, identity.pidCreated)) {
					if (tracker.upSince === null) tracker.upSince = now();
					continue;
				}
				if (tracker.upSince !== null) {
					// It was running and is gone: a crash. One that outlived STABLE_MS is a first failure, a quick one adds to the loop.
					const lived = now() - tracker.upSince;
					tracker.upSince = null;
					if (lived >= STABLE_MS) tracker.failures = 0;
					fail(name, tracker, messages.factory.supervisorProcessEnded(Math.round(lived / 1000)));
					if (tracker.gaveUp) continue;
				}
				if (now() >= tracker.nextAt) due.push(name);
			}

			if (due.length > 0) {
				const gate = await awaitDependencies(server);
				if (gate === "timeout") return 1;
				if (gate === "stop") { await publish("stopped"); return 0; }
				for (const name of due) {
					if (await stopRequested()) { await publish("stopped"); return 0; }
					const tracker = trackers[name];
					const started = await withProcessLock(runtime, layout, async (): Promise<ApiResult<boolean>> => {
						// Another start (`raf factory start`) may have brought it up, or a stop asked for it to stay down, while this waited.
						if (await exists(runtime, layout.processes[name].stop)) return apiOk(false);
						const identity = await readIdentity(runtime, layout, name);
						if (identity !== null && await isAlive(runtime, identity.pid, identity.pidCreated)) return apiOk(false);
						const result = await startProcess(runtime, layout, pointer, name, config);
						return result.ok ? apiOk(true) : result;
					});
					if (started.ok) {
						if (started.value) { tracker.starts += 1; tracker.upSince = now(); }
					} else fail(name, tracker, started.error.message);
				}
			}
			await stepSetup(server);
			const everyGaveUp = processesOf(server).every((name) => trackers[name].gaveUp);
			if (everyGaveUp) { await publish("gave-up"); await settleNotice(server); return 1; }
			await stepNotice(server);
			await publish("running");
		}
		await runtime.clock.sleep(SUPERVISOR_POLL_MS);
	}
};

// ---- start: the supervisor is left running ------------------------------------------------------------------------

const supervisorLaunchFailure = (runtime: RuntimePorts, detail: string): ApiResult<never> => apiFail(FACTORY_LAUNCH, messagesFor(runtime.language).factory.supervisorLaunchFailed(detail));

// Starts the supervisor unless one is alive (one supervisor per machine: a second would start the processes twice).
export const ensureSupervisor = async (runtime: RuntimePorts, layout: FactoryLayout = layoutOf(runtime)): Promise<ApiResult<JsonValue>> => {
	const messages = messagesFor(runtime.language).factory;
	const pointer = await readPointer(runtime, layout);
	if (pointer === null) return apiFail(FACTORY_NOT_INSTALLED, messages.notInstalled());
	return await withProcessLock(runtime, layout, async (): Promise<ApiResult<JsonValue>> => {
		const running = await readIdentity(runtime, layout, "supervisor");
		if (running !== null && await isAlive(runtime, running.pid, running.pidCreated)) return apiOk({ started: false, running: true, pid: running.pid });
		const cli = await cliPath(runtime);
		if (cli === null) return supervisorLaunchFailure(runtime, "state");
		await removeFile(runtime, layout.supervisor.stop);
		await removeFile(runtime, layout.supervisor.identity);
		await removeFile(runtime, layout.supervisorState);
		const spawned = await runtime.process.spawnDetached(rigCommand(runtime, cli, ["factory", "supervise"]), SUPERVISOR_START_GRACE_MS, STDERR_LIMIT, layout.supervisor.stderr, { windowsHide: true });
		if (!spawned.ok) return supervisorLaunchFailure(runtime, spawned.error);
		const { exited, exitCode, stderr, pid } = spawned.value;
		if (exited || pid === undefined) return supervisorLaunchFailure(runtime, stderr === "" ? String(exitCode) : stderr);
		const created = await runtime.process.createdAt([pid]);
		const pidCreated = created.ok ? created.value[String(pid)] : null;
		if (pidCreated === null || pidCreated === undefined) return supervisorLaunchFailure(runtime, created.ok ? String(pid) : created.error);
		const written = await atomicWrite(runtime.fs, layout.supervisor.identity, `${JSON.stringify({ pid, pidCreated, commit: pointer.commit, startedAt: runtime.clock.nowText() })}\n`, messagesFor(runtime.language));
		if (!written.ok) return supervisorLaunchFailure(runtime, written.error);
		return apiOk({ started: true, running: true, pid });
	});
};

// `raf factory start`: the processes, then the supervisor beside them. A process that failed to launch (the Docker stack not up yet at
// logon) does not leave the machine without the supervisor: it is started anyway and tries that process again once its dependencies
// answer. The processes that are up stay up when the supervisor cannot be started.
export const startFactory = async (runtime: RuntimePorts): Promise<ApiResult<JsonValue>> => {
	const outcome: StartOutcome = await startProcesses(runtime);
	if (!outcome.supervise) return outcome.result;
	const supervisor = await ensureSupervisor(runtime);
	if (!outcome.result.ok) {
		const retries = supervisor.ok ? ` ${messagesFor(runtime.language).factory.supervisorRetries()}` : "";
		return apiFail(outcome.result.error.code, `${outcome.result.error.message}${retries}`);
	}
	if (!supervisor.ok) return supervisor;
	const value = outcome.result.value;
	return apiOk(typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value, supervisor: supervisor.value } : value);
};
