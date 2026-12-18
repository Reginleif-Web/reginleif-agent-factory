// How the machine settings (`<factory root>/worker.json`, block `openai`) become the OpenAI adapter's own settings: the provider's facts
// (address, models, prices) from the block, the core's places (the api-call program of this release, the credential store, the executions
// folder) from the machine. The key itself is in none of it: it is the credential `openai-key`, read by `api-call` by name for every call.
import { join } from "node:path";

import { ApiModelSettingsSchema, type ApiModelSettings } from "../adapters/api-model/settings.ts";
import { parseOpenAiSettings, type OpenAiSettings } from "../adapters/openai/settings.ts";
import type { FactoryLayout, WorkerSettings } from "./settings.ts";

/** The block's own keys are the provider's; the core's keys that the owner may set (limits) are read from the same block. */
const CORE_KEYS = ["gitPath", "minGitVersion", "minFreeGb", "maxClockSkewSeconds", "maxDiffBytes", "bytesPerToken", "minOutputTokens", "maxResponseBytes"] as const;

export interface OpenAiWiring {
	readonly provider: OpenAiSettings;
	readonly core: ApiModelSettings;
}

/** Null when the machine has no `openai` block. Throws (zod) when the block is invalid, a price table with a number that has no source included. */
export function openAiSettingsFor(settings: WorkerSettings, layout: FactoryLayout, releaseDir: string): OpenAiWiring | null {
	if (settings.openai === null) return null;
	const block = settings.openai;
	const core: Record<string, unknown> = {};
	for (const key of CORE_KEYS) if (key in block) core[key] = block[key];
	return {
		provider: parseOpenAiSettings(block),
		core: ApiModelSettingsSchema.parse({
			...core,
			nodePath: settings.nodePath,
			apiCallScriptPath: join(releaseDir, "factory", "adapters", "api-model", "api-call-main.ts"),
			executionsRoot: layout.executions,
			credentials: settings.credentials.scriptPath === undefined ? null : { prefix: settings.credentials.prefix, scriptPath: settings.credentials.scriptPath },
		}),
	};
}
