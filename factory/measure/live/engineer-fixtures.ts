// The rows a live chief engineer run needs in the database (runs C1 to C4): the engineer's agent and its machine, the settings the
// real path reads (`chiefEngineer.agentId`, model and time limit), an active regulation with one clause, and per run one open
// right request or one BLOCKED task. Written as the migrator role into a DISPOSABLE measurement database, never the working one:
// the compose step refuses the production port. Invented data only; nothing here is real.
import { randomUUID } from "node:crypto";
import type postgres from "postgres";

import { CHIEF_ENGINEER_AGENT_KEY } from "../../control/activities/run-outcomes.ts";
import { ENGINEER_MAX_SECONDS_KEY, ENGINEER_MODEL_KEY } from "../../control/engineer-wiring.ts";

/** What a fixture needs to say about the engineer's run: the model of `--engineer-model` and the time limit of one run. */
export interface EngineerWorld {
	readonly model: string;
	readonly maxSeconds: number;
}

export interface EngineerFixtures {
	/** Writes the shared rows once (safe to call again). */
	ensureWorld(world: EngineerWorld): Promise<void>;
	/** An open right request that names its handling task; returns the request id. */
	rightRequest(): Promise<string>;
	/** A task BLOCKED with the chief engineer as handler; returns the task id. */
	blockedTask(): Promise<string>;
}

// Fixed ids: the shared rows are written once and found again by a second run on the same database.
const ID = {
	project: "11feed00-0000-4000-8000-000000000001",
	engineerAgent: "11feed00-0000-4000-8000-000000000002",
	requesterAgent: "11feed00-0000-4000-8000-000000000003",
	worker: "11feed00-0000-4000-8000-000000000004",
	clause: "11feed00-0000-4000-8000-000000000005",
	regulation: "11feed00-0000-4000-8000-000000000006",
} as const;

const jsonb = (value: unknown): string => JSON.stringify(value);

const BLOCK_REASON = "The agent asked: should add(a, b) accept strings that look like numbers?";

export const createEngineerFixtures = (admin: postgres.Sql): EngineerFixtures => ({
	ensureWorld: async (world) => {
		await admin`INSERT INTO projects(id,name) VALUES (${ID.project}, 'live chief engineer') ON CONFLICT (id) DO NOTHING`;
		await admin`INSERT INTO agents(id,name,provider,adapter_type,capabilities,enabled,concurrency_limit,configuration) VALUES
			(${ID.requesterAgent},'live-requester','claude','claude','{}'::jsonb,true,1,'{}'::jsonb),
			(${ID.engineerAgent},'live-engineer','claude','claude','{}'::jsonb,true,1,'{}'::jsonb) ON CONFLICT (id) DO NOTHING`;
		await admin`INSERT INTO workers(id,machine_id,status,capabilities) VALUES (${ID.worker},'live-engineer-machine','online',${jsonb({ adapters: ["claude"] })}::text::jsonb) ON CONFLICT (id) DO NOTHING`;
		const settings: readonly (readonly [string, unknown])[] = [
			["registry.clauseMaxBytes", 100_000], [CHIEF_ENGINEER_AGENT_KEY, ID.engineerAgent], [ENGINEER_MODEL_KEY, world.model], [ENGINEER_MAX_SECONDS_KEY, world.maxSeconds],
		];
		for (const [key, value] of settings) {
			await admin`INSERT INTO settings(key,value) VALUES (${key}, ${jsonb(value)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
		}
		await admin`INSERT INTO registry_records(id,kind,status,scope_type,action,target,reuse,problem,decision) VALUES
			(${ID.clause},'rule','draft','global','read',null,'standing','reading project files','Reading a project file is allowed.') ON CONFLICT (id) DO NOTHING`;
		await admin`INSERT INTO regulation_versions(id,status,clauses,clauses_bytes) VALUES (${ID.regulation},'draft',${jsonb([ID.clause])}::text::jsonb,100) ON CONFLICT (id) DO NOTHING`;
		await admin`UPDATE regulation_versions SET status = 'active' WHERE id = ${ID.regulation} AND status = 'draft'`;
	},
	rightRequest: async () => {
		const [task, run, request] = [randomUUID(), randomUUID(), randomUUID()];
		await admin`INSERT INTO tasks(id,project_id,status,origin_type,depth,workflow_id) VALUES (${task},${ID.project},'RUNNING','owner',0,${`task-${task}`})`;
		await admin`INSERT INTO task_runs(id,task_id,role,agent_id,participant,status,execution_id,attempt_number) VALUES (${run},${task},'implementer',${ID.requesterAgent},'builder','running',${randomUUID()},1)`;
		await admin`INSERT INTO right_requests(id,task_id,run_id,participant,action,target,conditions,reason,tried,request_hash,handling_task_id)
			VALUES (${request},${task},${run},'builder','read','worktree',null,'read the project files of the worktree','nothing',${randomUUID()},${task})`;
		return request;
	},
	blockedTask: async () => {
		const id = randomUUID();
		await admin`INSERT INTO tasks(id,project_id,title,status,origin_type,depth,workflow_id,block_kind,block_handler,block_reason,current_revision)
			VALUES (${id},${ID.project},'blocked task','BLOCKED','owner',0,${`task-${id}`},'agent_question','chief_engineer',${BLOCK_REASON},1)`;
		return id;
	},
});
