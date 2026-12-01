// A helper process for leak-guard.test.ts: it creates a stack the way the test helpers do (cleanup registered first), prints
// what it made as JSON, and then ends WITHOUT running any cleanup, like a killed or crashed test process. It is not a test.
import { runChecked, stackArgs, stackEnv } from "../deploy/lib.ts";
import { ANY_PORT } from "../deploy/port-retry.ts";
import { OwnedDir } from "../deploy/owned.ts";
import { Cleanups, newSecretsDir, trackedProject } from "./helpers.ts";
import { TEST_COMPOSE_FILES } from "./compose-files.ts";

const cleanups = new Cleanups();
const secretsDir = await newSecretsDir(cleanups);
const port = ANY_PORT; // the test never connects to the database port
const { project, runId } = trackedProject(cleanups);
const stack = { project, secretsDir, port, runId, composeFiles: TEST_COMPOSE_FILES };
await runChecked("docker", stackArgs(stack, "up", "-d", "postgres"), { env: stackEnv(stack) });
const made = JSON.stringify({ runId, secretsDir, token: OwnedDir.tokenOf(secretsDir) });
if (process.argv[2] === "hold") {
	// A test that must look at the stack while its owner is alive (no other process's sweep may take it yet) holds this process until
	// it closes its stdin: the end is the same abrupt one, process.exit with no cleanup.
	process.stdout.write(`${made}\n`);
	process.stdin.resume();
	process.stdin.once("end", () => process.exit(0));
} else {
	process.stdout.write(made);
	process.exit(0);
}
