# Process hygiene: no stray windows, nothing left running

How code and tests start processes, so that a run opens no console window and leaves nothing behind. It covers Rig
(`src/`, `tests/`), the factory package (`factory/`) and the Python tools and tests.

## The defect it closes

A few hours of test runs on a Windows machine whose default terminal is Windows Terminal left about 520 console hosts
(`OpenConsole.exe -Embedding`) alive and loaded the system. Two causes, both measured:

1. A console program started by a process without a console (a detached runner, a harness that starts the suite
   detached) and without `CREATE_NO_WINDOW` gets a console of its own: a visible window, and with Windows Terminal a
   console host that stays. Node's test runner itself starts one process per test file this way, so the factory suite
   (188 files) opened a window per file when its caller had no console; single files such as `worker-git.test.ts` opened
   over a thousand consoles through unhidden `git` calls.
2. Processes a run starts can outlive their use: a test that fails before its cleanup, an aborted run.

## The mechanism

- **One spawn helper per language.** `src/hidden-process.ts` (Rig) and `factory/process-hygiene/hidden-process.ts`
  (factory, the same file byte for byte) wrap `spawn`, `spawnSync`, `execFile`, `execFileSync`; they force
  `windowsHide: true` (CREATE_NO_WINDOW) over whatever the caller passed. Python: `base/tools/process-spawn.py`
  (`popen`, `run`, `check_output`, loaded by path like `process-job.py`), run by `base/tools/run-py-tests.py`. The only start that stays visible by design is the launch of a user's session terminal
  (`spawnDetached(..., { windowsHide: false })` in `src/commands/session-run.ts`); every `spawnDetached` call states its choice.
- **Scan tests.** `tests/process-start-scan.test.ts` (Rig), `factory/tests/process-start-scan.test.ts` and the Python
  scan fail when a file imports `child_process`, calls `Bun.spawn`, writes a program text that starts processes without
  `windowsHide: true`, or (Python) calls `subprocess` / `os.spawn*` outside the helper.
- **Suite entry hides its console.** `npm test` in `factory/` runs `tests/run-suite.ts`, which starts Node's test
  runner through the helper: the runner and its file processes inherit a console without a window.
- **The run ledger.** While a guarded run is active, `RIG_PROCESS_LEDGER` names a file, and every start through the helper
  appends pid, owner and start time. A test file's process closes its own entries when it ends (an exit handler; for
  `bun test`, which runs all files in one process, an `afterAll` appended to each test file by the preload); the run closes
  all entries at its end or abort.
- **Closing is by pid, parent and creation time.** A ledger pid is closed only if the live process under it was created no
  later than the recorded start (plus the clock tolerance of the process table: 50 ms on Windows, 2 s elsewhere) and, while
  its owner is alive, is the owner's child; a pid the system reused is never touched. The tolerance stays far below how
  soon the system reuses a freed pid (Windows: 1.6 s at the soonest, measured), and the parent check makes the match exact
  while the owner lives: a bystander that got a recycled pid is never its child. A 2 s tolerance on Windows closed
  bystanders in a measured run (exit code 1, no message). Descendants are closed with it, children first. Never by image name.
- **The run guard.** Every 5 s (a flood measured about one window per 21 s) it reads the process table and aborts the run when
  more than 3 `OpenConsole.exe -Embedding` hosts appeared since the run began (zero are legitimate; 3 is margin for
  terminals the owner opens by hand), or more console hosts of the run's own processes than the live bound plus 3, or
  more live processes of the run than the live bound. The live bound is derived from the suite's concurrency and the
  measured peak per test file (constants and numbers in `factory/tests/suite-limits.ts`, `tests/process-guard-preload.ts`,
  and the Python runner). On abort it closes the ledger's processes and the run's subtree, runs the suite's cleanup,
  prints the newest offending command line and exits 1.

## Tests of the mechanism

Fake process tables cover the sweep (alive child closed, descendants children first, reused pid untouched, owner filter,
the guard's own process never closed) and the guard (each bound, at and above it). Two real-process tests: a child left
alive by a test file process is closed when that process ends; an aborted run closes what it started and exits 1. A
Windows behavioural test starts the product's detached path and asserts that no console window exists in its tree.
