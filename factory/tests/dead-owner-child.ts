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
process.stdout.write(JSON.stringify({ runId, secretsDir, token: OwnedDir.tokenOf(secretsDir) }));
process.exit(0);
