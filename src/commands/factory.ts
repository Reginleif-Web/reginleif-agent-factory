import type { RuntimePorts } from "../ports.js";
import type { ApiResult, JsonValue, ProgressEvent } from "../output.js";

import { applyAutostart } from "../factory-autostart.js";
import { diagnoseFactory, executorStatus, startExecutor, stopExecutor } from "../factory-executor.js";
import { installRelease, rollbackRelease } from "../factory-release.js";
import { messagesFor } from "../messages.js";
import { apiFail, apiOk, ERROR_CODE_USAGE } from "../output.js";

export type FactoryAction = "install" | "start" | "stop" | "status" | "diagnose";

export const FACTORY_ACTIONS: readonly FactoryAction[] = ["install", "start", "stop", "status", "diagnose"];

// The flags each action accepts; the parser rejects anything else, so the handlers can trust `args`.
export const FACTORY_FLAGS: Record<FactoryAction, readonly string[]> = {
	install: ["--rollback", "--no-autostart"],
	start: [],
	stop: ["--kill-agents"],
	status: [],
	diagnose: [],
};

export const isFactoryAction = (value: string | undefined): value is FactoryAction => FACTORY_ACTIONS.some((action) => action === value);

// Install: the release first, then the autostart (on unless `--no-autostart`). A rollback switches back to the previous
// release and leaves the autostart as it is.
const runInstall = async (runtime: RuntimePorts, args: string[]): Promise<ApiResult<JsonValue>> => {
	if (args.includes("--rollback")) {
		const rolledBack = await rollbackRelease(runtime);
		return rolledBack.ok ? apiOk({ ...rolledBack.value, rolledBack: true }) : rolledBack;
	}
	const installed = await installRelease(runtime);
	if (!installed.ok) return installed;
	const autostart = await applyAutostart(runtime, !args.includes("--no-autostart"));
	if (!autostart.ok) return autostart;
	return apiOk({ ...installed.value, rolledBack: false, autostart: autostart.value });
};

export const runFactoryCommand = async (
	runtime: RuntimePorts,
	{ action, args }: { action: FactoryAction; args: string[] },
	writeProgress: (event: ProgressEvent) => void,
): Promise<ApiResult<JsonValue>> => {
	switch (action) {
		case "install": return await runInstall(runtime, args);
		case "start": return await startExecutor(runtime);
		case "stop": return await stopExecutor(runtime, args.includes("--kill-agents"), writeProgress);
		case "status": return await executorStatus(runtime);
		case "diagnose": return await diagnoseFactory(runtime);
		default: return apiFail(ERROR_CODE_USAGE, messagesFor(runtime.language).factory.usage());
	}
};
