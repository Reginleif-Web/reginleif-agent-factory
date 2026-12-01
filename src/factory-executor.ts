import type { RuntimePorts } from "./ports.js";
import type { ApiResult, JsonValue, ProgressEvent } from "./output.js";

import { atomicWrite, joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, FACTORY_IO, FACTORY_LAUNCH, FACTORY_NOT_INSTALLED, FACTORY_CORRUPT, FACTORY_STOP, PROGRESS_CODE_FACTORY_KILLING } from "./output.js";
import { autostartStatus } from "./factory-autostart.js";
import { readPendingSetup, takeOwnerToken } from "./factory-provision.js";
import { layoutOf, readPointer, releaseDirOf, verifyRelease } from "./factory-release.js";
import type { FactoryLayout, HostProcessName, Pointer, ProcessFiles } from "./factory-release.js";
import { missingSecrets, readServerConfig } from "./factory-server.js";
import type { ServerConfig, ServerConfigState } from "./factory-server.js";
import { acquireLock } from "./lock.js";
import { errorText } from "./result.js";
import { readState } from "./state.js";

// The worker's entry inside a release folder, and the command line Rig starts it with (the worker contract):
//   node <release>/factory/worker/main.ts --release-dir <release> --factory-root <factory root>
// The worker runs in the foreground, so the pid Rig gets is the worker's own pid.
export const EXECUTOR_ENTRY = joinPath("factory", "worker", "main.ts");
// The server's two processes, started the same way from the same release folder (deployment.md "Server processes on this machine"):
//   node <release>/factory/api/main.ts --factory-root <factory root>
//   node <release>/factory/control/main.ts --release-dir <release> --factory-root <factory root>
// Only a machine with `<factory root>/server.json` starts them. Their settings are the AF_* of deployment.md, given in the environment
// (AF_SECRETS_DIR from server.json, the rest from its `env`); the passwords are never given, the processes read their own files.
export const API_ENTRY = joinPath("factory", "api", "main.ts");
export const CONTROL_ENTRY = joinPath("factory", "control", "main.ts");
// A worker that fails its start checks (release checksums, missing dependencies, a bad port) exits within a second or two;
// one still alive after this has passed its checks. Estimate for a Node 24 start with type stripping, not a measurement.
const START_GRACE_MS = 3000;
// The worker is asked to stop through a file and ends by itself; this is how long it may take to close its connections
// before the stop falls back to a kill. Conservative estimate for a worker that does not wait for its agents.
const STOP_GRACE_MS = 10_000;
// How long a kill is given to show in the process table (the same order as the exec runner's stop grace).
const KILL_VERIFY_MS = 5000;
const POLL_MS = 250;
const STDERR_LIMIT = 4000;
// A factory run needs room for images, the database and agent working folders; below this the diagnosis warns.
// A conservative estimate, not a measurement; it is a warning, never a gate.
const MIN_FREE_BYTES = 10 * 1024 ** 3;
const MS_PER_SECOND = 1000;
const DISK_PROBE_SCRIPT = "const s=require('fs').statfsSync(process.argv[1]);console.log(String(s.bavail*s.bsize))";

// Start order: the API first (the worker registers with it), then the Control Worker, then the worker. Stop is the reverse: the worker
// stops taking work first, the API goes last.
export const START_ORDER: readonly HostProcessName[] = ["api", "control", "executor"];
const STOP_ORDER: readonly HostProcessName[] = ["executor", "control", "api"];
const ENTRY: Record<HostProcessName, string> = { executor: EXECUTOR_ENTRY, api: API_ENTRY, control: CONTROL_ENTRY };

export type Identity = { pid: number; pidCreated: string; commit: string; startedAt: string };
type Agent = { id: string; pid: number; pidCreated: string };
type Started = { started: boolean; running: boolean; pid: number; commit: string };

const commandOf = (name: HostProcessName, entry: string, dir: string, root: string): string[] => {
	// The same two options for the worker and the Control Worker (one root and one release folder from one layout); the API needs the root only.
	return name === "api" ? ["node", entry, "--factory-root", root] : ["node", entry, "--release-dir", dir, "--factory-root", root];
};

const environmentOf = (name: HostProcessName, config: ServerConfig | null): Record<string, string> | undefined =>
	name === "executor" || config === null ? undefined : { ...config.env, AF_SECRETS_DIR: config.secretsDir };

const parseObject = (text: string): Record<string, unknown> | null => {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
	} catch {
		return null;
	}
};

const readJson = async (runtime: RuntimePorts, path: string): Promise<Record<string, unknown> | null> => {
	try { return parseObject(await runtime.fs.readText(path)); }
	catch { return null; }
};

// The supervisor is not a host process of the release, but it keeps the same three files and the same identity (pid plus creation time).
export type ManagedName = HostProcessName | "supervisor";
export const filesOfManaged = (layout: FactoryLayout, name: ManagedName): ProcessFiles => (name === "supervisor" ? layout.supervisor : layout.processes[name]);

export const readIdentity = async (runtime: RuntimePorts, layout: FactoryLayout, name: ManagedName): Promise<Identity | null> => {
	const value = await readJson(runtime, filesOfManaged(layout, name).identity);
	if (value === null || typeof value.pid !== "number" || typeof value.pidCreated !== "string" || typeof value.commit !== "string") return null;
	return { pid: value.pid, pidCreated: value.pidCreated, commit: value.commit, startedAt: typeof value.startedAt === "string" ? value.startedAt : "" };
};

// A process is the same one when its creation time still matches; a reused pid has another creation time.
export const isAlive = async (runtime: RuntimePorts, pid: number, created: string): Promise<boolean> => {
	const times = await runtime.process.createdAt([pid]);
	return times.ok && times.value[String(pid)] === created;
};

const waitGone = async (runtime: RuntimePorts, pid: number, created: string, limitMs: number): Promise<boolean> => {
	for (let waited = 0; waited <= limitMs; waited += POLL_MS) {
		if (!(await isAlive(runtime, pid, created))) return true;
		await runtime.clock.sleep(POLL_MS);
	}
	return false;
};

// The processes are detached into their own tree (Windows job or POSIX group), so one kill takes the whole tree.
const killProcess = async (runtime: RuntimePorts, pid: number, created: string): Promise<boolean> => {
	if (!(await isAlive(runtime, pid, created))) return true;
	const killed = runtime.platform === "windows" ? await runtime.process.killTree(pid, true) : await runtime.process.killGroup(pid);
	return killed.ok && await waitGone(runtime, pid, created, KILL_VERIFY_MS);
};

const liveAgents = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<Agent[]> => {
	let entries: { name: string; directory: boolean }[];
	try { entries = await runtime.fs.listDirectory(layout.executions); }
	catch { return []; }
	const found: Agent[] = [];
	for (const entry of entries) {
		if (!entry.directory) continue;
		const value = await readJson(runtime, joinPath(layout.executions, entry.name, "agent.json"));
		if (value === null || typeof value.pid !== "number" || typeof value.pidCreated !== "string") continue;
		if (await isAlive(runtime, value.pid, value.pidCreated)) found.push({ id: entry.name, pid: value.pid, pidCreated: value.pidCreated });
	}
	return found;
};

const countExecutions = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<number> => {
	try { return (await runtime.fs.listDirectory(layout.executions)).filter((entry) => entry.directory).length; }
	catch { return 0; }
};

export const removeFile = async (runtime: RuntimePorts, path: string): Promise<void> => {
	try { await runtime.fs.remove(path); }
	catch { /* the file is already gone */ }
};

// ---- start ----------------------------------------------------------------------------------------------------------

const launchFailure = (runtime: RuntimePorts, name: HostProcessName, detail: string): ApiResult<never> => {
	const messages = messagesFor(runtime.language).factory;
	return apiFail(FACTORY_LAUNCH, name === "executor" ? messages.launchFailed(detail) : messages.hostProcessLaunchFailed(name, detail));
};

// Starts one process of the release and records its identity (pid plus creation time). The caller has checked the release.
export const startProcess = async (runtime: RuntimePorts, layout: FactoryLayout, pointer: Pointer, name: HostProcessName, config: ServerConfig | null): Promise<ApiResult<Started>> => {
	const messages = messagesFor(runtime.language).factory;
	const files = layout.processes[name];
	const dir = releaseDirOf(layout, pointer.commit);
	const entry = joinPath(dir, ENTRY[name]);
	if ((await runtime.fs.stat(entry)) === null) return name === "executor" ? apiFail(FACTORY_LAUNCH, messages.entryMissing(entry)) : launchFailure(runtime, name, `entry-missing:${entry}`);

	await removeFile(runtime, files.stop);
	await removeFile(runtime, files.identity);
	const environment = environmentOf(name, config);
	const spawned = await runtime.process.spawnDetached(commandOf(name, entry, dir, layout.root), START_GRACE_MS, STDERR_LIMIT, files.stderr, { windowsHide: true, ...(environment === undefined ? {} : { environment }) });
	if (!spawned.ok) return launchFailure(runtime, name, spawned.error);
	const { exited, exitCode, stderr, pid } = spawned.value;
	if (exited || pid === undefined) return launchFailure(runtime, name, stderr === "" ? String(exitCode) : stderr);
	const created = await runtime.process.createdAt([pid]);
	const pidCreated = created.ok ? created.value[String(pid)] : null;
	if (pidCreated === null || pidCreated === undefined) return launchFailure(runtime, name, created.ok ? String(pid) : created.error);
	const identity: Identity = { pid, pidCreated, commit: pointer.commit, startedAt: runtime.clock.nowText() };
	const written = await atomicWrite(runtime.fs, files.identity, `${JSON.stringify(identity)}\n`, messagesFor(runtime.language));
	if (!written.ok) return apiFail(FACTORY_IO, messages.io(written.error));
	return apiOk({ started: true, running: true, pid, commit: pointer.commit });
};

// Which processes this machine runs: the worker always, the API and the Control Worker only where server.json is.
export const processesOf = (server: ServerConfigState): readonly HostProcessName[] => (server.kind === "ok" ? START_ORDER : ["executor"]);

// Deciding that a process is not running and starting it is one step: two starters (`raf factory start` and the supervisor) that both
// found it missing would both spawn it, and the first would run on with no identity file. This lock (the one of Rig's lock module, in its
// own file) makes the step one at a time; a holder that died is taken over by the lock's own check of pid and start time.
export const withProcessLock = async <T>(runtime: RuntimePorts, layout: FactoryLayout, action: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> => {
	const messages = messagesFor(runtime.language);
	const locked = await acquireLock({ ...runtime.lock, lockPath: layout.processLock, messages }, () => undefined);
	if (!locked.ok) return apiFail(FACTORY_IO, messages.factory.io(locked.error));
	let result: ApiResult<T>;
	try { result = await action(); }
	finally { await locked.value.release(); }
	return result;
};

// The worker's own outcome, with the API's and the Control Worker's beside it on a server machine.
const withServerParts = (outcomes: Record<HostProcessName, JsonValue | undefined>, server: boolean): JsonValue =>
	server ? { ...(outcomes.executor as Record<string, JsonValue>), api: outcomes.api ?? null, control: outcomes.control ?? null } : outcomes.executor as JsonValue;

// `supervise` tells whether a supervisor has something to do after this start: the release is installed and intact and the server file is
// readable, so a process that failed to launch (the database not up yet at logon) is worth retrying. A start that is refused for another
// reason (nothing installed, a bad server.json, a corrupt release) is not: a retry would be refused the same way.
export type StartOutcome = { result: ApiResult<JsonValue>; supervise: boolean };

export const startProcesses = async (runtime: RuntimePorts): Promise<StartOutcome> => {
	const messages = messagesFor(runtime.language).factory;
	const layout = layoutOf(runtime);
	const pointer = await readPointer(runtime, layout);
	if (pointer === null) return { result: apiFail(FACTORY_NOT_INSTALLED, messages.notInstalled()), supervise: false };
	// A server.json that cannot be read starts nothing: half a server would look like a working one.
	const server = await readServerConfig(runtime, layout);
	if (server.kind === "invalid") return { result: apiFail(FACTORY_LAUNCH, messages.serverConfigInvalid(server.problem)), supervise: false };
	const config = server.kind === "ok" ? server.config : null;

	let supervise = false;
	const result = await withProcessLock(runtime, layout, async (): Promise<ApiResult<JsonValue>> => {
		const outcomes: Record<HostProcessName, JsonValue | undefined> = { executor: undefined, api: undefined, control: undefined };
		const toStart: HostProcessName[] = [];
		for (const name of processesOf(server)) {
			const running = await readIdentity(runtime, layout, name);
			if (running !== null && await isAlive(runtime, running.pid, running.pidCreated)) outcomes[name] = { started: false, running: true, pid: running.pid, commit: running.commit };
			else toStart.push(name);
		}
		if (toStart.length > 0) {
			const problems = await verifyRelease(runtime, releaseDirOf(layout, pointer.commit));
			if (problems.length > 0) return apiFail(FACTORY_CORRUPT, messages.releaseCorrupt(problems.join(",")));
			supervise = true;
			for (const name of START_ORDER) {
				if (!toStart.includes(name)) continue;
				const started = await startProcess(runtime, layout, pointer, name, config);
				if (!started.ok) return started;
				outcomes[name] = started.value;
			}
		}
		supervise = true;
		return apiOk(withServerParts(outcomes, config !== null));
	});
	return { result, supervise };
};

// The processes only; the command also leaves the supervisor running (src/factory-supervisor.ts `startFactory`).
export const startExecutor = async (runtime: RuntimePorts): Promise<ApiResult<JsonValue>> => (await startProcesses(runtime)).result;

// ---- stop -----------------------------------------------------------------------------------------------------------

// Asks one process to stop through its stop file and waits for it to end by itself; only a process that does not end in time is killed.
// Returns whether it was running once it is stopped (or was not running), else the failure.
const stopProcess = async (runtime: RuntimePorts, layout: FactoryLayout, name: ManagedName): Promise<{ wasRunning: boolean } | ApiResult<never>> => {
	const messages = messagesFor(runtime.language).factory;
	const files = filesOfManaged(layout, name);
	const identity = await readIdentity(runtime, layout, name);
	const wasRunning = identity !== null && await isAlive(runtime, identity.pid, identity.pidCreated);
	if (identity !== null && wasRunning) {
		try { await runtime.fs.writeText(files.stop, `${runtime.clock.nowText()}\n`); }
		catch (error) { return apiFail(FACTORY_IO, messages.io(errorText(error))); }
		const ended = await waitGone(runtime, identity.pid, identity.pidCreated, STOP_GRACE_MS);
		if (!ended && !(await killProcess(runtime, identity.pid, identity.pidCreated))) return apiFail(FACTORY_STOP, name === "executor" ? messages.stopNotConfirmed() : messages.hostProcessStopNotConfirmed(name));
	}
	await removeFile(runtime, files.identity);
	await removeFile(runtime, files.stop);
	return { wasRunning };
};

// Stops the host processes (the worker, then on a server the Control Worker and the API). Running agents are left alone unless
// `killAgents` is set; then the agents that are alive are announced through `writeProgress` before anything is killed. A process of the
// server is stopped wherever it runs, also when server.json has been removed since: its identity file is what says it is there.
export const stopExecutor = async (runtime: RuntimePorts, killAgents: boolean, writeProgress: (event: ProgressEvent) => void): Promise<ApiResult<JsonValue>> => {
	const messages = messagesFor(runtime.language).factory;
	const layout = layoutOf(runtime);
	const agents = await liveAgents(runtime, layout);
	if (killAgents && agents.length > 0) writeProgress({ code: PROGRESS_CODE_FACTORY_KILLING, data: { agents: agents.map((agent) => ({ pid: agent.pid })) } });

	// The supervisor goes first: a process that ends after this point must not be started again. It leaves the processes alone when it
	// ends, so agents are untouched by it; they are left alone here too unless `killAgents` is set.
	const supervisor = await stopProcess(runtime, layout, "supervisor");
	if (!("wasRunning" in supervisor)) return supervisor;
	const was: Record<HostProcessName, boolean> = { executor: false, api: false, control: false };
	for (const name of STOP_ORDER) {
		const stopped = await stopProcess(runtime, layout, name);
		if (!("wasRunning" in stopped)) return stopped;
		was[name] = stopped.wasRunning;
	}
	const server = await readServerConfig(runtime, layout);
	const serverParts = server.kind === "ok" || was.api || was.control;
	const parts: Record<string, JsonValue> = {
		...(serverParts ? { api: { wasRunning: was.api, stopped: true }, control: { wasRunning: was.control, stopped: true } } : {}),
		...(supervisor.wasRunning ? { supervisor: { wasRunning: true, stopped: true } } : {}),
	};

	if (!killAgents) return apiOk({ wasRunning: was.executor, stopped: true, agentsLeft: agents.length, agentsKilled: 0, ...parts });
	const stuck: number[] = [];
	for (const agent of agents) if (!(await killProcess(runtime, agent.pid, agent.pidCreated))) stuck.push(agent.pid);
	if (stuck.length > 0) return apiFail(FACTORY_STOP, messages.killFailed(stuck.join(",")));
	return apiOk({ wasRunning: was.executor, stopped: true, agentsLeft: 0, agentsKilled: agents.length, ...parts });
};

// ---- status ---------------------------------------------------------------------------------------------------------

type Report = { running: boolean; pid: number | null; commit: string | null; startedAt: string | null };

const reportOf = async (runtime: RuntimePorts, layout: FactoryLayout, name: ManagedName): Promise<Report> => {
	const identity = await readIdentity(runtime, layout, name);
	const running = identity !== null && await isAlive(runtime, identity.pid, identity.pidCreated);
	return running && identity !== null ? { running: true, pid: identity.pid, commit: identity.commit, startedAt: identity.startedAt } : { running: false, pid: null, commit: null, startedAt: null };
};

// Phases after which the supervisor is gone on purpose or has given up; a supervisor that is not running in any other phase died.
const SUPERVISOR_FINAL_PHASES: ReadonlySet<string> = new Set(["stopped", "gave-up", "dependencies-unavailable"]);

// What the supervisor wrote about itself (src/factory-supervisor.ts), with the running flag of its identity. A supervisor that is not
// running and did not end in a final phase is `lost`: it was killed or the machine went down, and `raf factory start` brings it back.
const supervisorReport = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<JsonValue> => {
	const report = await reportOf(runtime, layout, "supervisor");
	const state = await readJson(runtime, layout.supervisorState);
	const written = typeof state?.phase === "string" ? state.phase : null;
	const phase = written === null ? null : report.running || SUPERVISOR_FINAL_PHASES.has(written) ? written : "lost";
	const list = (value: unknown): JsonValue => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
	return { ...report, phase, waiting: list(state?.waiting), gaveUp: list(state?.gaveUp) };
};

// The server setup that `install --server` left for the supervisor (src/factory-provision.ts), as the supervisor reports it, and the owner
// token it kept: shown here once and then gone from the credential store (the one place it is ever shown). Only a machine that has a
// pending setup, a kept token, or the server mark has a `setup` entry.
const setupReport = async (runtime: RuntimePorts, layout: FactoryLayout, isServer: boolean): Promise<JsonValue | null> => {
	const pending = await readPendingSetup(runtime, layout);
	const token = await takeOwnerToken(runtime, layout);
	if (!isServer && pending.kind === "absent" && token.kind === "none") return null;
	const state = await readJson(runtime, layout.supervisorState);
	return {
		pending: pending.kind !== "absent",
		supervisor: typeof state?.setup === "string" ? state.setup : null,
		error: typeof state?.setupError === "string" ? state.setupError : null,
		ownerToken: token.kind === "shown" ? token.token : null,
		...(token.kind === "error" ? { ownerTokenError: token.reason } : {}),
	};
};

export const executorStatus = async (runtime: RuntimePorts): Promise<ApiResult<JsonValue>> => {
	const layout = layoutOf(runtime);
	const pointer = await readPointer(runtime, layout);
	const server = await readServerConfig(runtime, layout);
	const reports: Record<HostProcessName, Report> = { executor: await reportOf(runtime, layout, "executor"), api: await reportOf(runtime, layout, "api"), control: await reportOf(runtime, layout, "control") };
	const intact = pointer === null ? false : (await verifyRelease(runtime, releaseDirOf(layout, pointer.commit))).length === 0;
	const restartNeeded = pointer !== null && STOP_ORDER.some((name) => reports[name].running && reports[name].commit !== pointer.commit);
	// The server's two processes are reported where the machine is a server, or where one of them is still running (a removed server.json
	// must not hide a live process).
	const showServer = server.kind === "ok" || reports.api.running || reports.control.running;
	const setup = await setupReport(runtime, layout, server.kind === "ok");
	return apiOk({
		// The machine's role: `server` where server.json is valid, `invalid` where it is there and refused, else `worker`.
		role: server.kind === "ok" ? "server" : server.kind === "invalid" ? "invalid" : "worker",
		executor: reports.executor,
		supervisor: await supervisorReport(runtime, layout),
		...(showServer ? { api: reports.api, control: reports.control } : {}),
		...(server.kind === "invalid" ? { server: { problem: server.problem } } : {}),
		...(setup === null ? {} : { setup }),
		release: { commit: pointer?.commit ?? null, previous: pointer?.previous ?? null, intact },
		autostart: await autostartStatus(runtime),
		executions: await countExecutions(runtime, layout),
		restartNeeded,
	});
};

// ---- diagnose -------------------------------------------------------------------------------------------------------

type Check = { name: string; ok: boolean; detail: string };

const runText = async (runtime: RuntimePorts, program: string, args: string[]): Promise<string | null> => {
	const run = await runtime.process.run(program, args);
	return run.ok && run.value.exitCode === 0 ? run.value.stdout.trim() : null;
};

// Checks that need no server: where things are, the tools, free disk, the clock. Details are tokens and numbers. On a server machine one
// more: the server file is valid and the two secret files are in the secrets directory (their presence, never their content).
export const diagnoseFactory = async (runtime: RuntimePorts): Promise<ApiResult<JsonValue>> => {
	const messages = messagesFor(runtime.language).factory;
	const layout = layoutOf(runtime);
	const checks: Check[] = [];
	const state = await readState(runtime.fs, runtime.dataRoot, messagesFor(runtime.language));
	const repo = state.ok ? state.value.paths.repo : null;

	const missing: string[] = [];
	if (repo === null) missing.push("state");
	else if ((await runtime.fs.stat(joinPath(repo, "factory", "package.json"))) === null) missing.push("factory/package.json");
	const pointer = await readPointer(runtime, layout);
	if (pointer !== null && (await runtime.fs.stat(joinPath(releaseDirOf(layout, pointer.commit), "manifest.json"))) === null) missing.push("release");
	checks.push({ name: "paths", ok: missing.length === 0, detail: missing.length === 0 ? layout.root : `missing:${missing.join(",")}` });

	const nodeVersion = await runText(runtime, "node", ["--version"]);
	checks.push({ name: "node", ok: nodeVersion !== null && Number(/^v?(\d+)/u.exec(nodeVersion)?.[1] ?? 0) >= 24, detail: nodeVersion ?? "missing" });

	const gitVersion = await runText(runtime, "git", ["--version"]);
	const head = repo === null ? null : await runText(runtime, "git", ["-C", repo, "rev-parse", "HEAD"]);
	const dirty = repo === null ? null : await runText(runtime, "git", ["-C", repo, "status", "--porcelain", "--", "factory"]);
	checks.push({ name: "git", ok: gitVersion !== null && head !== null && dirty === "", detail: head === null ? "no-head" : dirty === "" ? head : "factory-dirty" });

	const free = await runText(runtime, "node", ["-e", DISK_PROBE_SCRIPT, runtime.home]);
	const freeBytes = free === null ? Number.NaN : Number(free);
	checks.push({ name: "disk", ok: Number.isFinite(freeBytes) && freeBytes >= MIN_FREE_BYTES, detail: Number.isFinite(freeBytes) ? String(freeBytes) : "unknown" });

	const commitTime = repo === null ? null : await runText(runtime, "git", ["-C", repo, "log", "-1", "--format=%ct"]);
	const nowSeconds = Math.floor(runtime.clock.now().getTime() / MS_PER_SECOND);
	checks.push({ name: "clock", ok: commitTime !== null && Number.isFinite(Number(commitTime)) && nowSeconds >= Number(commitTime), detail: runtime.clock.nowText() });

	const server = await readServerConfig(runtime, layout);
	if (server.kind === "invalid") checks.push({ name: "server", ok: false, detail: `config:${server.problem}` });
	else if (server.kind === "ok") {
		const absent = await missingSecrets(runtime, server.config);
		checks.push({ name: "server", ok: absent.length === 0, detail: absent.length === 0 ? "ok" : `secrets-missing:${absent.join(",")}` });
	}

	const stamp = runtime.clock.nowText().replace(/[:.]/gu, "-");
	const report = joinPath(layout.reports, `diagnose-${stamp}.json`);
	const ok = checks.every((check) => check.ok);
	const written = await atomicWrite(runtime.fs, report, `${JSON.stringify({ ok, checks }, null, "\t")}\n`, messagesFor(runtime.language));
	if (!written.ok) return apiFail(FACTORY_IO, messages.io(written.error));
	return apiOk({ ok, checks, report });
};
