// The wait limit of the permission hook of a Claude run: the hook's own `timeout` in the run's settings document
// (adapters/claude/launch.ts), in seconds. The registry token of a run (`POST /runs/{execution_id}/registry-token`) lives that long
// beyond the run's own time limit, so a hook that is still waiting for an answer when the run ends can finish its call.
export const RUN_HOOK_TIMEOUT_SECONDS = 60;
