# Chief engineer switching verification

The Telegram engineer and the internal Factory decision role share the selection in
`chief-engineer.json` in the active RAF data directory. The commands are `/raf engineer`,
`/raf engineer codex` and `/raf engineer claude`. The CLI accepts `raf engineer [claude|codex]`.

## Checks

- The repeated Hub suite passed 1426 tests with 8 existing video skips for missing ffmpeg or
  ffprobe. The type check passed. Log: `E:/Github/raf-hub/docs/reports/chief-engineer-hub-final.log`.
- The root CLI suite passed 1445 tests with one existing opt-in skip. Two cases failed because
  the new commands had no alias entries. After fixing the table, its rerun passed 6 tests and
  270 assertions. The type check passed. Logs: `reports/chief-engineer-root-suite.log` and
  `reports/chief-engineer-alias-tests.log`.
- The first complete Factory suite had 2419 passes, 1 failure, 1 cancellation and 1 skip.
  The end-to-end fixture lacked the external data directory setting. Log:
  `reports/chief-engineer-factory-suite.log`.
- The six affected suites reran against a disposable database and the real embedder with the
  existing external dataset. All 146 tests passed with no skips. They covered principal binding,
  blocks and owner notification on provider configuration errors. Log:
  `reports/chief-engineer-final-db.log`.
- The 62 focused internal-role tests and final Factory type check passed. See
  [internal chief engineer verification](chief-engineer-internal.md).
- The repaired fixture passed the full lifecycle: creation, planning, execution, disputed review,
  resolution, repeat review, approval and publication. It supplied settings from the existing
  test data directory and used its own CommonJS mode. The timeouts stayed the same. Log:
  `reports/chief-engineer-e2e-lifecycle-final.log`.

The defects were reproduced before the fixes. Mandatory security and recovery checks were run
with all tests enabled.

## Native connection and installation

The native Codex app-server verified owner authentication, response delivery and termination of
its own process tree. A second check used the service PATH without the open app's environment.
The logs are `E:/Github/raf-hub/docs/reports/chief-engineer-final-native.log` and
`chief-engineer-service-path.log` in the same directory.

The restricted internal role returned a decision without calling tools through the real
`decision-main.ts` and Codex CLI 0.172.0.

The active directory `C:/Users/Mikhail/.raf` selected Codex. The `telegram-hub` scheduled task
restarted from `E:/Github/raf-hub`. HTTP health returned success and the logs recorded Telegram
polling and reconnection of existing windows. Integration tests exercised delivery and
approvals. The live installation check did not impersonate an ordinary owner message.

Factory was undeployed in that environment. Executor and supervisor were stopped and the release
was absent. Starting the internal role requires the worker configuration and assignments in
[deployment.md](../agent-factory/deployment.md).
