import { fileURLToPath } from "node:url";

// The extra compose files of every test stack: no fsync and initdb --no-sync (see the header of compose.test.yml and
// tests/test-stack-fsync.test.ts). Passed explicitly in the stack options; production code never names this file.
// A separate module, not helpers.ts: helpers.ts sets AF_OWNER on import, which a child process must not do.
export const TEST_COMPOSE_FILES: readonly string[] = [fileURLToPath(new URL("./compose.test.yml", import.meta.url))];
