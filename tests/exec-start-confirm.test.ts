import { describe, expect, test } from "bun:test";

import { EXEC_START_CONFIRM_MS, EXEC_START_POLL_MS, runExecRunner, startExec, startRigExec } from "../src/exec-core.js";
import { apiOk } from "../src/output.js";
import { err, ok } from "../src/result.js";
import { createMemoryRuntime, streamed } from "./fakes/memory-runtime.js";

// `exec start` reports success only once the runner has confirmed itself by writing identity.json. The clock is the fake one: its
// sleeps are recorded, never waited, so the bound is judged by the sleeps the start asked for.
const HOME = "/home/test";
const ROOT = `${HOME}/.raf/exec`;
const PID = 100;
const BORN = "born";
const build = async () => apiOk({ argv: ["fake"], env: {}, files: [] });
const seed = () => {
	const h = createMemoryRuntime("linux");
	h.fs.seed(`${HOME}/.raf/state.json`, JSON.stringify({ mode: "dev", paths: { repo: "/repo", hub: "/hub" }, features: {}, records: {}, badPairs: [], pendingHubRestart: null }));
	h.fs.directories.add("/work");
	return h;
};
// A process table with one runner pid: alive from the spawn until `die()`.
const table = (h: ReturnType<typeof seed>) => {
	const state = { alive: true, killed: [] as number[] };
	h.runtime.process.createdAt = async () => ok({ [PID]: state.alive ? BORN : null });
	h.runtime.process.killGroup = async (pid) => { state.killed.push(pid); state.alive = false; return ok(undefined); };
	return state;
};

describe("exec start confirmation", () => {
	test("a runner that writes its identity is a successful start, with no wait", async () => {
		const h = seed();
		table(h);
		const started = await startExec(h.runtime, "bash", "/work", "echo hi");
		expect(started).toMatchObject({ ok: true, value: { id: "event-1", pid: PID } });
		expect(h.sleeps).toEqual([]);
		const rig = await startRigExec(h.runtime, ["language"]);
		expect(rig).toMatchObject({ ok: true, value: { id: "event-2", shell: "raf" } });
	});

	test("a runner that exits at once makes the start fail, with its stderr, and the run ends lost", async () => {
		const h = seed();
		const state = table(h);
		h.runtime.process.spawnDetached = async (_command, _grace, _limit, stderrPath) => {
			h.fs.seed(stderrPath, "cannot run the command line\n");
			state.alive = false;
			return ok({ exited: false, exitCode: null, stderr: "", pid: PID });
		};
		// The runner is alive when the start looks right after the spawn, and gone at the next look.
		let looks = 0;
		h.runtime.process.createdAt = async () => ok({ [PID]: looks++ === 0 ? BORN : null });
		const started = await startExec(h.runtime, "bash", "/work", "echo hi");
		expect(started).toMatchObject({ ok: false, error: { code: "exec-launch" } });
		expect(!started.ok && started.error.message).toContain("cannot run the command line");
		expect(h.fs.files.get(`${ROOT}/event-1/exit.json`)).toContain("start-failed");
		expect(state.killed).toEqual([]);
		expect(h.sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(EXEC_START_CONFIRM_MS);
	});

	test("a runner that never confirms makes the start fail after the bound, and the runner is closed by pid", async () => {
		const h = seed();
		const state = table(h);
		h.runtime.process.spawnDetached = async () => ok({ exited: false, exitCode: null, stderr: "", pid: PID });
		const started = await startExec(h.runtime, "bash", "/work", "echo hi");
		expect(started).toMatchObject({ ok: false, error: { code: "exec-launch" } });
		expect(!started.ok && started.error.message).toContain("did not confirm");
		expect(state.killed).toEqual([PID]);
		expect(state.alive).toBe(false);
		expect(h.sleeps.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(EXEC_START_CONFIRM_MS);
		expect(h.sleeps.every((ms) => ms === EXEC_START_POLL_MS)).toBe(true);
		expect(h.fs.files.get(`${ROOT}/event-1/exit.json`)).toContain("start-failed");
	});

	test("a process that holds the pid with another creation time is never killed", async () => {
		const h = seed();
		const state = table(h);
		let looks = 0;
		h.runtime.process.createdAt = async () => ok({ [PID]: looks++ === 0 ? BORN : "someone-else" });
		h.runtime.process.spawnDetached = async () => ok({ exited: false, exitCode: null, stderr: "", pid: PID });
		expect(await startExec(h.runtime, "bash", "/work", "echo hi")).toMatchObject({ ok: false });
		expect(state.killed).toEqual([]);
	});

	// A start that was abandoned must make a later launch impossible, even when the runner cannot be killed (its creation time was
	// never read) because it was only slow: the stop request is written first, and the runner honours it before launching.
	test("a slow runner whose start was abandoned (creation time unknown, so no kill) never launches its command", async () => {
		const h = seed();
		h.runtime.lock.process.pid = PID;
		h.runtime.process.createdAt = async () => err("process table unavailable");
		h.runtime.process.spawnDetached = async () => ok({ exited: false, exitCode: null, stderr: "", pid: PID });
		const killed: number[] = [];
		h.runtime.process.killGroup = async (pid) => { killed.push(pid); return ok(undefined); };
		const started = await startExec(h.runtime, "bash", "/work", "echo hi");
		expect(started).toMatchObject({ ok: false, error: { code: "exec-launch" } });
		expect(killed).toEqual([]);
		expect(h.fs.files.has(`${ROOT}/event-1/stop-request`)).toBe(true);
		expect(h.fs.files.get(`${ROOT}/event-1/exit.json`)).toContain("start-failed");

		// The runner finally gets going.
		h.runtime.process.createdAt = async () => ok({ [PID]: BORN });
		let launched = 0;
		h.runtime.process.runStreaming = async () => { launched += 1; return streamed(0); };
		await runExecRunner(h.runtime, "event-1", build);
		expect(launched).toBe(0);
		expect(h.fs.files.get(`${ROOT}/event-1/exit.json`)).toContain("start-failed");
	});

	test("the stop request is written before any kill", async () => {
		const h = seed();
		table(h);
		h.runtime.process.spawnDetached = async () => ok({ exited: false, exitCode: null, stderr: "", pid: PID });
		const seen: boolean[] = [];
		h.runtime.process.killGroup = async () => { seen.push(h.fs.files.has(`${ROOT}/event-1/stop-request`)); return ok(undefined); };
		await startExec(h.runtime, "bash", "/work", "echo hi");
		expect(seen).toEqual([true]);
	});

	test("a stop request that lands while the runner builds its command line is honoured before the launch", async () => {
		const h = seed();
		h.runtime.lock.process.pid = PID;
		h.runtime.process.createdAt = async () => ok({ [PID]: BORN });
		h.fs.seed(`${ROOT}/event-1/record.json`, JSON.stringify({ id: "event-1", shell: "bash", cwd: "/work", text: "echo hi", startedAt: "2026-10-30T00:00:00.000Z" }));
		let launched = 0;
		h.runtime.process.runStreaming = async () => { launched += 1; return streamed(0); };
		// The abandoning start writes the request after the runner's first check and before its launch.
		const slowBuild = async () => { h.fs.seed(`${ROOT}/event-1/stop-request`, "2026-10-30T00:00:01.000Z"); return build(); };
		expect(await runExecRunner(h.runtime, "event-1", slowBuild)).toBe(0);
		expect(launched).toBe(0);
		expect(h.fs.files.get(`${ROOT}/event-1/exit.json`)).toContain("stopped");
	});

	test("a runner that cannot be killed is reported as still running", async () => {
		const h = seed();
		table(h);
		h.runtime.process.killGroup = async () => ok(undefined);
		h.runtime.process.spawnDetached = async () => ok({ exited: false, exitCode: null, stderr: "", pid: PID });
		const started = await startExec(h.runtime, "bash", "/work", "echo hi");
		expect(!started.ok && started.error.message).toContain("still running");
	});
});
