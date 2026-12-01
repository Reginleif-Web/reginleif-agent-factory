import type { RuntimePorts } from "./ports.js";
import type { ApiResult, JsonValue, ProgressEvent } from "./output.js";

import { atomicWrite, joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, FACTORY_IO, FACTORY_LAUNCH, FACTORY_NOT_INSTALLED, FACTORY_CORRUPT, FACTORY_STOP, PROGRESS_CODE_FACTORY_KILLING } from "./output.js";
import { autostartStatus } from "./factory-autostart.js";
import { layoutOf, readPointer, releaseDirOf, verifyRelease } from "./factory-release.js";
import type { FactoryLayout } from "./factory-release.js";
import { errorText } from "./result.js";
import { readState } from "./state.js";

// The worker's entry inside a release folder, and the command line Rig starts it with (the worker contract):
//   node <release>/factory/worker/main.ts --release-dir <release> --factory-root <factory root>
// The worker runs in the foreground, so the pid Rig gets is the worker's own pid.
export const EXECUTOR_ENTRY = joinPath("factory", "worker", "main.ts");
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

type Identity = { pid: number; pidCreated: string; commit: string; startedAt: string };
type Agent = { id: string; pid: number; pidCreated: string };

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

const readIdentity = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<Identity | null> => {
	const value = await readJson(runtime, layout.executor);
	if (value === null || typeof value.pid !== "number" || typeof value.pidCreated !== "string" || typeof value.commit !== "string") return null;
	return { pid: value.pid, pidCreated: value.pidCreated, commit: value.commit, startedAt: typeof value.startedAt === "string" ? value.startedAt : "" };
};

// A process is the same one when its creation time still matches; a reused pid has another creation time.
const isAlive = async (runtime: RuntimePorts, pid: number, created: string): Promise<boolean> => {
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

const removeFile = async (runtime: RuntimePorts, path: string): Promise<void> => {
	try { await runtime.fs.remove(path); }
	catch { /* the file is already gone */ }
};

// ---- start ----------------------------------------------------------------------------------------------------------

export const startExecutor = async (runtime: RuntimePorts): Promise<ApiResult<JsonValue>> => {
	const messages = messagesFor(runtime.language).factory;
	const layout = layoutOf(runtime);
	const pointer = await readPointer(runtime, layout);
	if (pointer === null) return apiFail(FACTORY_NOT_INSTALLED, messages.notInstalled());
	const running = await readIdentity(runtime, layout);
	if (running !== null && await isAlive(runtime, running.pid, running.pidCreated)) {
		return apiOk({ started: false, running: true, pid: running.pid, commit: running.commit });
	}
	const dir = releaseDirOf(layout, pointer.commit);
	const problems = await verifyRelease(runtime, dir);
	if (problems.length > 0) return apiFail(FACTORY_CORRUPT, messages.releaseCorrupt(problems.join(",")));
	const entry = joinPath(dir, EXECUTOR_ENTRY);
	if ((await runtime.fs.stat(entry)) === null) return apiFail(FACTORY_LAUNCH, messages.entryMissing(entry));

	await removeFile(runtime, layout.stop);
	await removeFile(runtime, layout.executor);
	const spawned = await runtime.process.spawnDetached(["node", entry, "--release-dir", dir, "--factory-root", layout.root], START_GRACE_MS, STDERR_LIMIT, layout.stderr, { windowsHide: true });
	if (!spawned.ok) return apiFail(FACTORY_LAUNCH, messages.launchFailed(spawned.error));
	const { exited, exitCode, stderr, pid } = spawned.value;
	if (exited || pid === undefined) return apiFail(FACTORY_LAUNCH, messages.launchFailed(stderr === "" ? String(exitCode) : stderr));
	const created = await runtime.process.createdAt([pid]);
	const pidCreated = created.ok ? created.value[String(pid)] : null;
	if (pidCreated === null || pidCreated === undefined) return apiFail(FACTORY_LAUNCH, messages.launchFailed(created.ok ? String(pid) : created.error));
	const identity: Identity = { pid, pidCreated, commit: pointer.commit, startedAt: runtime.clock.nowText() };
	const written = await atomicWrite(runtime.fs, layout.executor, `${JSON.stringify(identity)}\n`, messagesFor(runtime.language));
	if (!written.ok) return apiFail(FACTORY_IO, messages.io(written.error));
	return apiOk({ started: true, running: true, pid, commit: pointer.commit });
};

// ---- stop -----------------------------------------------------------------------------------------------------------

// Stops the executor only. Running agents are left alone unless `killAgents` is set; then the agents that are alive are
// announced through `writeProgress` before anything is killed.
export const stopExecutor = async (runtime: RuntimePorts, killAgents: boolean, writeProgress: (event: ProgressEvent) => void): Promise<ApiResult<JsonValue>> => {
	const messages = messagesFor(runtime.language).factory;
	const layout = layoutOf(runtime);
	const identity = await readIdentity(runtime, layout);
	const wasRunning = identity !== null && await isAlive(runtime, identity.pid, identity.pidCreated);
	const agents = await liveAgents(runtime, layout);
	if (killAgents && agents.length > 0) writeProgress({ code: PROGRESS_CODE_FACTORY_KILLING, data: { agents: agents.map((agent) => ({ pid: agent.pid })) } });

	if (identity !== null && wasRunning) {
		try { await runtime.fs.writeText(layout.stop, `${runtime.clock.nowText()}\n`); }
		catch (error) { return apiFail(FACTORY_IO, messages.io(errorText(error))); }
		const ended = await waitGone(runtime, identity.pid, identity.pidCreated, STOP_GRACE_MS);
		if (!ended && !(await killProcess(runtime, identity.pid, identity.pidCreated))) return apiFail(FACTORY_STOP, messages.stopNotConfirmed());
	}
	await removeFile(runtime, layout.executor);
	await removeFile(runtime, layout.stop);

	if (!killAgents) return apiOk({ wasRunning, stopped: true, agentsLeft: agents.length, agentsKilled: 0 });
	const stuck: number[] = [];
	for (const agent of agents) if (!(await killProcess(runtime, agent.pid, agent.pidCreated))) stuck.push(agent.pid);
	if (stuck.length > 0) return apiFail(FACTORY_STOP, messages.killFailed(stuck.join(",")));
	return apiOk({ wasRunning, stopped: true, agentsLeft: 0, agentsKilled: agents.length });
};

// ---- status ---------------------------------------------------------------------------------------------------------

export const executorStatus = async (runtime: RuntimePorts): Promise<ApiResult<JsonValue>> => {
	const layout = layoutOf(runtime);
	const pointer = await readPointer(runtime, layout);
	const identity = await readIdentity(runtime, layout);
	const running = identity !== null && await isAlive(runtime, identity.pid, identity.pidCreated);
	const intact = pointer === null ? false : (await verifyRelease(runtime, releaseDirOf(layout, pointer.commit))).length === 0;
	return apiOk({
		executor: running && identity !== null ? { running: true, pid: identity.pid, commit: identity.commit, startedAt: identity.startedAt } : { running: false, pid: null, commit: null, startedAt: null },
		release: { commit: pointer?.commit ?? null, previous: pointer?.previous ?? null, intact },
		autostart: await autostartStatus(runtime),
		executions: await countExecutions(runtime, layout),
		restartNeeded: running && identity !== null && pointer !== null && identity.commit !== pointer.commit,
	});
};

// ---- diagnose -------------------------------------------------------------------------------------------------------

type Check = { name: string; ok: boolean; detail: string };

const runText = async (runtime: RuntimePorts, program: string, args: string[]): Promise<string | null> => {
	const run = await runtime.process.run(program, args);
	return run.ok && run.value.exitCode === 0 ? run.value.stdout.trim() : null;
};

// Checks that need no server: where things are, the tools, free disk, the clock. Details are tokens and numbers.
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

	const stamp = runtime.clock.nowText().replace(/[:.]/gu, "-");
	const report = joinPath(layout.reports, `diagnose-${stamp}.json`);
	const ok = checks.every((check) => check.ok);
	const written = await atomicWrite(runtime.fs, report, `${JSON.stringify({ ok, checks }, null, "\t")}\n`, messagesFor(runtime.language));
	if (!written.ok) return apiFail(FACTORY_IO, messages.io(written.error));
	return apiOk({ ok, checks, report });
};
