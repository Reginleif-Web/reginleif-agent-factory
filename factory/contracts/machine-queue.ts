// The task queues of a machine (architecture.md "Task queues": `machine-<id>` for ordinary activities, `machine-<id>-gpu` with one
// slot). The one place that builds a queue name: the workflow (control/activity-catalog.ts), the relay's orders for a stop and a
// cleanup (control/machine-orders.ts) and the machine's own worker (worker/executor.ts) all call these two functions, so they can
// never name different queues.
//
// `<id>` is the id of the machine's `workers` row. It is the one value every side knows without asking: the routing chooses a worker
// row (SelectAgent, `chosen.workerId`), the run row names it (`task_runs.worker_id`, `workspaces.worker_id`), and the machine learns
// it from its registration (`POST /workers/register` answers `worker_id`). The machine's text name (`workers.machine_id`) is what
// the machine says about itself when it registers; it is never a queue name.
const PREFIX = "machine-";

/** The queue of the machine's ordinary activities. */
export const machineQueue = (workerId: string): string => `${PREFIX}${workerId}`;

/** The machine's GPU queue, one activity slot. */
export const machineGpuQueue = (workerId: string): string => `${machineQueue(workerId)}-gpu`;
