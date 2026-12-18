// A stand-in agent for the runner tests. argv[2] is a JSON list of steps, run in order; nothing sleeps on a timer:
// a step that must last forever hangs until it is killed, so a test decides when the agent ends.
//   {"out": "text"}      write to stdout          {"err": "text"}     write to stderr
//   {"env": true}        print the environment names as JSON to stdout
//   {"child": "<file>"}  start a hanging grandchild and write its pid to <file>; with "detached": true the grandchild
//                        leaves the agent's process group / console and is not waited for (a background server);
//                        with "orphan": true a middle process starts the grandchild and ends, like a daemonizing server
//   {"pid": "<file>"}    write this agent's own pid to <file>
//   {"waitFor": "<file>", "boundMs": N} wait until <file> holds text (the test releases the agent by writing it); the wait fails after boundMs (default 30 s)
//   {"report": <json>}   write report.json in the current directory
//   {"hang": true}       wait until killed        {"exit": N}         exit with code N
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { writeFileSync } from 'node:fs';

type Step =
  | { out: string }
  | { err: string }
  | { env: true }
  | { child: string; detached?: boolean; orphan?: boolean }
  | { pid: string }
  | { waitFor: string; boundMs?: number }
  | { report: unknown }
  | { hang: true }
  | { exit: number };

const steps = JSON.parse(process.argv[2] ?? '[]') as Step[];

for (const step of steps) {
  if ('out' in step) process.stdout.write(step.out);
  else if ('err' in step) process.stderr.write(step.err);
  else if ('env' in step) process.stdout.write(`${JSON.stringify(Object.keys(process.env))}\n`);
  else if ('child' in step) {
    const detached = step.detached === true;
    const script = process.argv[1] as string;
    if (step.orphan === true) {
      // The grandchild's own parent ends first, so no parent chain leads from the agent to it any more.
      const middle = spawn(process.execPath, [script, JSON.stringify([{ child: step.child, detached }])], { stdio: 'ignore', windowsHide: true });
      await new Promise<void>((resolve) => middle.once('exit', () => resolve()));
    } else {
      const child = spawn(process.execPath, [script, '[{"hang":true}]'], { stdio: 'ignore', windowsHide: true, detached });
      child.unref();
      writeFileSync(step.child, String(child.pid));
    }
  } else if ('pid' in step) writeFileSync(step.pid, String(process.pid));
  else if ('waitFor' in step) {
    // Loaded only by the step that needs it: with the module graph of runner-wait.ts loaded up front, `process.exit`
    // aborts this agent on Windows (libuv assertion in async.c) and the exit code the tests look at is lost.
    const { untilFile } = await import('./runner-wait.ts');
    await untilFile(step.waitFor, (text) => text !== '', step.boundMs);
  }
  else if ('report' in step) writeFileSync('report.json', JSON.stringify(step.report));
  else if ('hang' in step) setInterval(() => undefined, 1 << 30);
  else process.exit(step.exit);
}
