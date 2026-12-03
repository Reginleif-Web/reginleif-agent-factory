// The chief engineer's adapter on the server machine (governance.md G14: the engineer is always Claude until the owner orders otherwise;
// the owner decided Codex is used rarely). The Control Worker runs the engineer's runs itself, through the same Claude adapter and the
// same `raf exec` runner as the worker on this machine, so how Claude runs here is read from the `claude` block of the one machine file,
// `<factory root>/worker.json` (worker/claude-wiring.ts). Two things belong to the engineer alone and are settings of the database,
// with no default (the numbers are the owner's, like the `act.*` timeouts): the model and the time limit of one run.
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ZodError } from "zod";

import type { Clock, CommandRunner } from "../adapters/api.ts";
import { createClaudeAdapter } from "../adapters/claude/index.ts";
import { freeDiskBytes, nodeCommandRunner, systemClock } from "../adapters/node-ports.ts";
import type { ProcessKiller, RunnerLauncher } from "../adapters/runner-boundary.ts";
import type { SettingsReader } from "../db/repo/settings.ts";
import { systemProcessControl, systemProcessTable, type ProcessControl, type ProcessTable } from "../runner/identity.ts";
import { claudeSettingsFor, launcherFor } from "../worker/claude-wiring.ts";
import { createProcessKiller, openExecutionStore } from "../worker/runner-wiring.ts";
import { layoutOf, parseWorkerSettings, type WorkerSettings } from "../worker/settings.ts";
import type { AskChiefEngineerWiring } from "./activities/engineer-run.ts";
import { ControlSettingsError } from "./worker.ts";

/** The model of the engineer's run, as the adapter names models (`claude.allowedModels` of worker.json must list it). */
export const ENGINEER_MODEL_KEY = "chiefEngineer.model";
/** The time limit of one engineer run in seconds: the runner stops the run when it passes. */
export const ENGINEER_MAX_SECONDS_KEY = "chiefEngineer.maxSeconds";
export const ENGINEER_SETTING_KEYS: readonly string[] = [ENGINEER_MODEL_KEY, ENGINEER_MAX_SECONDS_KEY];

/** The engineer keys that are unset or invalid (all of them, not the first), as one problem line, or none. */
export const engineerSettingsProblems = (snapshot: Readonly<Record<string, unknown>>): string[] => {
	const model = snapshot[ENGINEER_MODEL_KEY];
	const seconds = snapshot[ENGINEER_MAX_SECONDS_KEY];
	const invalid = [
		...(typeof model === "string" && model.trim() !== "" ? [] : [ENGINEER_MODEL_KEY]),
		...(typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? [] : [ENGINEER_MAX_SECONDS_KEY]),
	];
	return invalid.length > 0 ? [`unset or invalid settings: ${invalid.join(", ")}`] : [];
};

/** What a test replaces; every field has a production default. */
export interface EngineerWiringPorts {
	readonly readText?: (path: string) => Promise<string>;
	readonly commands?: CommandRunner;
	readonly clock?: Clock;
	readonly launcher?: RunnerLauncher;
	readonly killer?: ProcessKiller;
	readonly table?: ProcessTable;
	readonly control?: ProcessControl;
	readonly freeDiskBytes?: (path: string) => Promise<number>;
	/** Makes the empty working folder of one run; the default creates it on disk. */
	readonly makeFolder?: (path: string) => void;
}

export interface EngineerWiringOptions {
	readonly settings: SettingsReader;
	/** The factory root of this machine: where `worker.json` is. The same root the worker is started with. */
	readonly factoryRoot: string;
	/** The release folder this process runs from: the runner and the permission hook are its files. */
	readonly releaseDir: string;
	readonly ports?: EngineerWiringPorts;
}

const zodText =(error: ZodError): string => error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "(file)"}: ${issue.message}`).join(", ");

const readMachine = async (root: string, readText: (path: string) => Promise<string>): Promise<{ settings: WorkerSettings } | { problem: string }> => {
	const file = layoutOf(root).settings;
	let text: string;
	try { text = await readText(file); }
	catch (error) { return { problem: `${file} cannot be read: ${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error))}` }; }
	try { return { settings: parseWorkerSettings(JSON.parse(text)) }; }
	catch (error) { return { problem: `${file} is invalid: ${error instanceof ZodError ? zodText(error) : error instanceof Error ? error.message : String(error)}` }; }
};

/**
 * The `machineId` of this machine's worker.json: who the Control Worker is, for the actions that are only safe on its own machine (the
 * stop bypass, stop-run-effect.ts). Undefined when the file cannot be read: nothing then counts as "this machine". The start check
 * (`loadEngineerWiring`) has already refused a file that is missing or invalid.
 */
export const readOwnMachineId = async (factoryRoot: string, readText: (path: string) => Promise<string> = (path) => readFile(path, "utf8")): Promise<string | undefined> => {
	const machine = await readMachine(factoryRoot, readText);
	return "settings" in machine ? machine.settings.machineId : undefined;
};

/**
 * The engineer's wiring: the Claude adapter built from this machine's settings, the model and the time limit from the database.
 * Throws ControlSettingsError naming every problem at once (a key unset, no worker.json, no `claude` block, a model the machine does not
 * allow); the Control Worker then does not start, so an engineer that could never run is never discovered one blocked task later.
 */
export const loadEngineerWiring = async (options: EngineerWiringOptions): Promise<AskChiefEngineerWiring> => {
	const ports = options.ports ?? {};
	const snapshot = await options.settings.snapshot(ENGINEER_SETTING_KEYS);
	const problems = engineerSettingsProblems(snapshot);
	const machine = await readMachine(options.factoryRoot, ports.readText ?? ((path) => readFile(path, "utf8")));
	let adapterSettings: ReturnType<typeof claudeSettingsFor> = null;
	let worker: WorkerSettings | null = null;
	if ("problem" in machine) problems.push(machine.problem);
	else {
		worker = machine.settings;
		try {
			adapterSettings = claudeSettingsFor(worker, layoutOf(options.factoryRoot), options.releaseDir);
			if (adapterSettings === null) problems.push(`worker.json has no claude block: the chief engineer is Claude (G14), so this machine must describe how Claude runs on it`);
		} catch (error) {
			problems.push(`worker.json claude block is invalid: ${error instanceof ZodError ? zodText(error) : error instanceof Error ? error.message : String(error)}`);
		}
	}
	const model = snapshot[ENGINEER_MODEL_KEY];
	if (adapterSettings !== null && typeof model === "string" && model.trim() !== "" && !adapterSettings.allowedModels.includes(model)) {
		problems.push(`${ENGINEER_MODEL_KEY} ${model} is not in claude.allowedModels of worker.json`);
	}
	if (problems.length > 0 || adapterSettings === null || worker === null) throw new ControlSettingsError(`Chief engineer does not start: ${problems.join("; ")}`);

	const layout = layoutOf(options.factoryRoot);
	const table = ports.table ?? systemProcessTable;
	const control = ports.control ?? systemProcessControl;
	const adapter = createClaudeAdapter({
		settings: adapterSettings,
		openFolder: (executionId) => openExecutionStore(layout.executions, executionId, table),
		launcher: ports.launcher ?? launcherFor(worker, layout, options.releaseDir),
		killer: ports.killer ?? createProcessKiller(table, control),
		commands: ports.commands ?? nodeCommandRunner,
		clock: ports.clock ?? systemClock,
		// The Control Worker runs on the machine of the server and reads the same clock the server answers with.
		serverTime: async () => new Date(),
		freeDiskBytes: ports.freeDiskBytes ?? freeDiskBytes,
	});
	const makeFolder = ports.makeFolder ?? ((path: string) => { mkdirSync(path, { recursive: true }); });
	return {
		adapter,
		model: model as string,
		maxSeconds: snapshot[ENGINEER_MAX_SECONDS_KEY] as number,
		// The engineer has no tools and no worktree, but the run needs a folder to stand in: one empty folder per run under the machine's
		// worktrees root, which the adapter's protected folders (executions, raf home) never contain.
		scratchDir: (executionId) => {
			const folder = join(worker.worktreesRoot, "chief-engineer", executionId);
			makeFolder(folder);
			return folder;
		},
	};
};
