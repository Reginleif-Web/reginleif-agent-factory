// Runs one real execution and kills itself, without any chance to clean up, at a chosen point of the start sequence.
// Usage: runner-crash-helper.ts <root> <executionId> <after-spawn|before-go> <leaderPidFile>
//   after-spawn  the process the runner started exists, nothing about it is recorded yet
//   before-go    the same, and the record of it (when the runner writes one) is on disk, but the agent was not released
// The pid of the first process the runner started is written to <leaderPidFile> first, so the test can look for it.
import { writeFileSync } from 'node:fs';

import { ExecutionFolder } from '../runner/execution-folder.ts';
import { realPorts, runExecution, type AgentProcess, type SpawnAgent } from '../runner/run.ts';

const [root, executionId, point, leaderPidFile] = process.argv.slice(2);
if (root === undefined || executionId === undefined || leaderPidFile === undefined || (point !== 'after-spawn' && point !== 'before-go')) {
  process.stderr.write('usage: runner-crash-helper.ts <root> <executionId> <after-spawn|before-go> <leaderPidFile>\n');
  process.exit(64);
}

function crash(): never {
  process.kill(process.pid, 'SIGKILL');
  // SIGKILL is immediate; this only satisfies the type and stops execution if the signal were ever delayed.
  return new Promise<never>(() => undefined) as never;
}

const ports = realPorts();
const spawnAgent: SpawnAgent = async (request) => {
  const leader = await ports.spawnAgent(request);
  writeFileSync(leaderPidFile, String(leader.pid));
  if (point === 'after-spawn') crash();
  const wrapped: AgentProcess = { ...leader, go: async () => crash() };
  return wrapped;
};

await runExecution(new ExecutionFolder(root, executionId), { ...ports, spawnAgent });
