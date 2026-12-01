import type { RuntimePorts } from "../ports.js";
import type { ApiResult, JsonValue, ProgressEvent } from "../output.js";

import { applyAutostart } from "../factory-autostart.js";
import { diagnoseFactory, executorStatus, stopExecutor } from "../factory-executor.js";
import { installRelease, layoutOf, rollbackRelease } from "../factory-release.js";
import { commitServerMark, planServerMark, readServerRequest } from "../factory-server-mark.js";
import { startFactory } from "../factory-supervisor.js";
import { messagesFor } from "../messages.js";
import { apiFail, apiOk, ERROR_CODE_USAGE } from "../output.js";

// `supervise` is the supervisor's own entry (`raf factory start` spawns it, src/factory-supervisor.ts); it is not in the usage text.
export type FactoryAction = "install" | "start" | "stop" | "status" | "diagnose" | "supervise";

// The commands of the usage text; `supervise` is accepted by the parser but is not one of them.
export const FACTORY_ACTIONS: readonly FactoryAction[] = ["install", "start", "stop", "status", "diagnose"];

// The flags each action accepts; the parser rejects anything else, so the handlers can trust `args`. `FACTORY_VALUE_FLAGS` are the
// flags of an action that take the next argument as their value (`--env` may repeat; the others at most once).
export const FACTORY_FLAGS: Record<FactoryAction, readonly string[]> = {
	install: ["--rollback", "--no-autostart", "--server", "--no-server"],
	start: [],
	stop: ["--kill-agents"],
	status: [],
	diagnose: [],
	supervise: [],
};
export const FACTORY_VALUE_FLAGS: Record<FactoryAction, readonly string[]> = {
	install: ["--secrets-dir", "--env"],
	start: [],
	stop: [],
	status: [],
	diagnose: [],
	supervise: [],
};
const REPEATABLE_FLAGS: ReadonlySet<string> = new Set(["--env"]);

export const isFactoryAction = (value: string | undefined): value is FactoryAction => value === "supervise" || FACTORY_ACTIONS.some((action) => action === value);

// Whether the arguments after the action are well formed: only the action's flags, a flag at most once (`--env` any number of times), a
// value flag followed by a value, and for install the combinations the server mark allows (readServerRequest).
export const factoryArgumentsValid = (action: FactoryAction, args: string[]): boolean => {
	const seen = new Set<string>();
	for (let index = 0; index < args.length; index += 1) {
		const argument = args[index]!;
		if (FACTORY_FLAGS[action].includes(argument)) {
			if (seen.has(argument)) return false;
			seen.add(argument);
		} else if (FACTORY_VALUE_FLAGS[action].includes(argument)) {
			const value = args[index + 1];
			if (value === undefined || value === "" || value.startsWith("--")) return false;
			if (seen.has(argument) && !REPEATABLE_FLAGS.has(argument)) return false;
			seen.add(argument);
			index += 1;
		} else return false;
	}
	return action !== "install" || readServerRequest(args) !== null;
};

// Install: the release first, then the server mark (when `--server` or `--no-server` is given), then the autostart (on unless
// `--no-autostart`). A rollback switches back to the previous release and changes nothing else.
const runInstall = async (runtime: RuntimePorts, args: string[]): Promise<ApiResult<JsonValue>> => {
	if (args.includes("--rollback")) {
		const rolledBack = await rollbackRelease(runtime);
		return rolledBack.ok ? apiOk({ ...rolledBack.value, rolledBack: true }) : rolledBack;
	}
	const request = readServerRequest(args);
	if (request === null) return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).factory.usage());
	// The mark is checked before anything is installed: a refused mark leaves the machine as it was.
	const plan = await planServerMark(runtime, layoutOf(runtime), request);
	if (!plan.ok) return plan;
	const installed = await installRelease(runtime);
	if (!installed.ok) return installed;
	const marked = await commitServerMark(runtime, layoutOf(runtime), plan.value);
	if (!marked.ok) return marked;
	const autostart = await applyAutostart(runtime, !args.includes("--no-autostart"));
	if (!autostart.ok) return autostart;
	return apiOk({ ...installed.value, rolledBack: false, autostart: autostart.value, ...marked.value });
};

export const runFactoryCommand = async (
	runtime: RuntimePorts,
	{ action, args }: { action: FactoryAction; args: string[] },
	writeProgress: (event: ProgressEvent) => void,
): Promise<ApiResult<JsonValue>> => {
	switch (action) {
		case "install": return await runInstall(runtime, args);
		case "start": return await startFactory(runtime);
		case "stop": return await stopExecutor(runtime, args.includes("--kill-agents"), writeProgress);
		case "status": return await executorStatus(runtime);
		case "diagnose": return await diagnoseFactory(runtime);
		default: return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).factory.usage());
	}
};
