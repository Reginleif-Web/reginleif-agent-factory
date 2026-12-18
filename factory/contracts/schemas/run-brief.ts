import { z } from 'zod';
import { PROVIDERS } from '../providers.ts';
import { MACHINE_RUN_ROLES } from '../run-roles.ts';

// `GET /runs/{execution_id}/brief` (api.md, "Worker and artifact endpoints"): what the machine that holds an execution needs to
// carry it out. The keys are snake_case like every other worker route (api.md, Resource shapes); the worker's client
// (worker/client.ts) maps them to its own camelCase types. The server computes every field from its records, the worker decides
// none of it, and no field is a secret (the scan of lib/secret-scan.ts runs over the free text).
export const runBriefRoles = MACHINE_RUN_ROLES;

export const briefRightSchema = z.strictObject({
  action: z.string().min(1), target: z.string().min(1), conditions: z.record(z.string(), z.unknown()).nullable(),
});

export const briefCheckSchema = z.strictObject({
  check_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/), command: z.string().min(1),
  args: z.array(z.string()), timeout_seconds: z.number().positive().optional(),
});

export const runBriefSchema = z.strictObject({
  /** The id of the run row: the key of the artifact routes. */
  run_id: z.uuid(), task_id: z.uuid(), role: z.enum(runBriefRoles), agent_id: z.uuid(), provider: z.enum(PROVIDERS),
  /** The Git branch of the run's worktree (contracts/branches.ts). */
  branch: z.string().min(1),
  /** What the agent works on, by role (api/run-brief.ts): the task text, and for a review or settling run what it reviews or settles. */
  prompt: z.string().min(1).max(400_000),
  model: z.string().min(1),
  rights: z.array(briefRightSchema),
  /** `max_run_seconds` of the effective execution policy of the task's project. */
  max_seconds: z.number().positive(),
  extra_network_hosts: z.array(z.string().min(1)),
  /** The automated checks of the project (`settings.checks` of the project): commands are the server's data, never the agent's. */
  checks: z.array(briefCheckSchema),
});

export type RunBrief = z.output<typeof runBriefSchema>;
