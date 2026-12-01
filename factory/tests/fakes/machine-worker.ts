import type { connectBench } from "../database-bench.ts";

// The machine of the workflow harnesses. The workflow records the machine a run is assigned to in `task_runs.worker_id`
// (RecordRun, temporal.md "Run outcome"), a foreign key to `workers`, and the routing names a machine by its `workers` row id (a uuid).
// A harness that stubs SelectAgent therefore names a machine that exists as a row; the fakes' queue is `machine-<this id>`.
export const MACHINE_WORKER_ID = "3a0c0000-0000-4000-8000-000000000001";

export const insertMachineWorker = async (sql: ReturnType<typeof connectBench>): Promise<void> => {
	await sql`INSERT INTO workers (id, name, platform, status, capabilities) VALUES (${MACHINE_WORKER_ID}, 'harness-machine', 'linux', 'online', '{}'::jsonb) ON CONFLICT (id) DO NOTHING`;
};
