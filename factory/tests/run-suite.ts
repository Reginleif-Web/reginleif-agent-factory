// Entry of `npm test`: runs Node's test runner inside a process that has a (hidden) console.
//
// Why: the test runner starts one process per test file, without hiding its window. When the caller of `npm test` has no
// console (a harness that starts it detached), every one of those file processes gets a console of its own, which with Windows
// Terminal as the default terminal is a visible window and a console host that stays: the full suite is 188 files. A child
// started with windowsHide has a console without a window, and everything below it inherits that console, so the runner and
// its files open none. Extra arguments go to the runner (a file or a glob), so a single file can be run the same way.
import { spawnHidden } from "../process-hygiene/hidden-process.ts";
import { TEST_CONCURRENCY } from "./suite-limits.ts";

const DEFAULT_GLOB = "tests/**/*.test.ts";
const RUNNER_ARGS = ["--test", `--test-concurrency=${TEST_CONCURRENCY}`, "--test-global-setup=./tests/global-setup.ts"];

const requested = process.argv.slice(2);
const child = spawnHidden(process.execPath, [...RUNNER_ARGS, ...(requested.length > 0 ? requested : [DEFAULT_GLOB])], { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { child.kill(signal); });
child.once("error", (error) => { process.stderr.write(`could not start the test runner: ${error.message}\n`); process.exit(1); });
child.once("exit", (code) => { process.exit(code ?? 1); });
