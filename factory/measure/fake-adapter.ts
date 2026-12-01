// The agent side of the measuring stack: an AgentAdapter whose "provider program" is the repository's stand-in agent
// (tests/runner-fake-agent.ts) started by the REAL runner (runner/main.ts) as a detached process, exactly the process tree a real run
// has (runner, then the unit, then the agent and its children). Nothing here talks to a model. What the agent does is a script of steps
// read from `<scriptsDir>/<executionId>.json` ({ steps, report }); without a file the agent ends at once.
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterCapabilities, AgentAdapter, CollectedRun, RunStatus, StartInput } from "../adapters/api.ts";
import type { ExecutionStore, RunnerLauncher } from "../adapters/runner-boundary.ts";
import { AgentReport } from "../contracts/machine-activities.ts";
import { isAlive } from "../tests/runner-wait.ts";

export const RUNNER_MAIN = fileURLToPath(new URL("../runner/main.ts", import.meta.url));
export const FAKE_AGENT = fileURLToPath(new URL("../tests/runner-fake-agent.ts", import.meta.url));

export interface AgentScript {
	readonly steps: readonly unknown[];
	readonly report?: unknown;
}

/** Starts the real runner as a detached process, as `raf exec` would. */
export const detachedLauncher = (executionsRoot: string, env: NodeJS.ProcessEnv = process.env): RunnerLauncher & { readonly pids: Map<string, number | undefined> } => {
	const pids = new Map<string, number | undefined>();
	return {
		pids,
		async launch(executionId) {
			const child = spawn(process.execPath, [RUNNER_MAIN, "--execution", executionId, "--root", executionsRoot], { detached: true, stdio: "ignore", windowsHide: true, env });
			child.unref();
			pids.set(executionId, child.pid);
			return `launch-${executionId}`;
		},
		async probe(executionId) {
			if (!pids.has(executionId)) return null;
			const pid = pids.get(executionId);
			return { launchId: `launch-${executionId}`, alive: pid !== undefined && isAlive(pid) };
		},
		async stop() {},
	};
};

export const readScript = async (scriptsDir: string, executionId: string): Promise<AgentScript> => {
	try {
		return JSON.parse(await readFile(join(scriptsDir, `${executionId}.json`), "utf8")) as AgentScript;
	} catch {
		return { steps: [] };
	}
};

export const createFakeAgentAdapter = (world: { open: (id: string) => ExecutionStore; launcher: RunnerLauncher; scriptsDir: string }): AgentAdapter => {
	const capabilities: AdapterCapabilities = { roles: ["implementer"], tools: [], kinds: ["implement"], resume: false, cancel: true, usage: "estimated", verified: [], unverified: [] };
	const usage = { provider: "test", model: null, source: "estimated" as const, startedAt: null, endedAt: null, wallSeconds: null };
	return {
		getCapabilities: async () => capabilities,
		validateEnvironment: async () => [],
		async start(input: StartInput) {
			const script = await readScript(world.scriptsDir, input.executionId);
			const store = world.open(input.executionId);
			await store.writeSpec({ executionId: input.executionId, command: process.execPath, args: [FAKE_AGENT, JSON.stringify(script.steps)], cwd: input.worktreePath, env: {}, envAllow: [], maxSeconds: input.maxSeconds });
			const launchId = await world.launcher.launch(input.executionId);
			await store.writeLaunchId(launchId);
			return { launchId, profileRights: [], droppedRights: [] };
		},
		async attach(executionId) {
			const state = await world.open(executionId).classify();
			if (state.state === "finished") return "collect";
			if (state.state === "running") return "attach";
			if (state.state === "died") return "died";
			if (state.state === "unclear") return "unclear";
			const probe = await world.launcher.probe(executionId);
			return probe !== null && probe.alive ? "attach" : "start";
		},
		async getStatus(executionId): Promise<RunStatus> {
			const store = world.open(executionId);
			const state = await store.classify();
			const mapped = state.state === "not-started" ? "starting" : state.state === "running" ? "running" : state.state === "finished" ? "exited" : "lost";
			return { state: mapped, outputBytes: await store.outputSize("stdout"), usage, lastOutputAt: null };
		},
		streamOutput: async (_id, fromOffset) => ({ chunks: [], nextOffset: fromOffset }),
		async cancel(executionId) {
			const store = world.open(executionId);
			await store.requestStop("cancel");
			for (let i = 0; i < 400; i++) {
				if ((await store.classify()).state === "finished") return { endConfirmed: true };
				await new Promise<void>((resolve) => setTimeout(resolve, 25));
			}
			return { endConfirmed: false };
		},
		async collectResult(executionId): Promise<CollectedRun> {
			const store = world.open(executionId);
			const state = await store.classify();
			if (state.state === "died") return { outcome: { status: "died", reason: "the runner is gone" }, usage };
			if (state.state !== "finished") throw new Error(`collect before the end: ${state.state}`);
			const parsed = AgentReport.safeParse((await readScript(world.scriptsDir, executionId)).report ?? null);
			return { outcome: parsed.success && state.exit.exitCode === 0 ? { status: "collected", report: parsed.data } : { status: "died", reason: `the agent ended with ${String(state.exit.exitCode)}` }, usage };
		},
		cleanup: async () => undefined,
	};
};
