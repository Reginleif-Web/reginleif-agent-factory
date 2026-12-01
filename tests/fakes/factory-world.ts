import type { ProcessOptions, RuntimePorts } from "../../src/ports.js";
import type { RigState } from "../../src/state.js";

import { ok } from "../../src/result.js";
import { createMemoryRuntime } from "./memory-runtime.js";
import type { MemoryRuntimeHarness } from "./memory-runtime.js";

export const WORLD_HOME = "/home/test";
export const WORLD_REPO = "/repo";
export const WORLD_ROOT = `${WORLD_HOME}/.agent-rig/factory`;
export const WORLD_STATE_PATH = `${WORLD_HOME}/.agent-rig/state.json`;
export const COMMIT_A = "a".repeat(40);
export const COMMIT_B = "b".repeat(40);
export const WORKER_PID = 4242;
export const WORKER_CREATED = "worker-created-1";
export const AGENT_PID = 5151;
export const AGENT_CREATED = "agent-created-1";
const NODE_VERSION = "v24.1.0\n";
const FREE_BYTES = "50000000000\n";
const COMMIT_TIME = "1700000000\n";
const SUCCESS = 0;
const FAILURE = 1;

export const SOURCE_FILES: Record<string, string> = {
	"package.json": `${JSON.stringify({ name: "factory", dependencies: { "left-pad": "1.3.0" } })}\n`,
	"package-lock.json": `${JSON.stringify({ packages: { "": {}, "node_modules/left-pad": { version: "1.3.0" } } })}\n`,
	"worker/main.ts": "export const worker = 1;\n",
	"index.ts": "export const factory = 1;\n",
};

export type FactoryWorld = {
	harness: MemoryRuntimeHarness;
	// The runtime with the process port replaced by the scripted one below.
	runtime: RuntimePorts;
	// Programs the scripted run was asked for, as "<command> <args>" lines.
	calls: string[];
	// Live processes by pid, with their creation time; start adds the worker, kills remove.
	table: Map<number, string>;
	killed: number[];
	spawned: string[][];
	// What `git rev-parse HEAD` answers, and the `git status --porcelain -- factory` text.
	setHead: (commit: string) => void;
	setDirty: (text: string) => void;
	setNode: (text: string) => void;
	// npm ci answers: ok by default.
	setNpmFails: (fails: boolean) => void;
	// When true the worker ends once it sees executor.stop (the contract); when false it ignores the stop file.
	setWorkerHonoursStop: (honours: boolean) => void;
	// Scheduled tasks and enabled systemd units the scripted schtasks / systemctl know about.
	tasks: Set<string>;
	units: Set<string>;
	// Adds a live fake agent to the process table and its executions/<id>/agent.json record.
	addAgent: (id: string, pid?: number, created?: string) => void;
};

export const seedWorldState = (harness: MemoryRuntimeHarness): void => {
	const state: RigState = { mode: "dev", paths: { repo: WORLD_REPO, hub: "/hub" }, features: {}, records: {}, badPairs: [], pendingHubRestart: null };
	harness.fs.seed(WORLD_STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
};

export const seedSource = (harness: MemoryRuntimeHarness, files: Record<string, string> = SOURCE_FILES): void => {
	for (const [relative, text] of Object.entries(files)) harness.fs.seed(`${WORLD_REPO}/factory/${relative}`, text);
};

export const createFactoryWorld = (platform: RuntimePorts["platform"] = "linux", options: { state?: boolean; source?: boolean } = {}): FactoryWorld => {
	const harness = createMemoryRuntime(platform);
	if (options.state !== false) seedWorldState(harness);
	if (options.source !== false) seedSource(harness);
	const calls: string[] = [];
	const table = new Map<number, string>();
	const killed: number[] = [];
	const spawned: string[][] = [];
	const tasks = new Set<string>();
	const units = new Set<string>();
	let head = COMMIT_A;
	let dirty = "";
	let node = NODE_VERSION;
	let npmFails = false;
	let honoursStop = true;

	const output = (stdout: string, exitCode: number = SUCCESS, stderr = "") => ok({ stdout, stderr, exitCode });
	const run = async (command: string, args: readonly string[], runOptions?: ProcessOptions) => {
		calls.push(`${command} ${args.join(" ")}`);
		if (command === "node" && args[0] === "--version") return output(node);
		if (command === "node" && args[0] === "-e") return output(FREE_BYTES);
		if (command === "git" && args[0] === "--version") return output("git version 2.50.0\n");
		if (command === "git" && args[2] === "rev-parse" && args[3] === "HEAD") return output(`${head}\n`);
		if (command === "git" && args[2] === "status") return output(dirty);
		if (command === "git" && args[2] === "log") return output(COMMIT_TIME);
		if ((command === "npm" || command === "npm.cmd") && args[0] === "ci") {
			if (npmFails) return output("", FAILURE, "npm ERR! failed");
			harness.fs.seed(`${runOptions?.cwd ?? ""}/node_modules/.package-lock.json`, "{}\n");
			return output("");
		}
		if (command === "schtasks") {
			const name = args[args.indexOf("/TN") + 1] ?? "";
			if (args[0] === "/Create") { tasks.add(name); return output("SUCCESS\n"); }
			if (args[0] === "/Delete") { tasks.delete(name); return output("SUCCESS\n"); }
			return tasks.has(name) ? output("task\n") : output("", FAILURE, "ERROR: not found");
		}
		if (command === "systemctl") {
			const unit = args[args.length - 1] ?? "";
			if (args[1] === "enable") { units.add(unit); return output(""); }
			if (args[1] === "disable") { units.delete(unit); return output(""); }
			if (args[1] === "is-enabled") return units.has(unit) ? output("enabled\n") : output("disabled\n", FAILURE);
			return output("");
		}
		return await harness.runtime.process.run(command, args, runOptions);
	};

	const runtime: RuntimePorts = {
		...harness.runtime,
		process: {
			...harness.runtime.process,
			run,
			spawnDetached: async (command) => {
				spawned.push([...command]);
				table.set(WORKER_PID, WORKER_CREATED);
				return ok({ exited: false, exitCode: null, stderr: "", pid: WORKER_PID });
			},
			createdAt: async (pids) => ok(Object.fromEntries(pids.map((pid) => [String(pid), table.get(pid) ?? null]))),
			killTree: async (pid) => { killed.push(pid); table.delete(pid); return ok(undefined); },
			killGroup: async (pid) => { killed.push(pid); table.delete(pid); return ok(undefined); },
		},
		clock: {
			...harness.runtime.clock,
			// A worker that honours the contract ends once the stop file is there; the sleep is the point where it notices.
			sleep: async (milliseconds) => {
				if (honoursStop && harness.fs.files.has(`${WORLD_ROOT}/executor.stop`)) table.delete(WORKER_PID);
				await harness.runtime.clock.sleep(milliseconds);
			},
		},
	};

	return {
		harness,
		runtime,
		calls,
		table,
		killed,
		spawned,
		setHead: (commit) => { head = commit; },
		setDirty: (text) => { dirty = text; },
		setNode: (text) => { node = text; },
		setNpmFails: (fails) => { npmFails = fails; },
		setWorkerHonoursStop: (honours) => { honoursStop = honours; },
		tasks,
		units,
		addAgent: (id, pid = AGENT_PID, created = AGENT_CREATED) => {
			table.set(pid, created);
			harness.fs.seed(`${WORLD_ROOT}/executions/${id}/agent.json`, `${JSON.stringify({ pid, pidCreated: created })}\n`);
		},
	};
};
