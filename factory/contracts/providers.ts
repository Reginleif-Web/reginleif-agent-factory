// The vocabulary of the providers an agent can have: one list, imported by every place that names a provider (the run brief of the
// API, the worker's client and state, the adapters a machine holds), so a provider added here is seen by all of them. This file
// imports nothing: workflow code reads it too.
//
// claude and codex are agent programs run on a machine; openai and lmstudio are model APIs; comfyui is an image generator.
export const PROVIDERS = ["claude", "codex", "openai", "lmstudio", "comfyui"] as const;
export type Provider = (typeof PROVIDERS)[number];

/**
 * The providers whose adapter is a program started on the machine in a worktree (the adapters that exist today). A place that
 * can serve only these (the recovery of a run's process, the run brief of an agent that edits files) takes this narrower type, never
 * a literal list of its own. The chief engineer's choice is the same two by decision, not by this type (control/engineer-selection.ts).
 */
export type CliProvider = Extract<Provider, "claude" | "codex">;

export const isCliProvider = (provider: string): provider is CliProvider => provider === "claude" || provider === "codex";
