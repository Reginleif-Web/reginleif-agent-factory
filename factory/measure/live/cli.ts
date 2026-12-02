// The command line of the live driver, as a function of its ports: arguments, environment, output lines and a `compose` function that
// builds the real adapter. main.ts passes the real ones; a test passes fakes, so nothing here starts a process by itself.
// Exit codes: 0 every selected run is saved as finished, 1 a run failed, 2 refused to start (nothing was spent for the refusal),
// 3 watchdog, 4 budget exhausted.
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

import type { AgentAdapter } from "../../adapters/api.ts";
import type { LiveClock } from "./clock.ts";
import { BUDGET_LIMIT, openBudget } from "./budget.ts";
import { budgetPathOf, interruptedRuns, LiveRefused, resultPathOf, runLive, type LiveSummary } from "./driver.ts";
import { DEFAULT_HAIKU_MODEL, selectRuns } from "./runs.ts";
import { liveWorkDirOf } from "./workspace.ts";
import type { EngineerPort, RunSpec, StopInjector, WorkspacePort } from "./types.ts";

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_REFUSED = 2;
export const EXIT_WATCHDOG = 3;
export const EXIT_BUDGET = 4;

export const USAGE = "node measure/live/main.ts --out <dir> --factory-root <dir> --engineer-model <id> [--haiku-model <id>] [--retry-interrupted] [--only <id,id,...>] [--without-engineer] [--budget-file <path>]";

export interface ComposedPorts {
	readonly adapter: AgentAdapter;
	readonly engineer: EngineerPort;
	readonly workspace: WorkspacePort;
	readonly stop: StopInjector;
	close(): Promise<void>;
}

export interface CliPorts {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly clock: LiveClock;
	readonly print: (line: string) => void;
	/** Builds the ports; async because the engineer's needs a database connection. */
	readonly compose: (options: { readonly factoryRoot: string; readonly workDir: string; readonly models: readonly string[]; readonly engineerModel?: string }) => ComposedPorts | Promise<ComposedPorts>;
}

export function exitCodeOf(summary: LiveSummary): number {
	const statuses = Object.values(summary.final);
	if (statuses.includes("watchdog")) return EXIT_WATCHDOG;
	if (summary.stoppedBy === "budget") return EXIT_BUDGET;
	if (statuses.includes("failed")) return EXIT_FAILED;
	return statuses.includes("missing") ? EXIT_FAILED : EXIT_OK;
}

/** The statement of what the runs cost, printed before anything starts. Estimated, not measured (measurement plan section 4, cost class). */
export function costStatement(runs: readonly RunSpec[], budgetLeft: number, budgetLimit: number = BUDGET_LIMIT): string[] {
	return [
		`Cost: ${runs.length} short live runs on the cheapest model (haiku for the agent roles), about a few hundred thousand tokens in total (estimated, not measured).`,
		"They run on the owner's subscription, no API key is spent; the chief engineer runs cost more only if a larger model is named.",
		`Budget: ${budgetLeft} of ${budgetLimit} starts left in this package.`,
	];
}

export async function runCli(argv: readonly string[], ports: CliPorts): Promise<number> {
	let values: ReturnType<typeof parseArgs>["values"];
	try {
		values = parseArgs({
			args: [...argv],
			options: {
				out: { type: "string" },
				"factory-root": { type: "string" },
				"engineer-model": { type: "string" },
				"haiku-model": { type: "string" },
				"retry-interrupted": { type: "boolean" },
				only: { type: "string" },
				"without-engineer": { type: "boolean" },
				"budget-file": { type: "string" },
			},
			strict: true,
		}).values;
	} catch (error) {
		ports.print(`refused: ${error instanceof Error ? error.message : String(error)}\nusage: ${USAGE}`);
		return EXIT_REFUSED;
	}
	if (ports.env.FACTORY_LIVE !== "1") {
		ports.print("refused: FACTORY_LIVE=1 is not set; the live driver starts real, paid runs and refuses without it");
		return EXIT_REFUSED;
	}
	const out = values.out as string | undefined;
	const factoryRoot = values["factory-root"] as string | undefined;
	if (out === undefined || factoryRoot === undefined) {
		ports.print(`refused: --out and --factory-root are required\nusage: ${USAGE}`);
		return EXIT_REFUSED;
	}
	const engineerModel = values["engineer-model"] as string | undefined;
	const haikuModel = (values["haiku-model"] as string | undefined) ?? DEFAULT_HAIKU_MODEL;
	const withoutEngineer = values["without-engineer"] === true;
	let runs: RunSpec[];
	try {
		runs = selectRuns(values.only === undefined ? null : (values.only as string).split(",").map((id) => id.trim()).filter((id) => id !== ""), withoutEngineer);
	} catch (error) {
		ports.print(`refused: ${error instanceof Error ? error.message : String(error)}`);
		return EXIT_REFUSED;
	}
	if (runs.some((run) => run.role === "chief_engineer") && (engineerModel === undefined || engineerModel.trim() === "")) {
		ports.print("refused: --engineer-model is required for the chief engineer runs (no default); or leave them out with --without-engineer");
		return EXIT_REFUSED;
	}

	const budgetFile = (values["budget-file"] as string | undefined) ?? budgetPathOf(out);
	try {
		const budget = openBudget(budgetFile);
		const todo = runs.filter((run) => !existsSync(resultPathOf(out, run.id)));
		for (const line of costStatement(todo, budget.left(), budget.limit())) ports.print(line);
		const interrupted = interruptedRuns(out, budget, runs);
		if (interrupted.length > 0) ports.print(`interrupted runs (spent, no saved result): ${interrupted.join(", ")}`);
	} catch (error) {
		ports.print(`refused: ${error instanceof Error ? error.message : String(error)}`);
		return EXIT_REFUSED;
	}

	let composed: ComposedPorts;
	try {
		composed = await ports.compose({ factoryRoot, workDir: liveWorkDirOf(out), models: [...(runs.some((run) => run.modelFrom === "haiku") ? [haikuModel] : []), ...(runs.some((run) => run.modelFrom === "engineer") && engineerModel !== undefined ? [engineerModel] : [])], ...(runs.some((run) => run.role === "chief_engineer") && engineerModel !== undefined ? { engineerModel } : {}) });
	} catch (error) {
		ports.print(`refused: the real adapter cannot be built: ${error instanceof Error ? error.message : String(error)}`);
		return EXIT_REFUSED;
	}
	try {
		const summary = await runLive({
			adapter: composed.adapter,
			engineer: composed.engineer,
			workspace: composed.workspace,
			stop: composed.stop,
			clock: ports.clock,
			env: ports.env,
			outDir: out,
			budgetFile,
			models: { haiku: haikuModel, engineer: engineerModel },
			runs,
			retryInterrupted: values["retry-interrupted"] === true,
		});
		const code = exitCodeOf(summary);
		ports.print(`ran ${summary.results.length}, skipped ${summary.skipped.length}, stopped by ${summary.stoppedBy ?? "nothing"}, budget spent ${summary.budgetSpent} of ${openBudget(budgetFile).limit()}; exit ${code}`);
		// A clean finish removes the private repository; after a watchdog or a failure it stays for the lead to look at.
		if (code === EXIT_OK) await composed.close();
		return code;
	} catch (error) {
		if (error instanceof LiveRefused) {
			ports.print(`refused: ${error.message}`);
			return EXIT_REFUSED;
		}
		throw error;
	}
}
