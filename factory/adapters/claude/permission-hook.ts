// The PreToolUse hook program of a factory run: `node permission-hook.ts <profile.json>`; Claude Code writes the call as
// JSON on stdin. It answers "allow" or "deny" as JSON on stdout and never "ask": a factory run has no prompt, so an
// unreadable profile, an unreadable call or any error is a denial (governance.md; security.md T7). Exit code 2 makes
// Claude Code treat the call as blocked even if the JSON were lost.
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { RUN_ROLES } from "../../contracts/run-roles.ts";
import { decide, type Decision } from "./permission.ts";
import type { ClaudeProfile } from "./profile.ts";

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

export interface HookResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: 0 | 2;
}

const answer = (decision: Decision): string =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision.decision, permissionDecisionReason: decision.reason } });

const refuse = (reason: string): HookResult => ({ stdout: answer({ decision: "deny", reason }), stderr: `${reason}\n`, exitCode: 2 });

/** Parses the profile text; null when it is not a valid profile (the caller denies). */
export function parseProfile(text: string): ClaudeProfile | null {
	try {
		const parsed = profileSchema.safeParse(JSON.parse(text));
		return parsed.success ? (parsed.data as ClaudeProfile) : null;
	} catch {
		return null;
	}
}

export function runHook(stdinText: string, profileText: string | null): HookResult {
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
		const decision = decide(profile, call);
		return decision.decision === "allow" ? { stdout: answer(decision), stderr: "", exitCode: 0 } : { stdout: answer(decision), stderr: `${decision.reason}\n`, exitCode: 2 };
	} catch (error) {
		return refuse(`the permission check failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

const main = (): void => {
	const profilePath = process.argv[2];
	let profileText: string | null = null;
	if (profilePath !== undefined) {
		try {
			profileText = fs.readFileSync(profilePath, "utf8");
		} catch {
			profileText = null;
		}
	}
	let stdinText = "";
	try {
		stdinText = fs.readFileSync(0, "utf8");
	} catch {
		stdinText = "";
	}
	const result = runHook(stdinText, profileText);
	process.stdout.write(result.stdout);
	process.stderr.write(result.stderr);
	process.exitCode = result.exitCode;
};

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main();
