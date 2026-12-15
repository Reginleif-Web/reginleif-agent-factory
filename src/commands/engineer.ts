import type { ChiefEngineerProvider, ChiefEngineerSelection } from "../chief-engineer.js";
import type { ApiResult, ProgressEvent } from "../output.js";
import type { RuntimePorts } from "../ports.js";
import { chiefEngineerPath, readChiefEngineer } from "../chief-engineer.js";
import { atomicWrite } from "../file-system.js";
import { messagesFor } from "../messages.js";
import { apiFail, apiOk } from "../output.js";
import { ok } from "../result.js";
import { withRigLock } from "./shared.js";

export const runEngineerCommand = async (
	runtime: RuntimePorts,
	provider: ChiefEngineerProvider | null,
	writeProgress: (event: ProgressEvent) => void,
): Promise<ApiResult<ChiefEngineerSelection | (ChiefEngineerSelection & { changed: boolean })>> => {
	const messages = messagesFor(runtime.language);
	if (provider !== null && runtime.environment.get("AF_TASK_RUN_ID")?.trim()) return apiFail("engineer-owner-only", messages.engineer.ownerOnly());
	if (provider === null) {
		const current = await readChiefEngineer(runtime.fs, runtime.dataRoot, messages);
		return current.ok ? apiOk(current.value) : apiFail("engineer-failed", current.error);
	}
	const changed = await withRigLock(runtime, writeProgress, async () => {
		const current = await readChiefEngineer(runtime.fs, runtime.dataRoot, messages);
		if (!current.ok) return current;
		const selection: ChiefEngineerSelection = { version: 1, provider };
		const changed = current.value.provider !== provider;
		// Persist an explicit owner choice even when it matches the absent-file compatibility default.
		if (changed || await runtime.fs.stat(chiefEngineerPath(runtime.dataRoot)) === null) {
			const written = await atomicWrite(runtime.fs, chiefEngineerPath(runtime.dataRoot), `${JSON.stringify(selection)}\n`, messages);
			if (!written.ok) return written;
		}
		return ok({ ...selection, changed });
	});
	return changed.ok ? apiOk(changed.value) : apiFail("engineer-failed", changed.error);
};
