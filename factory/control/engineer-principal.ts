import type { Repo } from "../db/repo/index.ts";
import type { EngineerProvider } from "./engineer-selection.ts";

export const LEGACY_ENGINEER_AGENT_KEY = "chiefEngineer.agentId";
export const ENGINEER_PRINCIPAL_KEYS = { claude: "chiefEngineer.claudeAgentId", codex: "chiefEngineer.codexAgentId" } as const;

/** Only owner assignments confer this role. A mismatched explicit assignment cannot fall back or search for another agent. */
export async function resolveEngineerPrincipal(repo: Repo, provider?: EngineerProvider, existingAgentId?: string | null): Promise<string | null> {
	let assigned: unknown = existingAgentId;
	if (existingAgentId === undefined) {
		const specific = provider === undefined ? undefined : ENGINEER_PRINCIPAL_KEYS[provider];
		const settings = await repo.settings.snapshot(specific ? [specific, LEGACY_ENGINEER_AGENT_KEY] : [LEGACY_ENGINEER_AGENT_KEY]);
		assigned = specific && settings[specific] !== undefined ? settings[specific] : settings[LEGACY_ENGINEER_AGENT_KEY];
	}
	if (typeof assigned !== "string" || !assigned) return null;
	const agent = await repo.agents.get(assigned);
	return agent && (provider === undefined || agent.adapterType === provider) ? assigned : null;
}
