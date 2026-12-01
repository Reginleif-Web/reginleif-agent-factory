import type { RuntimePorts } from "../ports.js";
import type { ApiResult, JsonValue, ProgressEvent } from "../output.js";

import { applyAutostart } from "../factory-autostart.js";
import { diagnoseFactory, executorStatus, stopExecutor } from "../factory-executor.js";
import { installRelease, layoutOf, rollbackRelease } from "../factory-release.js";
import { addMachine, joinCodeFrom, joinServer, provisionServer, readProvisionRequest, reissueOwnerToken } from "../factory-provision.js";
import { commitServerMark, planServerMark, readServerRequest } from "../factory-server-mark.js";
import { startFactory } from "../factory-supervisor.js";
import { messagesFor } from "../messages.js";
import { apiFail, apiOk, ERROR_CODE_USAGE } from "../output.js";

// `supervise` is the supervisor's own entry (`raf factory start` spawns it, src/factory-supervisor.ts); it is not in the usage text.
export type FactoryAction = "install" | "machine" | "owner" | "start" | "stop" | "status" | "diagnose" | "supervise";

// The commands of the usage text; `supervise` is accepted by the parser but is not one of them.
export const FACTORY_ACTIONS: readonly FactoryAction[] = ["install", "machine", "owner", "start", "stop", "status", "diagnose"];

// The flags each action accepts; the parser rejects anything else, so the handlers can trust `args`. `FACTORY_VALUE_FLAGS` are the
// flags of an action that take the next argument as their value (`--env` may repeat; the others at most once).
export const FACTORY_FLAGS: Record<FactoryAction, readonly string[]> = {
	install: ["--rollback", "--no-autostart", "--server", "--no-server"],
	machine: [],
	owner: [],
	start: [],
	stop: ["--kill-agents"],
	status: [],
	diagnose: [],
	supervise: [],
};
export const FACTORY_VALUE_FLAGS: Record<FactoryAction, readonly string[]> = {
	install: ["--secrets-dir", "--env", "--owner-name", "--telegram-user-id"],
	machine: [],
	owner: [],
	start: [],
	stop: [],
	status: [],
	diagnose: [],
	supervise: [],
};
// The flags of an action whose value is a secret. A secret must not appear in process arguments or shell history, so the value is optional
// here: without it the secret is asked (hidden on a terminal) or read from standard input; with it the command still works and warns
// (joinCodeFrom). Every flag of a raf command that is named like a secret must be listed here (tests/secret-arguments.test.ts scans for it).
export const FACTORY_SECRET_FLAGS: Record<FactoryAction, readonly string[]> = {
	install: ["--join"],
	machine: [],
	owner: [],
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
	// `machine add <name>`: the one action with a positional argument; the name's own rules are the script's (a refusal names them).
	if (action === "machine") return args.length === 2 && args[0] === "add" && args[1] !== "" && !args[1]!.startsWith("--");
	// `owner token`: the one subcommand, no flags (the secret is shown in the answer, never asked for or taken as an argument).
	if (action === "owner") return args.length === 1 && args[0] === "token";
	const seen = new Set<string>();
	for (let index = 0; index < args.length; index += 1) {
		const argument = args[index]!;
		if (FACTORY_FLAGS[action].includes(argument)) {
			if (seen.has(argument)) return false;
			seen.add(argument);
		} else if (FACTORY_SECRET_FLAGS[action].includes(argument)) {
			if (seen.has(argument)) return false;
			seen.add(argument);
			const value = args[index + 1];
			if (value !== undefined && !value.startsWith("--")) {
				if (value === "") return false;
				index += 1;
			}
		} else if (FACTORY_VALUE_FLAGS[action].includes(argument)) {
			const value = args[index + 1];
			if (value === undefined || value === "" || value.startsWith("--")) return false;
			if (seen.has(argument) && !REPEATABLE_FLAGS.has(argument)) return false;
			seen.add(argument);
			index += 1;
		} else return false;
	}
	return action !== "install" || (readServerRequest(args) !== null && readProvisionRequest(args) !== null);
};

// Install: the release first, then the server mark (when `--server` or `--no-server` is given), then the autostart (on unless
// `--no-autostart`). A rollback switches back to the previous release and changes nothing else.
const runInstall = async (runtime: RuntimePorts, args: string[], writeProgress: (event: ProgressEvent) => void): Promise<ApiResult<JsonValue>> => {
	if (args.includes("--rollback")) {
		const rolledBack = await rollbackRelease(runtime);
		return rolledBack.ok ? apiOk({ ...rolledBack.value, rolledBack: true }) : rolledBack;
	}
	const request = readServerRequest(args);
	if (request === null) return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).factory.usage());
	// The join code is resolved first, with the person still at the keyboard: asked hidden, read from standard input, or taken from the
	// argument with a warning. A refused or missing code stops the install before anything is changed.
	const step = readProvisionRequest(args);
	let joinCode: string | null = null;
	if (step?.kind === "join") {
		const code = await joinCodeFrom(runtime, step.code, writeProgress);
		if (!code.ok) return code;
		joinCode = code.value;
	}
	// The mark is checked before anything is installed: a refused mark leaves the machine as it was.
	const plan = await planServerMark(runtime, layoutOf(runtime), request);
	if (!plan.ok) return plan;
	const installed = await installRelease(runtime);
	if (!installed.ok) return installed;
	const marked = await commitServerMark(runtime, layoutOf(runtime), plan.value);
	if (!marked.ok) return marked;
	const autostart = await applyAutostart(runtime, !args.includes("--no-autostart"));
	if (!autostart.ok) return autostart;
	// The first owner and this machine's worker (`--server`), or the join with a one-time code (`--join`), after the release and the mark are
	// in place and the autostart is set: a step that cannot finish leaves the install done, and repeating the command does it again without
	// duplicating anything. A server whose database is not up yet is `pending`, not an error.
	const layout = layoutOf(runtime);
	let provisioning: Record<string, JsonValue> = {};
	if (step?.kind === "owner") {
		const done = await provisionServer(runtime, layout, step);
		if (!done.ok) return done;
		provisioning = { provisioning: done.value };
	} else if (step?.kind === "join" && joinCode !== null) {
		const done = await joinServer(runtime, layout, joinCode);
		if (!done.ok) return done;
		provisioning = { join: done.value };
	}
	return apiOk({ ...installed.value, rolledBack: false, autostart: autostart.value, ...marked.value, ...provisioning });
};

export const runFactoryCommand = async (
	runtime: RuntimePorts,
	{ action, args }: { action: FactoryAction; args: string[] },
	writeProgress: (event: ProgressEvent) => void,
): Promise<ApiResult<JsonValue>> => {
	switch (action) {
		case "install": return await runInstall(runtime, args, writeProgress);
		case "machine": return await addMachine(runtime, layoutOf(runtime), args[1]!);
		case "owner": return await reissueOwnerToken(runtime, layoutOf(runtime));
		case "start": return await startFactory(runtime);
		case "stop": return await stopExecutor(runtime, args.includes("--kill-agents"), writeProgress);
		case "status": return await executorStatus(runtime);
		case "diagnose": return await diagnoseFactory(runtime);
		default: return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).factory.usage());
	}
};
