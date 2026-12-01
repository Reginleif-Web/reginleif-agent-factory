// Bounds of the factory suite's run guard (process-hygiene/hidden-process.ts), derived from how the suite runs.
import type { GuardLimits } from "../process-hygiene/hidden-process.ts";

/** `--test-concurrency` of `npm test` (tests/run-suite.ts): test files running at once. */
export const TEST_CONCURRENCY = 3;

/**
 * Processes alive at once for one test file, console hosts left out: the file's own Node process, plus what it starts. Measured
 * the highest count in the samples (one every 0.7 s) while the heaviest files ran alone: 7 for worker-git (git with its shells),
 * 6 for runner-process, 5 for runner-containment, worker-stop-run, worker-recovery-f7-f8 (a runner with its launcher, agent and
 * children). The bound is twice the highest: room for a slow machine, where processes live longer and overlap more, and for
 * the sampling missing short peaks. See docs/superpowers/specs/process-hygiene-design.md.
 */
export const MEASURED_PEAK_LIVE_PER_FILE = 7;
export const SAFETY_FACTOR = 2;
export const PEAK_LIVE_PER_FILE = MEASURED_PEAK_LIVE_PER_FILE * SAFETY_FACTOR;

/** No visible console window is legitimate; the margin is for terminals the owner opens by hand during a run. */
export const MAX_NEW_CONSOLE_WINDOWS = 3;

export const SUITE_LIMITS: GuardLimits = { maxNewConsoleWindows: MAX_NEW_CONSOLE_WINDOWS, maxLiveStarted: TEST_CONCURRENCY * PEAK_LIVE_PER_FILE };
