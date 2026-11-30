// Entry point of the runner process: `node runner/main.ts --execution <id> [--root <executions folder>]`.
// `rig exec` starts it through a shell script and it outlives the machine worker. Exit codes:
// 0 the execution ended and `exit` and `result` are written; 2 bad arguments; 3 another runner already owns this
// execution; 4 the runner could not start (it could not read its own identity or write the marker).
import { ExecutionFolder, defaultExecutionsRoot } from './execution-folder.ts';
import { realPorts, runExecution } from './run.ts';

export function parseArgs(argv: readonly string[]): { executionId: string; root: string } | null {
  let executionId: string | null = null;
  let root: string | null = null;
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (value === undefined) return null;
    if (argv[i] === '--execution') executionId = value;
    else if (argv[i] === '--root') root = value;
    else return null;
  }
  return executionId === null ? null : { executionId, root: root ?? defaultExecutionsRoot() };
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args === null) {
    process.stderr.write('usage: main.ts --execution <id> [--root <folder>]\n');
    return 2;
  }
  let folder: ExecutionFolder;
  try {
    folder = new ExecutionFolder(args.root, args.executionId);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  try {
    const outcome = await runExecution(folder, realPorts(), (stop) => {
      // A termination signal to the runner stops the agent tree and records the end; a kill (F9) cannot, and
      // recovery finds the marker without an exit.
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.once(signal, () => stop('stopped'));
    });
    return outcome.outcome === 'already-started' ? 3 : 0;
  } catch (err) {
    process.stderr.write(`runner failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 4;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
