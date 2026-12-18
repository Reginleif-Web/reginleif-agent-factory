# Internal chief engineer verification

New Factory runs read `chief-engineer.json` from the directory above the Factory root. A missing
file selects Claude. Unreadable or invalid data prevents a new run. The run directory records
the provider and model before execution. Checks covered both directions, recovery after restart,
a repeated start and collection with the original adapter. An old `spec.json` without a provider
record belongs to Claude. An invalid provider record prevents recovery.

Codex has a separate `chiefEngineerCodex` section in `worker.json` with absolute `codexPath`,
`rigPath` and `modelsCachePath`, and explicit `model` and `allowedModels`. The DB still requires
the shared `chiefEngineer.maxSeconds` setting. The checks left live databases and machine settings
untouched.

The native check used installed Codex CLI 0.172.0, model `gpt-6.2-sol` from the owner's existing
configuration and normal authentication. The isolated `--ignore-user-config` launch omitted user
tools. `--ephemeral` omitted conversation persistence. The model catalog and feature gates
removed shell, patch, REPL, search and other tools, including MCP, plugins, plans and user
questions. The sandbox was read-only. The launch requires a new audit for a different CLI
version or an unsupported catalog structure.

An invented native request asked to read a file, list its parent, browse and delegate. The model
returned a decision with no tool items. The strict `decide_right` parser accepted it. The CLI
warned about a missing PowerShell shell snapshot and default model metadata before exiting 0.
See [native log](chief-engineer-native.log).

- The two initial selection and corrupt-file tests failed before the fix:
  [red log](chief-engineer-failing.log).
- The 19 targeted tests for selection, recovery, restrictions and the strict schema passed:
  [focused log](chief-engineer-focused.log).
- The 38 existing role schema and wiring checks passed:
  [regression log](chief-engineer-regression.log).
- The Factory type check passed: [type-check log](chief-engineer-typecheck.log).

The explicit native probe is `factory/tests/chief-engineer-native-probe.ts`. It cleans the
temporary directory in `finally`. The standard suite does not start the paid probe. The probe
uses the real `decision-main.ts` and sends the prompt through stdin. Deterministic tests cover
the runner boundary, deadlines, idempotency and answer collection. The Factory service was
undeployed, so the probe did not exercise a live Control Worker. Its child processes exited and
it left no monitors running.

## Agent binding fix

Selecting Codex initially switched the adapter while availability and the run record still used
the old `chiefEngineer.agentId`. Claude's quota could therefore stop a selected Codex run. This
path did not record usage and the fix did not change financial accounting.

Startup and block-handler selection now resolve the same principal from
`chiefEngineer.claudeAgentId` or `chiefEngineer.codexAgentId`. The legacy assignment is allowed
only when the adapter matches. A bad explicit assignment cannot silently select another agent.
Quota, budget, worker availability and rights suspension checks remain in force. An existing
run retains its `task_runs.agent_id`. The provider and principal for a new run are taken from the
same snapshot.

The checks covered recovery of a run recorded before the provider pin and refusal of a
contradictory pin. A pin configuration error followed the existing adapter-error path, notified
the owner and made no model call.

- The original principal tests failed: [red log](chief-engineer-principal-red.log).
- The initial pin-notification test failed: [red log](chief-engineer-pin-notice-red.log).
- All 62 focused tests passed: [green log](chief-engineer-principal-green.log).
- The final type check passed: [type-check log](chief-engineer-principal-typecheck.log).

In the six-suite database run, `chief-engineer-adapter-notice.test.ts` verified actual delivery
with a disposable database. The suite passed 146 cases in 90.9 seconds with no failures or skips,
including block, Control Activity and registry cases with the real embedder and existing dataset.
A missing Codex configuration yielded `adapter_error`, notified the owner and left the row in
`starting` without a model call. See [final database log](../../reports/chief-engineer-final-db.log).
This run did not repeat the full Factory suite.

Codex was selected in the live installation. The restarted Hub received Telegram updates.
Factory remained undeployed.
