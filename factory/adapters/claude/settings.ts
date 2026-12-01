// Machine settings the Claude adapter reads (agent-adapters.md "Environment checks": tool paths from machine settings,
// the account allowlist, model gates, `disk.minFreeGb`, `clock.maxSkew`; spec 17 for the price table). They come from the
// worker's settings snapshot, never from the agent or the environment. Paths are absolute: a bare program name would be
// resolved again by the OS, and the program that was checked would not be the program that runs (rig-exec-design.md, Shells).
import * as path from "node:path";
import { z } from "zod";

const absolute = z.string().min(1).refine((value) => path.isAbsolute(value), "must be an absolute path");

export const ClaudeSettingsSchema = z.object({
	/** The unmodified `claude` program of the owner's own login. */
	claudePath: absolute,
	/** The `rig` command (`rig exec` runs the factory runner). */
	rigPath: absolute,
	/** `git`: an absolute path, or `git` itself where the machine settings leave it to the PATH of the worker. */
	gitPath: z.string().min(1).default("git"),
	/** Accounts (e-mail or name as `claude auth status` shows it) that may run factory work. An empty list allows none. */
	allowedAccounts: z.array(z.string().min(1)),
	/** Models the profile allows. */
	allowedModels: z.array(z.string().min(1)).min(1),
	/** `node` that runs the permission hook (the worker's own runtime by default). */
	nodePath: absolute.default(process.execPath),
	/** The hook program (permission-hook.ts of the installed release). */
	hookScriptPath: absolute,
	/** `~/.agent-rig/factory/executions`: the disk check looks at its volume, and no command may name it. */
	executionsRoot: absolute,
	/** Other folders no command may name (the owner's rig home, the Claude configuration folder). */
	protectedPaths: z.array(z.string().min(1)).default([]),
	minGitVersion: z.string().default("2.30.0"),
	/** `disk.minFreeGb`. */
	minFreeGb: z.number().nonnegative().default(5),
	/** `clock.maxSkew`, in seconds. */
	maxClockSkewSeconds: z.number().nonnegative().default(30),
	/** Limit on agent turns per run, so a looping agent ends. */
	maxTurns: z.number().int().positive().default(200),
	/** Price table for the cost estimate; null leaves the cost out (unmeasured, never zero). */
	prices: z.object({ version: z.string().min(1), inputPerMillionTokens: z.number().nonnegative(), outputPerMillionTokens: z.number().nonnegative() }).nullable().default(null),
});

export type ClaudeSettings = z.output<typeof ClaudeSettingsSchema>;
export type ClaudeSettingsInput = z.input<typeof ClaudeSettingsSchema>;

export const parseClaudeSettings = (input: unknown): ClaudeSettings => ClaudeSettingsSchema.parse(input);
