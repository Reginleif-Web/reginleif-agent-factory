// Machine settings the Codex adapter reads (agent-adapters.md "Environment checks": executable and supervisor path,
// `codex-jobs` folder, account and model gates, `disk.minFreeGb`, `clock.maxSkew`; spec 17 for the price table). They come
// from the worker's settings snapshot, never from the agent or the environment. Paths are absolute: the program that was
// checked must be the program that runs.
import * as path from "node:path";
import { z } from "zod";

const absolute = z.string().min(1).refine((value) => path.isAbsolute(value), "must be an absolute path");

/** The model lines a factory run may use. `astra` and efforts above high on the costly lines need the owner's consent in `codex-run.py`; the adapter never gives it. */
export const CODEX_LINES = ["luna", "terra", "sol"] as const;
export type CodexLine = (typeof CODEX_LINES)[number];

export const CodexSettingsSchema = z.object({
	/** The Python that runs `codex-run.py`. */
	pythonPath: absolute,
	/** `features/codex/tools/codex-run.py` of the installed Rig: the supervisor and the job folder. */
	codexRunPath: absolute,
	/** The unmodified `codex` program of the owner's own login; passed to the job, so the program that is checked is the one that runs. */
	codexPath: absolute,
	/** `~/.claude/codex-jobs`: the folder `codex-run.py` keeps its jobs in. Output is read only from inside it. */
	jobsDir: absolute,
	/** `git`: an absolute path, or `git` itself where the machine settings leave it to the PATH of the worker. */
	gitPath: z.string().min(1).default("git"),
	/** The GitHub command line (`gh api repos/<owner>/<repo>` tells whether a repository is private). Null: visibility cannot be read, so no run starts. */
	ghPath: absolute.nullable().default(null),
	/** Model lines the profile allows. */
	allowedModels: z.array(z.enum(CODEX_LINES)).min(1),
	/** Effort of a run whose model names none. */
	defaultEffort: z.enum(["low", "medium", "high"]).default("medium"),
	/** `~/.agent-rig/factory/executions`: the disk check looks at its volume, and no worktree may lie inside it. */
	executionsRoot: absolute,
	/** Other folders a worktree must not lie in (the owner's rig home, the Codex configuration folder). */
	protectedPaths: z.array(z.string().min(1)).default([]),
	minGitVersion: z.string().default("2.30.0"),
	/** `disk.minFreeGb`. */
	minFreeGb: z.number().nonnegative().default(5),
	/** `clock.maxSkew`, in seconds. */
	maxClockSkewSeconds: z.number().nonnegative().default(30),
	/** Price table for the cost estimate; null leaves the cost out (unmeasured, never zero). */
	prices: z.object({ version: z.string().min(1), inputPerMillionTokens: z.number().nonnegative(), outputPerMillionTokens: z.number().nonnegative() }).nullable().default(null),
});

export type CodexSettings = z.output<typeof CodexSettingsSchema>;
export type CodexSettingsInput = z.input<typeof CodexSettingsSchema>;

export const parseCodexSettings = (input: unknown): CodexSettings => CodexSettingsSchema.parse(input);
