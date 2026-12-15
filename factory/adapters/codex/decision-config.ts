// Audited against installed codex-cli 0.172.0 and its native tool registry. An update needs a fresh tool audit.
import { z } from "zod";
import { AdapterError } from "../api.ts";

export const DECISION_CODEX_VERSION = "0.172.0";
export const DECISION_DISABLED_FEATURES = [
	"shell_tool", "unified_exec", "view_image", "apps", "browser_use", "browser_use_external", "computer_use",
	"image_generation", "multi_agent", "multi_agent_v2", "multi_agent_v2_dynamic_tools", "code_mode", "code_mode_only",
	"code_mode_host", "goals", "sleep_tool", "tool_suggest", "request_permissions_tool", "token_budget", "context_management",
	"current_time_reminder", "deferred_executor", "send_message_to_user_async", "memories",
] as const;

/** Use the installed catalog's model, never a guessed model or a coding-job alias. Only tool metadata is narrowed. */
export function decisionCatalog(raw: string, model: string): string {
	let cache: unknown;
	try { cache = JSON.parse(raw); } catch { throw new AdapterError("EnvironmentFailed", "Codex model cache is invalid"); }
	const parsed = z.object({ models: z.array(z.record(z.string(), z.unknown())) }).safeParse(cache);
	const matches = parsed.success ? parsed.data.models.filter((entry) => entry.slug === model) : [];
	if (matches.length !== 1) throw new AdapterError("EnvironmentFailed", `Codex model ${model} is absent or ambiguous in the installed model cache`);
	const metadata = matches[0]!;
	for (const field of ["shell_type", "apply_patch_tool_type", "node_repl_disabled", "experimental_supported_tools", "supports_search_tool"]) {
		if (!(field in metadata)) throw new AdapterError("EnvironmentFailed", `unsupported Codex model metadata: missing ${field}`);
	}
	return JSON.stringify({ models: [{ ...metadata, shell_type: "disabled", apply_patch_tool_type: null, node_repl_disabled: true,
		experimental_supported_tools: [], supports_search_tool: false, tool_mode: "direct" }] });
}

export function decisionArgs(model: string, catalogPath: string): string[] {
	return ["exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "--color", "never", "--strict-config",
		"--model", model,
		"--config", `model_catalog_json=${JSON.stringify(catalogPath)}`,
		"--config", "web_search=\"disabled\"", "--config", "tools.update_plan.enabled=false",
		"--config", "tools.experimental_request_user_input.enabled=false", "--config", "mcp_servers={}",
		"--config", "plugins._default.enabled=false",
		...DECISION_DISABLED_FEATURES.flatMap((name) => ["--config", `features.${name}=false`]), "-"];
}
