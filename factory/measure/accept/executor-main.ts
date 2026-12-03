// The executor of the phase 4 acceptance run, as its own process: `node measure/accept/executor-main.ts <config.json>`. It is worker/main.ts
// without the release-manifest check (the release folder is this checkout, not an installed release): the same credential store (the Windows
// one, under a disposable prefix), the REAL Claude adapter over the REAL `raf exec` of a compiled raf, the REAL Git and GitHub command line, the
// real API client and every real machine activity (worker/executor.ts runExecutor). The one stand-in is the second provider (standin-adapter.ts).
// Ends 0 on the IPC message "stop"; the acceptance driver kills it with a hard kill to model a crash.
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createClaudeAdapter } from "../../adapters/claude/index.ts";
import { freeDiskBytes, nodeCommandRunner, systemClock } from "../../adapters/node-ports.ts";
import { systemProcessControl, systemProcessTable } from "../../runner/identity.ts";
import { claudeSettingsFor, launcherFor } from "../../worker/claude-wiring.ts";
import { powershellRunner, windowsCredentials } from "../../worker/credentials.ts";
import { runExecutor, type LogFields } from "../../worker/executor.ts";
import { createProcessKiller, openExecutionStore } from "../../worker/runner-wiring.ts";
import { layoutOf, parseWorkerSettings } from "../../worker/settings.ts";
import { detachedLauncher } from "../fake-adapter.ts";
import { createStandinAdapter } from "./standin-adapter.ts";

interface Config {
	readonly settings: unknown;
	readonly factoryRoot: string;
	readonly releaseDir: string;
	readonly scriptsDir: string;
	readonly version: string;
}

const config = JSON.parse(await readFile(process.argv[2] as string, "utf8")) as Config;
const settings = parseWorkerSettings(config.settings);
const layout = layoutOf(config.factoryRoot);
const open = (id: string) => openExecutionStore(layout.executions, id, systemProcessTable);
const log = (event: string, fields: LogFields = {}): void => {
	void appendFile(join(config.factoryRoot, "executor.log"), `${JSON.stringify({ at: new Date().toISOString(), event, pid: process.pid, ...fields })}\n`).catch(() => undefined);
};

const credentials = windowsCredentials({ prefix: settings.credentials.prefix, run: powershellRunner(settings.credentials.scriptPath ?? join(config.releaseDir, "factory", "worker", "credential-store.ps1")) });
const claudeSettings = claudeSettingsFor(settings, layout, config.releaseDir);
if (claudeSettings === null) throw new Error("worker.json has no claude block");
const launcher = launcherFor(settings, layout, config.releaseDir);
const claude = createClaudeAdapter({
	settings: claudeSettings,
	openFolder: open,
	launcher,
	killer: createProcessKiller(systemProcessTable, systemProcessControl),
	commands: nodeCommandRunner,
	clock: systemClock,
	serverTime: async () => new Date(),
	freeDiskBytes,
});
const codex = createStandinAdapter({ open, launcher: detachedLauncher(layout.executions, process.env), scriptsDir: config.scriptsDir });

const abort = new AbortController();
process.on("message", (message) => { if (message === "stop") abort.abort(); });
try {
	await runExecutor({ settings, factoryRoot: config.factoryRoot, releaseDir: config.releaseDir, version: config.version }, { credentials, launcher, adapters: { claude, codex }, log, abort: abort.signal });
	process.exit(0);
} catch (error) {
	log("failed", { error: error instanceof Error ? error.message : String(error) });
	process.stderr.write(`the acceptance executor failed: ${error instanceof Error ? error.stack : String(error)}\n`);
	process.exit(1);
}
