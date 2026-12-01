// `<root>/executions/<id>/agent.json` (`pid`, `pidCreated`): the record `raf factory stop --kill-agents` reads to find the agents
// that are alive (modules.md, "Executor start contract"). The identity written is the leader of the run's containment unit
// (runner/execution-folder.ts, `unit.json`): ending that leader ends the unit, the agent and everything below it.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { writeFileAtomic } from "../deploy/owned-write.ts";
import type { ExecutionFolder } from "../runner/execution-folder.ts";
import { identityState, type ProcessTable } from "../runner/identity.ts";

export const AGENT_RECORD = "agent.json";

/** Writes the record while the unit's leader is alive and the record differs; returns whether it wrote. Never throws for a missing unit. */
export async function syncAgentRecord(folder: ExecutionFolder, table: ProcessTable): Promise<boolean> {
	const leader = await folder.unitLeader();
	if (leader === null) return false;
	if ((await identityState(table, leader)) !== "alive") return false;
	const path = join(folder.dir, AGENT_RECORD);
	const wanted = JSON.stringify({ pid: leader.pid, pidCreated: leader.createdAt });
	try {
		if ((await readFile(path, "utf8")) === wanted) return false;
	} catch {
		// absent or unreadable: written below
	}
	await writeFileAtomic(path, wanted);
	return true;
}
