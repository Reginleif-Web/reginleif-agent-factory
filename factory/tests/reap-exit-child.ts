// A helper process for stack-reap.test.ts. It makes one docker network of its own, registers the cleanup that would remove it,
// prints the run id and ends with process.exit WITHOUT running the cleanup: the path of an aborted run that can still run
// code (a signal handler, process.exit, an uncaught error). helpers.ts then starts the reaper. It is not a test.
import { writeSync } from "node:fs";
import { newRunId, removeOwned } from "../deploy/lib.ts";
import { Cleanups } from "./helpers.ts";
import { createNetwork } from "./owned-docker.ts";

const runId = newRunId();
const cleanups = new Cleanups();
cleanups.add(() => removeOwned(runId));
await createNetwork(runId, `af-test-${runId}`);
writeSync(1, JSON.stringify({ runId }));
process.exit(0);
