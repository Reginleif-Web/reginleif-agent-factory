// The PreToolUse hook program of a factory run: `node permission-hook.ts <profile.json> [<registry.json>]`; Claude Code writes the call as
// JSON on stdin. It answers "allow" or "deny" as JSON on stdout and never "ask": a factory run has no prompt, so an unreadable profile, an
// unreadable call or any error is a denial (governance.md; security.md T7). Exit code 2 makes Claude Code treat the call as blocked even if
// the JSON were lost.
//
// One decision point (governance.md "Rights"): the profile answers only what it certainly allows and what a guard refuses (permission.ts);
// every other call is decided by the server's check of this run (registry-check.ts), with the run's own `registry` token from the second
// file, which the adapter writes outside every folder the agent may read (launch.ts claudeFiles). Without that file such a call is denied.
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { RUN_ROLES } from "../../contracts/run-roles.ts";
import type { RunRegistry } from "../api.ts";
import { decide, type Decision } from "./permission.ts";
import type { ClaudeProfile } from "./profile.ts";
import { askFactory, realRegistryDeps, type RegistryCheckDeps } from "./registry-check.ts";

const profileSchema = z.object({
	version: z.literal(1),
	role: z.enum(RUN_ROLES),
	allowedTools: z.array(z.string()),
	disallowedTools: z.array(z.string()),
	writeDirs: z.array(z.string()),
	readDirs: z.array(z.string()),
	protectedText: z.array(z.string()),
	networkHosts: z.array(z.string()),
	rights: z.array(z.object({ action: z.string(), target: z.string(), conditions: z.unknown() })),
});

const registrySchema = z.strictObject({ apiUrl: z.url({ protocol: /^https?$/u }), token: z.string().min(1), runId: z.string().min(1) });

export interface HookResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: 0 | 2;
}

const answer = (decision: Decision): string =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision.decision, permissionDecisionReason: decision.reason } });

const result = (decision: Decision): HookResult =>
	decision.decision === "allow" ? { stdout: answer(decision), stderr: "", exitCode: 0 } : { stdout: answer(decision), stderr: `${decision.reason}\n`, exitCode: 2 };

const refuse = (reason: string): HookResult => result({ decision: "deny", reason });

/** Parses the profile text; null when it is not a valid profile (the caller denies). */
export function parseProfile(text: string): ClaudeProfile | null {
	try {
		const parsed = profileSchema.safeParse(JSON.parse(text));
		return parsed.success ? (parsed.data as ClaudeProfile) : null;
	} catch {
		return null;
	}
}

/** Parses the run's registry file; null when it is not valid (the calls the profile does not settle are then denied). */
export function parseRegistry(text: string): RunRegistry | null {
	try {
		const parsed = registrySchema.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/**
 * `registryText`: the text of the run's registry file; undefined when the run was started without one (no way to the server), null when the
 * file was named but cannot be read.
 */
export async function runHook(stdinText: string, profileText: string | null, registryText?: string | null, deps: RegistryCheckDeps = realRegistryDeps): Promise<HookResult> {
	if (profileText === null) return refuse("the run's permission profile cannot be read");
	const profile = parseProfile(profileText);
	if (profile === null) return refuse("the run's permission profile is not valid");
	let call: unknown;
	try {
		call = JSON.parse(stdinText);
	} catch {
		return refuse("the tool call cannot be read");
	}
	if (typeof call !== "object" || call === null || Array.isArray(call)) return refuse("the tool call cannot be read");
	try {
		const verdict = decide(profile, call);
		if (verdict.decision !== "unsettled") return result(verdict);
		if (registryText === undefined) return refuse(`${verdict.reason}, and this run has no way to ask the factory`);
		const registry = registryText === null ? null : parseRegistry(registryText);
		if (registry === null) return refuse(`${verdict.reason}, and the run's registry credential cannot be read`);
		const { tool_name: tool, tool_input: input } = call as { tool_name: string; tool_input?: unknown };
		const toolInput = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
		return result(await askFactory(registry, { tool, toolInput }, verdict.reason, deps));
	} catch (error) {
		return refuse(`the permission check failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

const readOrNull = (file: string | undefined): string | null => {
	if (file === undefined) return null;
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
};

const main = async (): Promise<void> => {
	const [profilePath, registryPath] = process.argv.slice(2);
	let stdinText = "";
	try {
		stdinText = fs.readFileSync(0, "utf8");
	} catch {
		stdinText = "";
	}
	const outcome = await runHook(stdinText, readOrNull(profilePath), registryPath === undefined ? undefined : readOrNull(registryPath));
	process.stdout.write(outcome.stdout);
	process.stderr.write(outcome.stderr);
	process.exitCode = outcome.exitCode;
};

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) await main();
