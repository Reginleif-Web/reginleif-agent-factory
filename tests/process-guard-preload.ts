// Preloaded by `bun test` (bunfig.toml). Guards the run against what flooded the owner's machine: processes a run starts that
// open console windows or outlive their use (see src/hidden-process.ts for the mechanism).
//   - begins a guarded run: a ledger every start through the helper writes to, and a check every few seconds that aborts the
//     run when windows or live processes pass their bounds;
//   - after each test file, closes what that file's tests started and left alive (bun runs all files in one process, so the
//     process-exit sweep alone would only fire at the very end);
//   - at the end of the run (also when it is aborted), closes everything that is left and removes the ledger.
import { plugin } from "bun";
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beginGuardedRun, type GuardLimits } from "../src/hidden-process.js";

/**
 * The files run one after another in one process, so the processes alive at once are those of the heaviest file: a test that
 * starts a runner with an agent and its children, or a job-object parent with a detached child and the broker (powershell).
 * MEASURED_PEAK_LIVE_PER_FILE: the highest count of live non-console processes below `bun test` in samples taken while the
 * heaviest files ran alone (windows-spawn, real-process-ports, exec-stop-orphans-real, process-runner, real-git); the bound is
 * twice that, room for a slow machine where processes live longer and overlap more. See docs/superpowers/specs/process-hygiene-design.md.
 */
const MEASURED_PEAK_LIVE_PER_FILE = 4;
const SAFETY_FACTOR = 2;
const LIMITS: GuardLimits = { maxNewConsoleWindows: 3, maxLiveStarted: MEASURED_PEAK_LIVE_PER_FILE * SAFETY_FACTOR };

const HELPER_MODULE = join(import.meta.dir, "..", "src", "hidden-process.ts").replaceAll("\\", "/");
const TEST_FILE = /\.test\.ts$/u;

// Appended to the text of every test file, so its afterAll is registered last and runs after the file's own cleanup.
const FILE_END_SWEEP = `\nimport { afterAll as __rigAfterAll } from "bun:test";\nimport { sweepOwnProcesses as __rigSweepOwn } from ${JSON.stringify(HELPER_MODULE)};\n__rigAfterAll(() => { __rigSweepOwn(); });\n`;

const ledgerDirectory = mkdtempSync(join(tmpdir(), "rig-ledger-"));
const run = beginGuardedRun(join(ledgerDirectory, "processes.jsonl"), LIMITS);
let ended = false;
const endRun = (): void => {
	if (ended) return;
	ended = true;
	run.end();
	rmSync(ledgerDirectory, { recursive: true, force: true });
};
// `bun test` (1.4.5, measured) never emits the process "exit" event when the run finishes, so a handler on it alone left the ledger folder
// behind in every run and never closed what the run had left. An afterAll of the preload runs once after the last test file; the "exit"
// handler stays for an exit through process.exit (the guard's abort).
afterAll(endRun);
process.once("exit", endRun);

plugin({
	name: "process-hygiene-file-end",
	setup(build) {
		build.onLoad({ filter: TEST_FILE }, async ({ path }) => ({ contents: `${await Bun.file(path).text()}${FILE_END_SWEEP}`, loader: "ts" }));
	},
});
