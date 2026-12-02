// The REAL composition of the live driver: reads `<factory root>/worker.json`, builds the Claude adapter exactly the way the
// worker (worker/machine.ts) and the chief engineer (control/engineer-wiring.ts) do, over the real `raf exec` runner and the real
// `claude` program, and the real git workspace. Only main.ts imports this file; no test does, because building the adapter is
// harmless but USING it starts a paid provider program. Needs on the machine: worker.json with a `claude` block (claudePath, rigPath, the program
// `bun build --compile src/cli.ts` makes: it runs as it is, no forwarding launcher is needed; allowedAccounts, allowedModels listing the haiku alias and the engineer model), rafHomes, worktreesRoot, one repository. The engineer
// runs (C1 to C4) also need the database of a measurement stack (engineer-compose.ts).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { AgentAdapter } from "../../adapters/api.ts";
import { createClaudeAdapter } from "../../adapters/claude/index.ts";
import { freeDiskBytes, nodeCommandRunner, systemClock } from "../../adapters/node-ports.ts";
import { systemProcessControl, systemProcessTable } from "../../runner/identity.ts";
import { claudeSettingsFor, launcherFor } from "../../worker/claude-wiring.ts";
import { createProcessKiller, openExecutionStore } from "../../worker/runner-wiring.ts";
import { layoutOf, parseWorkerSettings } from "../../worker/settings.ts";
import { systemLiveClock } from "./clock.ts";
import { composeEngineer, type ComposedEngineer } from "./engineer-compose.ts";
import { notWiredYet } from "./engineer-port.ts";
import type { EngineerPort, StopInjector, WorkspacePort } from "./types.ts";
import { assertNotUnderSystemTemp } from "../../worker/git/system-temp.ts";
import { createGitWorkspace } from "./workspace.ts";

export interface ComposedLive {
	readonly adapter: AgentAdapter;
	readonly engineer: EngineerPort;
	readonly workspace: WorkspacePort;
	readonly stop: StopInjector;
	/** Removes the private repository folder and closes the database connections; call it only after a clean run (a watchdog leaves a worktree for the lead to look at). */
	close(): Promise<void>;
}

export interface ComposeOptions {
	readonly factoryRoot: string;
	/** Where the private repository and the agents' worktrees go (`liveWorkDirOf(--out)`); never under a system temp root. */
	readonly workDir: string;
	/** Models the runs will use; each must be in `claude.allowedModels` of worker.json. */
	readonly models: readonly string[];
	/** The engineer's model (`--engineer-model`); present when engineer runs are selected. */
	readonly engineerModel?: string;
	/** The process environment: where the engineer's database URLs are. */
	readonly env?: Readonly<Record<string, string | undefined>>;
}

/** The release folder: the repository root this file lives in (`<root>/factory/measure/live/compose.ts`); the runner and the hook are its files. */
const RELEASE_DIR = fileURLToPath(new URL("../../..", import.meta.url));

export async function composeLive(options: ComposeOptions): Promise<ComposedLive> {
	// Refused before anything is built or spent: an agent could write nothing in a worktree under a system temp root.
	assertNotUnderSystemTemp(options.workDir, "the live work folder (under --out)");
	const layout = layoutOf(options.factoryRoot);
	const worker = parseWorkerSettings(JSON.parse(readFileSync(layout.settings, "utf8")));
	const claude = claudeSettingsFor(worker, layout, RELEASE_DIR);
	if (claude === null) throw new Error(`${layout.settings} has no claude block: the live runs need a machine that describes how Claude runs on it`);
	const missing = options.models.filter((model) => !claude.allowedModels.includes(model));
	if (missing.length > 0) throw new Error(`claude.allowedModels of ${layout.settings} does not list: ${missing.join(", ")}`);

	// The engineer is composed first: a missing or wrong database ends the composition before anything else is built.
	const engineer: ComposedEngineer | null = options.engineerModel === undefined
		? null
		: await composeEngineer({ env: options.env ?? {}, factoryRoot: options.factoryRoot, releaseDir: RELEASE_DIR, model: options.engineerModel, clock: systemLiveClock });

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
	const workspace = createGitWorkspace({ baseDir: options.workDir });
	return {
		adapter,
		engineer: engineer?.port ?? notWiredYet,
		workspace,
		// The stop order of the live stop test: the adapter's own cancel (stop by process identity), the call StopExecution makes on a machine.
		stop: { stop: async ({ executionId }) => ({ endConfirmed: (await adapter.cancel(executionId)).endConfirmed }) },
		close: async () => {
			await workspace.close();
			await engineer?.close();
		},
	};
}
