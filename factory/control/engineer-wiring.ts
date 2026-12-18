import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ZodError } from "zod";

import { AdapterError, type AgentAdapter, type Clock, type CommandRunner } from "../adapters/api.ts";
import { createCodexDecisionAdapter } from "../adapters/codex/decision-adapter.ts";
import { readEngineerSelection, routeEngineerAdapter, type EngineerProvider } from "./engineer-selection.ts";
import { createClaudeAdapter } from "../adapters/claude/index.ts";
import { freeDiskBytes, nodeCommandRunner, systemClock } from "../adapters/node-ports.ts";
import type { ProcessKiller, RunnerLauncher } from "../adapters/runner-boundary.ts";
import type { SettingsReader } from "../db/repo/settings.ts";
import { systemProcessControl, systemProcessTable, type ProcessControl, type ProcessTable } from "../runner/identity.ts";
import { claudeSettingsFor, launcherFor } from "../worker/claude-wiring.ts";
import { createProcessKiller, createRafLauncher, nodeRafCli, openExecutionStore } from "../worker/runner-wiring.ts";
import { layoutOf, parseWorkerSettings, type WorkerSettings } from "../worker/settings.ts";
import type { AskChiefEngineerWiring } from "./activities/engineer-run.ts";
import { ControlSettingsError } from "./worker.ts";

/** The model of the engineer's run, as the adapter names models (`claude.allowedModels` of worker.json must list it). */
export const ENGINEER_MODEL_KEY = "chiefEngineer.model";
/** The time limit of one engineer run in seconds: the runner stops the run when it passes. */
export const ENGINEER_MAX_SECONDS_KEY = "chiefEngineer.maxSeconds";
export const ENGINEER_SETTING_KEYS: readonly string[] = [ENGINEER_MODEL_KEY, ENGINEER_MAX_SECONDS_KEY];

/** The engineer keys that are unset or invalid (all of them, not the first), as one problem line, or none. */
export const engineerSettingsProblems = (snapshot: Readonly<Record<string, unknown>>, provider: EngineerProvider = "claude"): string[] => {
	const model = snapshot[ENGINEER_MODEL_KEY];
	const seconds = snapshot[ENGINEER_MAX_SECONDS_KEY];
	const invalid = [
		...(provider === "codex" || (typeof model === "string" && model.trim() !== "") ? [] : [ENGINEER_MODEL_KEY]),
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
	/** Test boundary; production always builds the real restricted provider adapter. */
	readonly adapterFor?: (provider: EngineerProvider) => AgentAdapter;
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

/** Owner-selected wiring. Claude retains its database model; native Codex has a separate explicit machine model and allowlist.
 * Startup validates the selected configuration; each execution then binds its provider/model before its launch intent is written.
 */
export const loadEngineerWiring = async (options: EngineerWiringOptions): Promise<AskChiefEngineerWiring> => {
	const ports = options.ports ?? {};
	const readText = ports.readText ?? ((path: string) => readFile(path, "utf8"));
	let provider: EngineerProvider;
	try { provider = await readEngineerSelection(options.factoryRoot, readText); }
	catch (error) { throw new ControlSettingsError(`Chief engineer does not start: ${error instanceof Error ? error.message : String(error)}`); }
	const snapshot = await options.settings.snapshot(ENGINEER_SETTING_KEYS);
	const problems = engineerSettingsProblems(snapshot, provider);
	const machine = await readMachine(options.factoryRoot, readText);
	if ("problem" in machine) problems.push(machine.problem);
	const worker = "settings" in machine ? machine.settings : null;
	const layout = layoutOf(options.factoryRoot);
	const table = ports.table ?? systemProcessTable;
	const control = ports.control ?? systemProcessControl;
	const modelFor = async (choice: EngineerProvider): Promise<string> => {
		const current = await options.settings.snapshot(ENGINEER_SETTING_KEYS);
		if (choice === "codex") {
			const block = worker?.chiefEngineerCodex;
			if (!block) throw new Error("worker.json has no chiefEngineerCodex block");
			if (!block.allowedModels.includes(block.model)) throw new Error(`chiefEngineerCodex.model ${block.model} is not in chiefEngineerCodex.allowedModels of worker.json`);
			return block.model;
		}
		const settings = worker ? claudeSettingsFor(worker, layout, options.releaseDir) : null;
		if (!settings) throw new Error("worker.json has no claude block");
		const model = current[ENGINEER_MODEL_KEY];
		if (typeof model !== "string" || !model.trim()) throw new Error(`unset or invalid settings: ${ENGINEER_MODEL_KEY}`);
		if (!settings.allowedModels.includes(model)) throw new Error(`${ENGINEER_MODEL_KEY} ${model} is not in claude.allowedModels of worker.json`);
		return model;
	};
	let model = "";
	try { model = await modelFor(provider); }
	catch (error) { problems.push(error instanceof ZodError ? `worker.json claude block is invalid: ${zodText(error)}` : error instanceof Error ? error.message : String(error)); }
	if (problems.length || !worker) throw new ControlSettingsError(`Chief engineer does not start: ${problems.join("; ")}`);
	const adapters = new Map<EngineerProvider, AgentAdapter>();
	const adapterFor = async (choice: EngineerProvider): Promise<AgentAdapter> => {
		const cached = adapters.get(choice);
		if (cached) return cached;
		let adapter = ports.adapterFor?.(choice);
		if (!adapter) {
			const common = {
				openFolder: (id: string) => openExecutionStore(layout.executions, id, table),
				launcher: ports.launcher ?? (choice === "codex" && worker.chiefEngineerCodex ? createRafLauncher({
					raf: nodeRafCli(worker.chiefEngineerCodex.rigPath), nodePath: worker.nodePath,
					runnerMain: join(options.releaseDir, "factory", "runner", "main.ts"), executionsRoot: layout.executions,
					cwd: layout.root, execDirs: worker.rafHomes.map((home) => join(home, "exec")),
				}) : launcherFor(worker, layout, options.releaseDir)),
				killer: ports.killer ?? createProcessKiller(table, control),
				commands: ports.commands ?? nodeCommandRunner,
			};
			if (choice === "codex") {
				if (!worker.chiefEngineerCodex) throw new AdapterError("EnvironmentFailed", "worker.json has no chiefEngineerCodex block");
				adapter = createCodexDecisionAdapter({ ...common, settings: worker.chiefEngineerCodex, nodePath: worker.nodePath, releaseDir: options.releaseDir });
			} else {
				const settings = claudeSettingsFor(worker, layout, options.releaseDir);
				if (!settings) throw new AdapterError("EnvironmentFailed", "worker.json has no claude block");
				adapter = createClaudeAdapter({ ...common, settings, clock: ports.clock ?? systemClock, serverTime: async () => new Date(), freeDiskBytes: ports.freeDiskBytes ?? freeDiskBytes });
			}
		}
		adapters.set(choice, adapter);
		return adapter;
	};
	// Validate startup configuration eagerly; subsequent starts re-read the owner's selection and pin it before launch.
	await adapterFor(provider);
	const adapter = routeEngineerAdapter({ factoryRoot: options.factoryRoot, executionsRoot: layout.executions, readText, modelFor: async (choice) => {
		try { return await modelFor(choice); } catch (error) { throw new AdapterError("EnvironmentFailed", error instanceof Error ? error.message : String(error)); }
	}, adapterFor });
	const makeFolder = ports.makeFolder ?? ((path: string) => { mkdirSync(path, { recursive: true }); });
	return {
		adapter,
		providerForExecution: adapter.providerForExecution,
		pinProviderForExecution: adapter.pinProviderForExecution,
		model,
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
