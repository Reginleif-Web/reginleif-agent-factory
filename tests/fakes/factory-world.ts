import type { ProcessOptions, RuntimePorts } from "../../src/ports.js";
import type { RigState } from "../../src/state.js";

import { ok } from "../../src/result.js";
import { createMemoryRuntime } from "./memory-runtime.js";
import type { MemoryRuntimeHarness } from "./memory-runtime.js";

export const WORLD_HOME = "/home/test";
export const WORLD_REPO = "/repo";
export const WORLD_ROOT = `${WORLD_HOME}/.raf/factory`;
export const WORLD_STATE_PATH = `${WORLD_HOME}/.raf/state.json`;
export const COMMIT_A = "a".repeat(40);
export const COMMIT_B = "b".repeat(40);
export const WORKER_PID = 4242;
export const WORKER_CREATED = "worker-created-1";
// The server's two processes: the fake spawn tells them from the entry file it is asked to start.
export const API_PID = 4343;
export const API_CREATED = "api-created-1";
export const CONTROL_PID = 4444;
export const CONTROL_CREATED = "control-created-1";
// The supervisor `raf factory start` leaves running (`raf factory supervise`); the fake spawn tells it from the processes by its command.
export const SUPERVISOR_PID = 4545;
export const SUPERVISOR_CREATED = "supervisor-created-1";
export const SECRETS_DIR = "/home/test/secrets";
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
	"api/main.ts": "export const api = 1;\n",
	"control/main.ts": "export const control = 1;\n",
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
	// The environment each spawn was given on top of the caller's own, in the order of `spawned` (undefined: none).
	spawnedEnvironment: (Readonly<Record<string, string>> | undefined)[];
	// What `git rev-parse HEAD` answers, and the `git status --porcelain -- factory` text.
	setHead: (commit: string) => void;
	setDirty: (text: string) => void;
	setNode: (text: string) => void;
	// npm ci answers: ok by default.
	setNpmFails: (fails: boolean) => void;
	// When true every process ends once it sees its `<name>.stop` (the contract); when false they ignore the stop file.
	setWorkerHonoursStop: (honours: boolean) => void;
	// When false the supervisor fake does not end by itself at its stop file: a test that runs the real supervisor loop ends it from its own result.
	setSupervisorHonoursStop: (honours: boolean) => void;
	// Makes this machine a server: writes `server.json` with these contents (default: the secrets folder and one setting) and the two secret files.
	makeServer: (config?: Record<string, unknown>) => void;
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
	// The account name `install --server` falls back to for the owner's name (tests that need none delete it).
	harness.environment.set("USERNAME", "tester");
	if (options.state !== false) seedWorldState(harness);
	if (options.source !== false) seedSource(harness);
	const calls: string[] = [];
	const table = new Map<number, string>();
	const killed: number[] = [];
	const spawned: string[][] = [];
	const spawnedEnvironment: (Readonly<Record<string, string>> | undefined)[] = [];
	const tasks = new Set<string>();
	const units = new Set<string>();
	let head = COMMIT_A;
	let dirty = "";
	let node = NODE_VERSION;
	let npmFails = false;
	let honoursStop = true;
	let supervisorHonoursStop = true;

	const output = (stdout: string, exitCode: number = SUCCESS, stderr = "") => ok({ stdout, stderr, exitCode });
	const run = async (command: string, args: readonly string[], runOptions?: ProcessOptions) => {
		calls.push(`${command} ${args.join(" ")}`);
		if (command === "node" && args[0] === "--version") return output(node);
		// The server's setup script (`install --server`): by default the database is "not up yet" (exit 3, pending), so a test of the server mark
		// stays about the mark. tests/factory-join.test.ts scripts the real answers.
		if (command === "node" && String(args[0]).endsWith("/deploy/provision.ts")) return output("", 3, "the database is not reachable or not set up (fake)\n");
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
			spawnDetached: async (command, _graceMs, _stderrLimit, _stderrPath, options) => {
				spawned.push([...command]);
				spawnedEnvironment.push(options?.environment);
				const entry = command[1] ?? "";
				const [pid, created] = command[3] === "supervise" ? [SUPERVISOR_PID, SUPERVISOR_CREATED] : entry.endsWith("/api/main.ts") ? [API_PID, API_CREATED] : entry.endsWith("/control/main.ts") ? [CONTROL_PID, CONTROL_CREATED] : [WORKER_PID, WORKER_CREATED];
				table.set(pid, created);
				return ok({ exited: false, exitCode: null, stderr: "", pid });
			},
			createdAt: async (pids) => ok(Object.fromEntries(pids.map((pid) => [String(pid), table.get(pid) ?? null]))),
			killTree: async (pid) => { killed.push(pid); table.delete(pid); return ok(undefined); },
			killGroup: async (pid) => { killed.push(pid); table.delete(pid); return ok(undefined); },
		},
		clock: {
			...harness.runtime.clock,
			// A worker that honours the contract ends once the stop file is there; the sleep is the point where it notices.
			sleep: async (milliseconds) => {
				if (honoursStop) {
					for (const [name, pid] of [["executor", WORKER_PID], ["api", API_PID], ["control", CONTROL_PID], ["supervisor", SUPERVISOR_PID]] as const) if (name !== "supervisor" || supervisorHonoursStop) if (harness.fs.files.has(`${WORLD_ROOT}/${name}.stop`)) table.delete(pid);
				}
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
		spawnedEnvironment,
		makeServer: (config = { secretsDir: SECRETS_DIR, env: { AF_PG_PORT: "55433" } }) => {
			harness.fs.seed(`${WORLD_ROOT}/server.json`, `${JSON.stringify(config)}\n`);
			for (const name of ["af_api", "af_control"]) harness.fs.seed(`${SECRETS_DIR}/${name}`, "password-never-read\n");
		},
		setHead: (commit) => { head = commit; },
		setDirty: (text) => { dirty = text; },
		setNode: (text) => { node = text; },
		setNpmFails: (fails) => { npmFails = fails; },
		setWorkerHonoursStop: (honours) => { honoursStop = honours; },
		setSupervisorHonoursStop: (honours) => { supervisorHonoursStop = honours; },
		tasks,
		units,
		addAgent: (id, pid = AGENT_PID, created = AGENT_CREATED) => {
			table.set(pid, created);
			harness.fs.seed(`${WORLD_ROOT}/executions/${id}/agent.json`, `${JSON.stringify({ pid, pidCreated: created })}\n`);
		},
	};
};
