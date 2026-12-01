// Seeds the records the machine side of the measuring stack needs (the shapes follow tests/run-brief.test.ts, which is the contract of
// `GET /runs/{execution_id}/brief`): one owner, one worker row with its token, one project with the repository and the checks, one policy,
// one agent, and per execution a task with its revision and a run row that names the machine. Everything is written as the schema owner
// (af_migrator) in batches; the API and the Control Worker then read it as their own roles, so a missing grant still fails.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Sql } from "postgres";

/** A jsonb parameter: sql`${jsonb(value)}::text::jsonb` (the same shape tests/database-bench.ts uses). */
const jsonb = (value: unknown): string => JSON.stringify(value);

export interface SeededBase {
	readonly ownerId: string;
	readonly workerId: string;
	readonly projectId: string;
	readonly agentId: string;
	/** `Bearer`-less token text: `afk_<prefix>_<secret>`. */
	readonly workerToken: string;
}

export interface CheckSpec {
	readonly checkId: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly timeoutSeconds?: number;
}

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

/** The owner, the machine's worker row (not yet bound to a machine: registration binds it), its token, the project, the policy and the agent. */
export const seedBase = async (sql: Sql, options: { repositoryUrl: string; checks: readonly CheckSpec[]; model: string; maxRunSeconds: number }): Promise<SeededBase> => {
	const ownerId = randomUUID();
	const workerId = randomUUID();
	const projectId = randomUUID();
	const agentId = randomUUID();
	await sql`INSERT INTO owners (id, name) VALUES (${ownerId}, 'measure owner')`;
	await sql`INSERT INTO workers (id, name, platform, status) VALUES (${workerId}, 'measure machine', 'windows', 'offline')`;
	await sql`INSERT INTO projects (id, name, repository_url, default_branch, settings) VALUES (${projectId}, 'measure project', ${options.repositoryUrl}, 'main', ${jsonb({ checks: options.checks })}::text::jsonb)`;
	await sql`INSERT INTO execution_policies (id, project_id, version, allowed_commands, allowed_directories, allowed_repositories, network, git_operations, confirmation_required, allowed_tools, max_run_seconds, created_by)
		VALUES (${randomUUID()}, ${projectId}, 1, '{}', '{}', '{}', '{}', '{}', '{}', '{}', ${options.maxRunSeconds}, ${ownerId})`;
	await sql`INSERT INTO agents (id, name, provider, configuration) VALUES (${agentId}, 'measure agent', 'claude', ${jsonb({ model: options.model, gateBlocked: false })}::text::jsonb)`;
	const prefix = randomBytes(6).toString("hex");
	const secret = randomBytes(24).toString("base64url");
	await sql`INSERT INTO api_tokens (id, role, owner_id, worker_id, session_ref, prefix, token_hash) VALUES (${randomUUID()}, 'worker', ${null}, ${workerId}, ${null}, ${prefix}, ${sha(secret)})`;
	return { ownerId, workerId, projectId, agentId, workerToken: `afk_${prefix}_${secret}` };
};

/** Seeds `count` implement runs, each with a task of its own (a branch has one worktree at a time), assigned to the machine. Returns the execution ids. */
export const seedExecutions = async (sql: Sql, base: SeededBase, count: number): Promise<string[]> => {
	const executions = Array.from({ length: count }, () => randomUUID());
	const tasks = executions.map(() => randomUUID());
	const CHUNK = 200;
	for (let from = 0; from < count; from += CHUNK) {
		const t = tasks.slice(from, from + CHUNK);
		const e = executions.slice(from, from + CHUNK);
		await sql`INSERT INTO tasks (id, project_id, status, origin_type, depth, workflow_id, title, current_revision)
			SELECT id, ${base.projectId}::uuid, 'ASSIGNED', 'owner', 0, 'task-' || id::text, 'Measure task', 1 FROM unnest(${t}::uuid[]) AS id`;
		await sql`INSERT INTO task_revisions (id, task_id, revision_number, requirements, acceptance_criteria, constraints, change_reason)
			SELECT gen_random_uuid(), id, 1, 'Add add(a, b) to calc.js.', '[]'::jsonb, '{}'::jsonb, 'first' FROM unnest(${t}::uuid[]) AS id`;
		await sql`INSERT INTO task_runs (id, task_id, role, agent_id, worker_id, execution_id, status)
			SELECT gen_random_uuid(), pair.task, 'implementer', ${base.agentId}::uuid, ${base.workerId}::uuid, pair.execution, 'starting'
			FROM unnest(${t}::uuid[], ${e}::uuid[]) AS pair(task, execution)`;
	}
	return executions;
};
