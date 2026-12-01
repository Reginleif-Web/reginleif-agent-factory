// The REAL composition of the live driver: reads `<factory root>/worker.json`, builds the Claude adapter exactly the way the
// worker (worker/machine.ts) and the chief engineer (control/engineer-wiring.ts) do, over the real `raf exec` runner and the real
// `claude` program, and the real git workspace. Only main.ts imports this file; no test does, because building the adapter is
// harmless but USING it starts a paid provider program. Needs on the machine: worker.json with a `claude` block (claudePath, rigPath,
// allowedAccounts, allowedModels listing the haiku alias and the engineer model), rafHomes, worktreesRoot, one repository.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { AgentAdapter } from "../../adapters/api.ts";
import { createClaudeAdapter } from "../../adapters/claude/index.ts";
import { freeDiskBytes, nodeCommandRunner, systemClock } from "../../adapters/node-ports.ts";
import { systemProcessControl, systemProcessTable } from "../../runner/identity.ts";
import { claudeSettingsFor, launcherFor } from "../../worker/claude-wiring.ts";
import { createProcessKiller, openExecutionStore } from "../../worker/runner-wiring.ts";
import { layoutOf, parseWorkerSettings } from "../../worker/settings.ts";
import { notWiredYet } from "./engineer-port.ts";
import type { EngineerPort, StopInjector, WorkspacePort } from "./types.ts";
import { createGitWorkspace } from "./workspace.ts";

export interface ComposedLive {
	readonly adapter: AgentAdapter;
	readonly engineer: EngineerPort;
	readonly workspace: WorkspacePort;
	readonly stop: StopInjector;
	/** Removes the private repository folder; call it only after a clean run (a watchdog leaves a worktree for the lead to look at). */
	close(): Promise<void>;
}

export interface ComposeOptions {
	readonly factoryRoot: string;
	/** Models the runs will use; each must be in `claude.allowedModels` of worker.json. */
	readonly models: readonly string[];
}

/** The release folder: the repository root this file lives in (`<root>/factory/measure/live/compose.ts`); the runner and the hook are its files. */
const RELEASE_DIR = fileURLToPath(new URL("../../..", import.meta.url));

export function composeLive(options: ComposeOptions): ComposedLive {
	const layout = layoutOf(options.factoryRoot);
	const worker = parseWorkerSettings(JSON.parse(readFileSync(layout.settings, "utf8")));
	const claude = claudeSettingsFor(worker, layout, RELEASE_DIR);
	if (claude === null) throw new Error(`${layout.settings} has no claude block: the live runs need a machine that describes how Claude runs on it`);
	const missing = options.models.filter((model) => !claude.allowedModels.includes(model));
	if (missing.length > 0) throw new Error(`claude.allowedModels of ${layout.settings} does not list: ${missing.join(", ")}`);

	const table = systemProcessTable;
	const adapter = createClaudeAdapter({
		settings: claude,
		openFolder: (executionId) => openExecutionStore(layout.executions, executionId, table),
		launcher: launcherFor(worker, layout, RELEASE_DIR),
		killer: createProcessKiller(table, systemProcessControl),
		commands: nodeCommandRunner,
		clock: systemClock,
		serverTime: async () => new Date(),
		freeDiskBytes,
	});
	const workspace = createGitWorkspace();
	return {
		adapter,
		engineer: notWiredYet,
		workspace,
		// The stop order of the live stop test: the adapter's own cancel (stop by process identity), the call StopExecution makes on a machine.
		stop: { stop: async ({ executionId }) => ({ endConfirmed: (await adapter.cancel(executionId)).endConfirmed }) },
		close: () => workspace.close(),
	};
}
