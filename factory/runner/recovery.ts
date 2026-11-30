// Recovery of an execution whose runner is gone: finds its containment unit from the folder alone and kills it whole.
import type { ExecutionFolder } from './execution-folder.ts';
import { killIdentity, type KillOutcome, type ProcessControl, type ProcessTable } from './identity.ts';

/**
 * The unit's leader is recorded before the agent is released, so every process of the execution is below it.
 * Windows: the leader holds the job object, which dies with it. POSIX: the leader leads the process group.
 */
export async function killExecution(folder: ExecutionFolder, table: ProcessTable, control: ProcessControl): Promise<KillOutcome> {
  const leader = await folder.unitLeader();
  if (leader === null) return 'not-running';
  return killIdentity(table, control, leader);
}
