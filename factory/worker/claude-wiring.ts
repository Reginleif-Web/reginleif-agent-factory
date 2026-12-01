// How the machine settings (`<factory root>/worker.json`) become the Claude adapter's own settings and the runner launcher. The worker's
// machine (machine.ts) and the Control Worker's chief engineer (control/engineer-wiring.ts) both read the same `claude` block of the same
// file through these two functions, so a machine has one description of how Claude runs on it.
import { join } from "node:path";

import type { RunnerLauncher } from "../adapters/runner-boundary.ts";
import { parseClaudeSettings, type ClaudeSettings } from "../adapters/claude/index.ts";
import { createRafLauncher, nodeRafCli } from "./runner-wiring.ts";
import type { FactoryLayout, WorkerSettings } from "./settings.ts";

const unavailable = async (): Promise<never> => {
	throw new Error("no raf program is set up (claude.rigPath), so no runner can be launched on this machine");
};

/** The launcher over `raf exec` of this machine; one whose every call fails with a reason when the settings have no `claude` block. */
export const launcherFor = (settings: WorkerSettings, layout: FactoryLayout, releaseDir: string): RunnerLauncher => {
	if (settings.claude === null) return { launch: unavailable, probe: unavailable, stop: unavailable };
	const rigPath = (settings.claude as { rigPath?: unknown }).rigPath;
	if (typeof rigPath !== "string") throw new Error("the settings name no raf program (claude.rigPath), so runs cannot be launched");
	return createRafLauncher({
		raf: nodeRafCli(rigPath),
		nodePath: settings.nodePath,
		runnerMain: join(releaseDir, "factory", "runner", "main.ts"),
		executionsRoot: layout.executions,
		cwd: layout.root,
		execDirs: settings.rafHomes.map((home) => join(home, "exec")),
	});
};

/** The Claude adapter's settings of this machine, or null when the machine has none. Throws (zod) when the block is invalid. */
export const claudeSettingsFor = (settings: WorkerSettings, layout: FactoryLayout, releaseDir: string): ClaudeSettings | null => {
	if (settings.claude === null) return null;
	return parseClaudeSettings({
		hookScriptPath: join(releaseDir, "factory", "adapters", "claude", "permission-hook.ts"),
		nodePath: settings.nodePath,
		...settings.claude,
		executionsRoot: layout.executions,
	});
};
