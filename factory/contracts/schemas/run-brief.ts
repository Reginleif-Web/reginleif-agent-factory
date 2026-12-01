import { z } from 'zod';

// `GET /runs/{execution_id}/brief` (api.md, "Worker and artifact endpoints"): what the machine that holds an execution needs to
// carry it out. The keys are camelCase because the worker's client (worker/client.ts RunBriefSchema) reads them so; every other
// worker route is snake_case (api.md, Resource shapes), the one place the wire differs. The server computes every field from its
// records, the worker decides none of it, and no field is a secret (the scan of lib/secret-scan.ts runs over the free text).
export const runBriefRoles = ['implement', 'review', 'settle', 'plan'] as const;

export const briefRightSchema = z.strictObject({
  action: z.string().min(1), target: z.string().min(1), conditions: z.record(z.string(), z.unknown()).nullable(),
});

export const briefCheckSchema = z.strictObject({
  checkId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/), command: z.string().min(1),
  args: z.array(z.string()), timeoutSeconds: z.number().positive().optional(),
});

export const runBriefSchema = z.strictObject({
  /** The id of the run row: the key of the artifact routes. */
  runId: z.uuid(), taskId: z.uuid(), role: z.enum(runBriefRoles), agentId: z.uuid(), provider: z.enum(['claude', 'codex']),
  /** The Git branch of the run's worktree (contracts/branches.ts). */
  branch: z.string().min(1),
  /** The task text the agent works on: title, description, requirements, acceptance criteria and constraints of the task's current revision. */
  prompt: z.string().min(1).max(400_000),
  model: z.string().min(1),
  rights: z.array(briefRightSchema),
  /** `max_run_seconds` of the effective execution policy of the task's project. */
  maxSeconds: z.number().positive(),
  extraNetworkHosts: z.array(z.string().min(1)),
  /** The automated checks of the project (`settings.checks` of the project): commands are the server's data, never the agent's. */
  checks: z.array(briefCheckSchema),
});

export type RunBrief = z.output<typeof runBriefSchema>;
