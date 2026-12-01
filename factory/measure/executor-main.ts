// The executor of the measuring stack, as its own process: `node measure/executor-main.ts <config.json>`. It runs the REAL executor
// (worker/executor.ts runExecutor: registration, heartbeat, stop orders, the two queues, every machine activity of worker/activities),
// with real Git over a disposable repository, the real API client, the stand-in agent behind the real runner (fake-adapter.ts), and the
// recorders of measure/recorder.ts on its activities and heartbeats. It is a separate process so that the driver's own load never lands
// on the thing being timed, and so that a restart (restart-to-first-poll, R-Q) is a real process start.
// Config: { settings, factoryRoot, releaseDir, token, sampleFile, regimeFile, scriptsDir, version }. Ends 0 on `<root>/executor.stop`.
import { readFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { systemProcessTable } from "../runner/identity.ts";
import { runExecutor, type LogFields } from "../worker/executor.ts";
import { memoryCredentials, CREDENTIAL_API_TOKEN } from "../worker/credentials.ts";
import { temporalRuntime } from "../worker/machine.ts";
import { openExecutionStore } from "../worker/runner-wiring.ts";
import { layoutOf, parseWorkerSettings } from "../worker/settings.ts";
import { FakePullRequests } from "../tests/worker-helpers.ts";
import { createFakeAgentAdapter, detachedLauncher } from "./fake-adapter.ts";
import { activityRecorder, recordingRuntime, regimeFromFile } from "./recorder.ts";
import { createSampleSink } from "./samples.ts";

interface Config {
	readonly settings: unknown;
	readonly factoryRoot: string;
	readonly releaseDir: string;
	readonly token: string;
	readonly sampleFile: string;
	readonly regimeFile: string;
	readonly scriptsDir: string;
	readonly version: string;
}

const config = JSON.parse(await readFile(process.argv[2] as string, "utf8")) as Config;
const settings = parseWorkerSettings(config.settings);
const layout = layoutOf(config.factoryRoot);
const sink = createSampleSink(config.sampleFile);
const regime = regimeFromFile(config.regimeFile);
const launcher = detachedLauncher(layout.executions, process.env);
const open = (id: string) => openExecutionStore(layout.executions, id, systemProcessTable);
const log = (event: string, fields: LogFields = {}): void => {
	void appendFile(join(config.factoryRoot, "executor.log"), `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`).catch(() => undefined);
};

// The driver ends the executor with a message over the IPC channel (no stop file is left behind for the next start).
const abort = new AbortController();
process.on("message", (message) => { if (message === "stop") abort.abort(); });
try {
	await runExecutor(
		{ settings, factoryRoot: config.factoryRoot, releaseDir: config.releaseDir, version: config.version },
		{
			credentials: memoryCredentials({ [CREDENTIAL_API_TOKEN]: config.token }),
			launcher,
			adapters: { claude: createFakeAgentAdapter({ open, launcher, scriptsDir: config.scriptsDir }) },
			pullRequests: new FakePullRequests(),
			runtime: recordingRuntime(temporalRuntime, sink, regime),
			activityInterceptors: [activityRecorder(sink, regime)],
			log,
			abort: abort.signal,
		},
	);
	process.exit(0);
} catch (error) {
	log("failed", { error: error instanceof Error ? error.message : String(error) });
	process.stderr.write(`the measuring executor failed: ${error instanceof Error ? error.stack : String(error)}\n`);
	process.exit(1);
}
