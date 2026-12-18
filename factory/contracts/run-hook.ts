// The wait limit of the permission hook of a Claude run: the hook's own `timeout` in the run's settings document
// (adapters/claude/launch.ts), in seconds. The registry token of a run (`POST /runs/{execution_id}/registry-token`) lives that long
// beyond the run's own time limit as a backstop for a run whose end was never recorded; a run that ended closes its token at once (migration 0021).
// The hook's own deadline is derived from this number too (adapters/claude/registry-check.ts WAIT_MARGIN_MS).
export const RUN_HOOK_TIMEOUT_SECONDS = 60;
