# Agent Factory: agent adapters, runner, checks, routing

Binding: [architecture.md](architecture.md). Facts: [audit.md](audit.md). Workflow side: [temporal.md](temporal.md).
Spec sections are quoted as "spec 6.1" and so on. Anything not backed by the audit is marked "to be checked". "Call"
marks a design choice made here, open to veto.

## AgentAdapter: operations by meaning (spec 6.1)

An adapter lives on the worker (machine), never on the server. It is the only code that knows a provider. Every
operation takes an `executionId` created on the server; the adapter keeps its facts in
`~/.raf/factory/executions/<execution_id>/` (intent, launch id, started marker, output, exit, result).

| Operation | Meaning |
|---|---|
| `getCapabilities` | What the adapter declares (roles, tools, kinds of work, resume, cancel, usage numbers) joined with what `validateEnvironment` verified. A declared but unchecked capability is reported as unverified and is not used for routing. |
| `validateEnvironment` | Checks tool paths from machine settings, the account allowlist, model gates (spec 6.5 inputs), network to the provider, free disk. Returns a list of named checks with pass, fail or `unknown`. Side-effect free. |
| `start` | Writes the intent file first, then launches through the runner, returns the launch id. A second call with the same `executionId` never starts a second agent. The call carries the run's `role` (`implement`, `review`, `settle` or `plan`) and the `agentId` it runs as (machine contract 3); the role picks the run's own worktree and agent, so a review or settling run never reuses the implementer's. A worker on contract 2 stays supported and ignores the two fields. The chief engineer's runs (a local activity of the Control Worker, never the machine contract) have their own roles, `decide_right` and `decide_block`: what each must answer with differs from a task run's report (below, "The answer of each role"). |
| `attach` | Looks the run up and returns one of five outcomes of the architecture's recovery table: `collect`, `attach`, `died` (new attempt), `start`, `unclear` (BLOCKED `execution`, D16, handled first by the chief engineer). |
| `getStatus` | State (starting, running, exited, lost), usage so far, time of last output. Read only. |
| `streamOutput` | Output chunks from a byte offset, so a restart or a retry resumes and never repeats. |
| `cancel` | Idempotent. Stops the run by process identity (pid plus creation time), returns whether the end is confirmed; "not confirmed" keeps the task in CANCELLING until the machine confirms or the owner uses `force_close` (D21). The same kill by identity (the whole process tree of the `execution_id`) executes the `stop_run` order of the control component: a stop of one run, a stop of all runs of a project or of the factory, the end of a right held by a run's sandbox profile, and the critical reaction (one order for each live run of the agent; personnel.md, Critical). |
| `collectResult` | Reads the execution folder, validates the report schema (below), computes usage, returns the typed run outcome (machine contract 2 and 3: `collected`, `schemaFinding`, `died`, `limit` with the reset time, `question`, `unclear`, `review`, `settled`; temporal.md "Run outcome"; and `decision` for an engineer role, which never crosses the machine contract). |
| `cleanup` | Removes provider leftovers (temp, caches, supervisor job folder after upload). Never touches a worktree. |

**Rights at start (G7, G13-G17, D31, governance.md "Rights").** `start` receives a profile that the server computes from
the participant's role, its active `permission` records and its live grants; the adapter never decides a right. A Claude
run has one decision point: its own permission hook (`F/adapters/claude/permission-hook.ts`, named in the run's settings
file) allows outright only what the profile certainly covers, refuses outright what a guard refuses (the role's ceiling,
the directories, protected paths and texts, the network allowlist, Git remotes and configuration, a command it cannot
read completely; no grant lifts a guard), and asks `POST /rights/check` for every other call, with the run's own
`registry` token and run id, the same check and request exchange as an ordinary session's hook: `none` files a request
and waits for the answer until shortly before the hook's own limit, then answers "deny, request still waiting"; an
unreachable factory, a 5xx, an answer it cannot read and `call_owner` are denials (a factory run has no prompt). The
worker gets that token from `POST /runs/{execution_id}/registry-token` right before it starts the run, and the adapter
writes it to a file beside its own folder that only the hook reads: never into the agent's environment, the run record
or a folder the agent may read. So a grant of every width works in the run that asked for it: the check applies the
width and the run's worktree as the path bound. Codex has
no per-call hook, so its sandbox is a snapshot (the snapshot rule, governance.md, Rights): the profile holds only role
rights and grants that are not single-use and not narrower than the sandbox can express; a `once` record and any
narrower right never enter it, and such an action is done as a step of its own by the worker or the control component,
checked and consumed at that moment, or needs a new attempt of the same participant, which keeps its grants. A right is
never expressed wider than what it says: a grant of every width enters the profile as the request's own call
(`{ tool_input }`, rights/run-profile.ts); even a `tool` width of a file tool is not the bare tool, because it covers a
path only inside the run's worktree and never a secret or a write-configuration path (`.env`, `.vscode`), which no Claude
rule can say. An adapter drops, with its reason, every right whose conditions it cannot express
(a call's whole input, a command allowlist, any condition but a Claude `commands` prefix list); such a call is covered call
by call by the server's check (governance.md "The width of a grant"), never by a rule for the whole tool. The adapter
stores the rights the profile was built from on the run (`task_runs.profile_rights`). A right of a running Codex job
cannot be taken back by a message: when a grant, record, regulation version, role assignment or the agent's standing ends
a right that the profile holds, the control component kills that run by its identity (`stop_run`, database.md, Where a
right can live) in the same transaction, and the next attempt starts with the profile of that moment, a suspended agent
with none. A suspension stops every live run of the agent, whatever its configuration.

Factory runs (`claude -p`) have no interactive prompt: when the registry or the rights check cannot be reached, the hook
denies the action instead of asking the owner. The fail-open prompt of an ordinary session and the meaning of the owner's
press on it are in governance.md, Ordinary sessions.

What an adapter cannot do (fixed limits of the providers, from the audit):

| Adapter | Cannot do |
|---|---|
| Claude (`claude -p`, stream JSON, fixed session id, inside `raf exec`) | Pause a running turn; survive the 50-run limit of `raf exec` (the runner copies the result into the execution folder at once and the run record is not relied on after that); cancel is `raf exec stop` with 5 s grace, then kill of the job (Windows kill-on-close). Exact usage fields of the result event: to be checked (audit task S3). |
| Codex (supervisor, job folder `~/.claude/codex-jobs/`) | Ask the rights check per call: there is no per-call hook, so a running Codex job never consults the server, and a grant of the chief engineer (always a call, `{ tool_input }`, of any width) is dropped from its sandbox profile and cannot be used by any Codex run; a Codex agent also has no way to file a right request during the run. The sandbox mode is the whole of its rights, fixed at start (the snapshot rule). Report usage as a stable schema (events are unversioned); detect a usage limit before it hits (detection is reactive, status `limit`); `cancel` safely without pid-and-creation-time identity (this is added); the launcher's own restarts and orphan limit must be switched off, the factory owns attempts. Statuses mapped: done, question, blocked, malformed, cancelled, orphaned, limit. |
| OpenAI API | Run tools in a worktree (only text and file outputs through our code); resume a lost request: an unanswered request is recorded as `unclear`, its retry counts against the budget. Streaming of partial output is an option of the call, not a given. |
| ComfyUI (HTTP and WebSocket: queue, watch, cancel, fetch) | Edit code or files in a worktree; cancel a node that is already inside a long GPU kernel before it ends; give a model-specific quality verdict. |
| LM Studio | The audit confirms the `lms` command line only. Chat endpoint, model loading and unloading by API, token usage, cancel of a request: to be checked. Until then the adapter is marked `experimental` and routing never selects it (call; it is lifted when the interface is checked, phase 5). |

## Environment checks

Run by `validateEnvironment` at worker registration, at every machine heartbeat summary, and before each `start`.
Checks are named and stored with the machine record. Minimal set per adapter:
- Claude: executable path, `raf exec` available, logged-in account is in the allowlist, requested model is allowed by
  the profile.
- Codex: executable and supervisor path, `codex-jobs` folder writable, account and model gates.
- OpenAI: key present in the machine secret store, endpoint reachable, model in the allowed list, monthly budget left.
- ComfyUI: per preset, the workflow file's sha256, the node classes and model files its graph needs, a writable output
  folder, a ComfyUI version the adapter relies on (see "ComfyUI" below).
- LM Studio: `lms` found, `lms` can list models; the rest to be checked.
- Common: Git version, free disk above `disk.minFreeGb`, project repository path exists, clock offset against the server
  below `clock.maxSkew`.
A failed check marks that capability unavailable on that machine; it never stops other adapters.

## The runner (`factory/runner/`)

Started by `raf exec`; it is the process that outlives the worker (scenarios A and B).
1. Writes the started marker (execution id, pid, creation time, time of start) before anything else. The marker and the
   exit file, not the run record of `raf exec` (which keeps only 50 runs), are what proves `died` against `unclear`
   after a long outage.
2. Starts the agent with the command in the intent file; the command is built by the adapter, never by the runner.
3. Streams stdout and stderr into `output` (append-only, offset-addressable) and keeps a last-output time.
4. Enforces the time limit (`run.maxSeconds` from the settings snapshot, spec 17): at the limit it stops the agent,
   then writes the exit file with reason `timeout`.
5. On normal end writes `exit` (code, reason, time) then, if present, `result` from the agent's own report.
6. Honours a stop request file from `cancel`; a missing exit file with a dead process is how `died` is recognised.
The runner never talks to the server and holds no credentials of the project.

## Report schema (spec 10.1) and checks

The agent's final report is one JSON document validated by `collectResult`:
`actions`, `changedFiles`, `commits` (hash, subject), `testResults` (each: check id, command, exit code, status
`passed|failed|not_run`, log reference), `artifacts` (kind, path or URL, hash), `problems`, `uncheckedScenarios`,
`requirementDeviations`, `finalStatus` (`done|partial|failed`). Rules:
- A report that claims `passed` for a check with no stored run is a schema finding, not a result (spec: reporting a test
  that did not run is forbidden). The stored automated-check record wins over the agent's text.
- A missing field or an unknown `finalStatus` is a schema finding returned as `collectResult` data; the workflow turns
  it into REWORK_REQUIRED (one round) or BLOCKED.
- Changed files and commits are recomputed from Git by the worker, not trusted from the report; a difference is stored
  as `deviation`.

### The answer of each role

What a run's final message must be is stated once per role, in `factory/contracts/role-answers.ts`, and the role list is
`factory/contracts/run-roles.ts`. The shape of the answer was once promised in three independent places (the role's
prompt, the adapter's task file, the outcome parser) and they drifted: the chief engineer was asked for a decision by its
prompt and for a planner's report by the task file, and ended in a schema finding that no instruction could have prevented.
Now:

| Role | Run by | The final message | Outcome |
|---|---|---|---|
| `implement` | a worker (machine contract) | the report of spec 10.1 (`finalStatus`, `testResults`, ...), and `findingAnswers` in a rework | `collected` |
| `plan` | a worker | the same report fields and `proposals`, at least one child task | `collected` |
| `review` | a worker | `verdict` and `findings` | `review` |
| `settle` | a worker | one `outcomes` entry per disputed finding | `settled` |
| `generate` | a worker | `text`, the generated text whole (empty for files only), the `artifacts` it made, `problems` and `finalStatus` | `collected` (the text in `report.generatedText`) |
| `decide_right` | the Control Worker (loop step `AskChiefEngineer`) | one decision object: `grant` with `clause_id`, `refuse`, or `call_owner`, with a `reason` | `decision` |
| `decide_block` | the Control Worker (loop step `AnswerBlock`) | one object: a `choice` of the block's kind or an `answer` text, a `reason`, `clause_ids`, an `operation` when the answer would do a dangerous one | `decision` |

- **One schema per role.** The task file the agent reads ("How to finish", the same text in the Claude and the Codex adapter)
  is generated from that schema (`answerInstructions`: the shape with each field's type, limits, description and whether it
  is optional, then the rules about content the shape cannot say). The outcome parser of both adapters
  (`fromFinalMessage`) reads the final message with the same schema. A field changes in one place or not at all. A role's own
  prompt (the chief engineer's two prompts) states no shape; it points to "How to finish".
- **A role that cannot ask** (the engineer has no tools to open an inquiry) is not shown the `question` shape, and a
  question object is no answer of its role. The other roles may end with the `question` object instead of their answer.
- **The engineer's roles never cross the machine contract.** `StartAgentExecution` names the five machine roles; the engineer
  runs through the adapter from the Control Worker. Their outcome `decision` carries the object the schema accepted; the
  activity then applies its own checks (rights/chief-engineer.ts, rights/blocks.ts), which are code, not the model's say.
  The database needs no new value: the engineer's run row is already `chief_engineer` (`task_runs.role`).
- **Finding the object (exact rule).** The answer is the JSON object of the last message: the last fenced block (```json or a
  bare fence) that parses to an object, else the whole message when it is one object, else the text from the first `{` to the
  last `}`. Text around the object is ignored; an array, a bare value, or two unfenced objects are no answer. Nothing about the
  content is loosened by this: the object is then validated in full, and an unknown field, a missing field or an empty
  required string is a schema finding that names the field.
- **Drift check.** `tests/role-answers.test.ts` holds golden answers and field lists of every role, written by hand: it fails
  when an instruction, a task file of either adapter, a prompt or the parser says something the contract does not (and its
  own mutation check proves it fails). It also replays the real final messages of the first live run through the parsers.
- **Adding a role.** Add it to `run-roles.ts`, give it a row in `ROLE_ANSWERS` and an outcome in `adapters/claude/outcome.ts`
  (the type check requires both), and a golden entry in the test.

Automated checks (`RunAutomatedChecks`) run on the worker, by the workflow's decision, with commands from the project
profile, not from the agent. For each: command, working directory, exit code, duration, log (kept as a file, large
ones as a reference), status. A mandatory check that cannot run (tool missing, timeout) is `not_run` with the reason;
agents first repair its cause, and if it still cannot run the task is BLOCKED `check_environment` with the reason (D26),
handled first by the chief engineer (an owner's credential, such as a login, makes it the owner's).
It is never counted as passed and never goes to the owner as complete. Graphics tasks: automatic checks cover format, size, count and naming only;
visual quality and story conformance are never recorded as automatically confirmed, they need the reviewer or the owner.

## Usage metrics per adapter

Stored per execution: `provider`, `model`, `startedAt`, `endedAt`, `wallSeconds`, tokens in and out where given,
`costEstimate` with its price-table version, `outputs`, and `source` (`reported` or `estimated`).
In `task_runs.usage_metrics` the result maps to keys: tokens in to `tokens_in`, tokens out to `tokens_out`,
`costEstimate` to `cost_estimate` (a number in the currency of the policy's `max_cost`; kept only for a priced agent), and
the wall time to `wall_seconds`. An adapter that does not report a number leaves its key out; the run is then unmeasured
for budgets (database.md, `CreateChildTasks`; temporal.md "Run budgets"), never zero.
`CollectResults` carries the adapter's figures to the server in the `usage` field of every outcome of a run the adapter
looked at (contract `RunUsage`); until a provider's output format is verified in a live run, the worker labels every figure
`estimated`, whatever the adapter reports. A run that never started has no `usage`.
- Claude: wall time and token counts from the result event of the stream (field names to be checked in S3); cost is an
  estimate from the price table setting.
- Codex: wall time from `state.json`; tokens from the events where present (unversioned, to be checked); cost estimate.
  Limit state is recorded when `limit` is returned, with the reset time if the output carries it. The recording is the
  `RecordRun` of that run: one UPDATE merges `gateBlocked: true` and `gateResetAt` (now plus the output's wait) into
  `agents.configuration`, so other keys survive and a later reset time is never shortened by an earlier one. An output with
  no reset time gets `gateResetAt` = now + `limit.maxWait`, so no gate stays set forever. Routing treats the gate as
  cleared once `gateResetAt` is in the past (the clock is an input); nothing rewrites the row at the reset. The owner can
  clear it earlier by removing the two keys.
- OpenAI: the `usage` object of each response, recorded as reported figures; cost from the price-table setting; a lost
  request (sent marker, no answer) is counted at the worst case, which is the allowance the run was given (see "The
  API-model adapter core"). The worker still labels every figure `estimated` in `RunUsage` until the live lane.
- ComfyUI: GPU seconds (queue start to end), wait time in the GPU queue, count and size of outputs, model names.
- LM Studio: wall time only; tokens and loaded-model data to be checked.
Budgets (spec 17: token, cost, time limits) are compared in `SelectAgent` before a start and in `MonitorExecution` on
every status read; exceeding stops the run, pauses the task and notifies the owner once (the owner's decision, temporal.md
"Run budgets"). `RecordRun` stores the usage of every run in `task_runs.usage_metrics`: `tokens_in`, `tokens_out` and
`wall_seconds` as reported, `cost_estimate` only for a priced agent (one whose `capabilities.cost` is a number); a figure the
adapter did not report stays out of the row and is unknown for the budget, never zero. A subscription agent has no price:
no cost is stored or shown for it, no token or cost budget applies to it, and only its wall time (`run.maxSeconds`) and
number of runs (`attempt.max`) bound it.

## The API-model adapter core (`factory/adapters/api-model/`, `factory/adapters/openai/`)

A model reached over HTTP (OpenAI now; LM Studio reuses the core) is one more `AgentAdapter`, with the nine operations and
no tools channel. The core holds everything the providers share; a provider module is a thin file with only what differs:
endpoint and paths, auth (a credential NAME), the usage parsing, the price table, the error mapping.

- Roles: `plan`, `review`, `generate`. `implement` (and `settle`, or any other) is refused in `start` with
  `PermissionDenied` before anything is written or launched: layer 2 of the role ceiling, behind the routing filter.
- Prompt and answer: the prompt is `StartInput.prompt`; the answer is the role's schema, asked for and read through the same
  `answerInstructions` / `fromFinalMessage` as the Claude and Codex adapters. The model's answer is data only: a report that
  claims changed files, commits, artifacts or checks it ran is a `schemaFinding`; nothing it names is ever opened as a path.
- Review input: the diff is made by our code (`worker/review-diff.ts`) in the detached review worktree, through the hardened
  read-only Git layer (no external diff, no text conversion, the config guard), against the base ref named in the prompt
  section "Base ref (data)". Over `maxDiffBytes` it is refused as `BadInput`, never cut.
- Secrets: the outgoing text (task, diff) is scanned with `lib/secret-scan.ts`; a hit refuses the start with `BadInput` that
  names the pattern, and nothing is masked or sent. `api-call` scans the request file again just before sending.
- The call: `start` writes `api-model/request.json` (URL, body, the credential's NAME, never a header with it) into the
  execution folder and launches the small `api-call` program through the runner (`raf exec`), so the request survives a
  restart of the worker and ends at `run.maxSeconds`. `api-call` reads the key from the credential store by name for this one
  call (a rotated key is used by the next call, no restart), never follows a redirect, and leaves
  `api-response.json`. A refusal before the request leaves `api-failure.json`.
- Never sent twice: `api-call` creates `api-sent.json` exclusively and flushes it just before the request. A run with no
  marker and no answer is `died` and safe to retry (a new execution id). A run with a marker and no answer is `unclear`:
  the request may have been served; it is not sent again by itself and costs the worst case. A refused connection
  (ECONNREFUSED, ENOTFOUND, EAI_AGAIN) is proof that nothing was sent: `died`, nothing spent.
- Pre-flight in `start`: the model must have a row in the price table (none: `EnvironmentFailed`, an unknown price is never
  zero); the estimated input (bytes / `bytesPerToken`) must fit the model's window (else `BadInput`); the worst case, the
  input plus the largest answer at the table's prices, must fit the allowance passed in `StartInput.allowance` (else
  `BudgetExceeded`, an invalid kind). The answer limit sent to the provider (`max_completion_tokens`) is derived from the
  allowance (tighter of the tokens and the cost left) and the model's own cap, never a constant, and an answer must have at
  least `minOutputTokens`. The workflow supplies the allowance in the optional `budget` of `StartAgentExecution`; without it
  the model's own cap is the limit.
- Price table: config data in the machine settings (`openai.prices`), every row with its `source` and the table with a
  `version` that goes to `usage.priceTableVersion`. The code holds no model name and no price.

| What the provider answers | Outcome | Spend |
|---|---|---|
| 2xx with a valid answer | the role's report | the response's `usage`, reported |
| 2xx, no usage | the report | the worst case |
| 2xx, outside the schema, cut at the limit, empty, a refusal | `schemaFinding` | as the usage says, else the worst case |
| 429 with `Retry-After` or reset headers | `limit` with `waitSeconds` (the later wait; none given: `rateLimitWaitSeconds`) | none |
| 429 with `insufficient_quota` | `limit`, `waitSeconds` null | none |
| 401, 403, 404 | `died`, `EnvironmentFailed` (retried) | none |
| 400 context too long, other 400, 422 | `died`, `BadInput` | none |
| 5xx, 408, 409, any other status | `died`, a retried kind | unknown, no figure invented |
| sent marker, no answer | `unclear` | the worst case |
| no marker, no answer | `died` | none |

The status codes and error codes of OpenAI in this table are the documented ones and are UNVERIFIED until the live lane has
run them. Limits of this stage: the worker's `RunUsage.source` stays the literal `estimated`; the launcher needs the
`claude.rigPath` of the machine settings (the same `raf` as the other adapters); a `random_token` false positive in a diff
refuses a review, which is the safe direction.

## Routing inputs (spec 6.5)

`SelectAgent` has two stages and stores the whole decision (inputs, filters, ranking, chosen agent, reason) with the
event.
1. Hard filters: the task's required capability is present and verified; the adapter is available on an online machine
   (the agent's `adapter_type`, which is its provider's name, is in the `adapters` list that the machine's registration
   sends: one entry for each adapter that answered `getCapabilities`);
   the platform fits (OS, tools); permissions of the profile allow the agent, tools and network; project limits
   (concurrent tasks, per-agent tasks, the agent's declared cost against `max_cost`, and the budget left from the actual spend of
   a priced agent: filter `run_budget`; the part of it that live priced runs of the same task tree reserve is not left: filter
   `run_budget_reserved`, a wait; temporal.md "Run budgets") are not exceeded; the account and model gates pass; for review, the
   agent is in the task's `allowedAgents` when the owner restricted it (`allow_agent`); for review, the provider differs
   from the providers of the implementer runs (D20, spec 9.1). Every capacity limit (concurrent tasks of the project, tasks
   of one agent in the project, the agent's own concurrency, the machine's concurrency) is enforced by a claim, not by a
   read: `SelectAgent` takes the routing lock, reads the places other tasks hold, decides and writes its own claim in one
   transaction, so at most `limit` tasks hold a place and a free place always goes to one of the competitors (database.md
   "Capacity claims"). An adapter rule of the same kind, "one job at a time on a machine" (Codex: the login file is not
   shared by concurrent jobs, enforced in `start`), is a limit of the machine to routing: an adapter type listed in
   `F/adapters/machine-exclusive.ts` holds one claim for each machine, so a second Codex task is not routed to a machine
   that holds a Codex job (filter `adapter_exclusive`); it goes to another machine, or waits for one like any task with no
   eligible agent. A start that is not routed (the reviewer, planner or settler of a task) can still meet the live job: the
   adapter refuses it with the `Busy` code, a retried kind, so the task waits in its state and the start is repeated, never
   failed.
2. Ranking among the eligible by: owner preference for the project (`routing_rules`), then estimated cost, then current
   load of the machine and queue; past outcomes break a tie (call: preference is the owner's word, cost is what the
   owner pays, load only orders equals).
No eligible agent: the task stays ASSIGNED with the list of failed filters and one notice to the chief engineer (to the
owner only when no enabled agent of any provider can run, or when the fix is the owner's: a cost, a login). The handler
answers with `allow_agent` or fixes the cause; a review with no other provider waits for one (D20).

## Worktrees

- One task owns one worktree and one branch; reuse for a new attempt and for rework; a child task gets its own. The reuse is
  the worker's: `PrepareWorkspace` of a later implementer run of the task finds the worktree the ledger holds for the task
  branch and returns it (its baseline is taken again, so the run's changes are what that run did); only the first run makes
  the worktree, because a branch is checked out in one worktree only.
- The implementer's result is a commit on the task branch before anyone reads it: when an implementer run is collected, the
  worker commits what the agent left uncommitted (only the paths Git reports as changed, the factory's own paths
  `.tmp/` and `.claude/settings.local.json` excluded; author `Agent Factory`, no hooks, no signing), behind the same Git gate
  as every Git call (temporal.md: the head differs from `baseCommit` when the work is committed). An agent that committed
  everything itself gets no extra commit. The review reads this commit and the publication pushes it.
- Content an agent writes never configures or steers a later run (security.md T52). Three rules, each in code:
  - **Launch.** Every Claude run, whatever its role, is started with `--setting-sources user`: it loads the owner's user
    settings (their global hooks run in every factory run by design, architecture.md) and the file of `--settings` that holds
    the factory's permission hook, and never `<worktree>/.claude/settings.json` or `settings.local.json`. Checked with a real
    `claude -p`: without the flag a project hook runs beside the factory's; with it only the user's and the factory's do. The
    `env` block that Rig's `project-tmp` hook writes into `settings.local.json` is not loaded then; Bash still gets `TEMP` through
    the hook's `CLAUDE_ENV_FILE`. Not verified (no call left in the check): whether a project `CLAUDE.md` is still read with
    `user` only; the collect rule below holds either way.
  - **Protected paths.** `.git`, `.claude`, `.codex`, `.raf` and `.agent-rig` anywhere in a path, and the files `CLAUDE.md`,
    `CLAUDE.local.md`, `AGENTS.md` and `.mcp.json` anywhere in a tree, are not authored by an agent (`lib/protected-paths.ts`).
    The Claude permission hook applies this one list to every write channel: Edit, Write and NotebookEdit, shell redirects, `tee`,
    `cp`, `mv`, `rm` and the other programs that write their arguments, the Git subcommands that write the tree, and `cd` (a
    directory change of the command line is followed, one that cannot be resolved is refused). CollectResults of an implementer run
    is the backstop for what the hook cannot see (a script an allowed program runs): a protected path that differs from the
    task's recorded base commit, committed by the agent or left uncommitted, commits nothing and ends the run as a `schemaFinding`
    that names the paths; nothing is dropped, reverted or deleted by the worker, and the next collect finds the same paths again
    until they are gone. The factory's own `.claude/settings.local.json` and `.tmp/` stay excluded as before. The task's brief
    lifts the rule only through a right `change_protected_path` (target: a repository-relative path or folder) in its rights;
    it is on the owner's list (security.md).
  - **Facts the factory decides with come from its records.** The Codex adapter's private-repository check reads the addresses
    from the worker's record of the task's repository (`repositories[]` of the machine settings: the repository URL the server
    named and the remotes the worker pushes to), found by the repository URL of the worktree's ledger entry that `start` passes
    in. It never runs Git in the worktree: a remote an agent removed or renamed there changes nothing. No record, or no URL
    given, is `unknown`, and `unknown` refuses like `public`.
- A read-only role (`review`, `settle`) has its own worktree (temporal.md "Runs, their roles and their ids"): `PrepareWorkspace`
  makes it detached, with no branch, at the commit the workflow names in `baseRef` (the implementer's head, read with
  `InspectWorkspace`; a full commit id, never a name). It shares nothing with the implementer's worktree, so a review or a
  settling run, whose agent is read-only, cannot disturb the work or hold its branch. The worktree is recorded with the run
  (`RecordRun` workspace) and is removed by the retention cleanup like any other; a detached worktree with edits is kept
  (`UnpublishedWork`). The settling run reads what the review read; it writes nothing, so it needs no branch either.
- A worktree an agent works in is never under a system temp root (TEMP, TMP, TMPDIR, `%LOCALAPPDATA%\Temp`, the OS temp
  directory). Factory agents are ordinary Rig sessions and load the owner's global hooks, and one of them
  (system-temp-guard) refuses every write under system temp, so an agent there could write nothing. The work root
  (`worktreesRoot` of `worker.json`) is checked at worker start and each worktree in PrepareWorkspace, after realpath and,
  on Windows, case folding; a path under a temp root is refused with an error naming both paths. The live measurement
  harness keeps its repository and worktrees in `<out>/work`, never in os.tmpdir().
- Before each start the worker records a baseline: HEAD, branch, `git status --porcelain`, and the list of untracked
  files. After the run it records the same and the diff; changes are what differs from the baseline.
- Rig's `project-tmp` hook (SessionStart) changes the worktree in two places: it creates `<project>/.tmp/` and writes
  `.claude/settings.local.json` (env block with TEMP, TMP, TMPDIR). It appends both paths to Git's `info/exclude`, not to
  `.gitignore`, so they are untracked but hidden from `git status`, and in a linked worktree the exclude file is the
  shared one of the repository. It also deletes entries of `.tmp/` older than three days. Consequences: both paths are
  excluded from "changes of the agent" and from commits; a project `.gitignore` is never edited by the factory; nothing
  valuable is kept in `.tmp/`; results are copied into the execution folder, not left in `.tmp/`; the baseline records
  whether the two paths existed before the run.
- `PrepareWorkspace` is all or nothing. It makes the directory, the identity record, Git's registration of the worktree, the
  branch and the recorded base in steps, and when a step fails (an antivirus scanner holding a file during checkout, a locked
  config) it takes back everything that attempt made: the worktree is removed with force, the registration dropped, the branch
  deleted, the records restored to what they held. Otherwise the retry finds the half-made worktree without its recorded base and
  is refused as a different one (`WorktreeMismatch`, never retried), and a transient failure becomes permanent. This is the one
  exception to the rule below, and it is bound to what the same call made: only a worktree inside the worktrees root, and a
  branch only at the commit the call created it at and only while no worktree has it checked out (`runRollbackGit`); a branch
  that existed before the call, or has moved, is never touched.
- A failed subprocess's message carries the end of its output, never the beginning (`lib/process-output.ts`): Git prints its
  progress ("Updating files: 43%") first and the error last.
- Never `reset --hard`, never delete a branch, never force-push. `CleanupWorkspace` refuses if the worktree has unpublished
  commits or uncommitted changes and says which; such a worktree is never removed, by no command (owner decision, 1 Dec).
- Push and pull request creation run on the machine by the owner's decision, after the remote branch and request are
  looked up by key (spec 5.5, `external`). The push goes through the hardened Git, which reads no repository config for a
  remote call (security.md T18); the pull request of a GitHub remote is opened by the GitHub command line (`ghPath` in the
  machine settings) with the worker's own token for that one call, against the `target` of `PublishArtifacts`, with a text
  the worker wrote. A remote that is not on GitHub has no pull request the worker can open; the branch address is then the
  answer.

## GPU queue (D12)

- One queue per machine, `machine-<id>-gpu`, with one worker slot; ComfyUI and LM Studio jobs share it, so only one
  GPU job runs at a time on a machine.
- One `RunGpuJob` activity is one job from submit to fetched outputs, with a heartbeat carrying the generator's own job
  id. After a worker restart the retry first asks the generator's queue by that id: finished (collect), running (attach),
  absent (resubmit, see "ComfyUI" below). The job names a preset of the machine by id and its parameters (scalars, checked
  against the preset's whitelist), never a graph; it answers `succeeded`, `failed` or `died` with the outputs (name, sha256, size,
  mime, width, height, seed) and the usage (`gpuSeconds`, `waitSeconds`), contract version 5 (temporal.md).
- A task waiting for the GPU is ASSIGNED or VERIFYING with the reason "waiting for the GPU" and the queue position.
  A job that runs longer than its `maxSeconds` is cancelled in the generator, then the activity returns `died` with the reason.
  The limit counts from the moment the job starts to execute; the time it stood in the generator's queue behind other jobs is
  `waitSeconds`.
- Ordering is by task priority, then first come (call). Temporal task order cannot do that, so the slot is a row in
  `gpu_leases` (database.md): a task requests it, the grant goes to the open request with the highest priority and
  oldest request time, and `RunGpuJob` starts only with a grant. A running job is never preempted. A loaded LM Studio
  model counts as holding the slot: loading or unloading a model while a ComfyUI job holds it is not allowed, the adapter
  asks for the slot first.

## ComfyUI (generator; `adapters/comfyui/`, `worker/gpu.ts`)

ComfyUI is a generator, not an agent: it makes files from a preset of the machine and the parameters a task names. It is
a capability of the machine (`capabilities.providers.comfyui`, role `generator`) through the presets that passed their
checks, and `adapters` lists `comfyui` only when at least one did.

**Presets are facts of the machine** (`generators.comfyui` of `worker.json`): where ComfyUI is (`baseUrl`, loopback only: it has
no login), its output folder, the model roots, and per preset the `id`, the workflow file (ComfyUI's "Save (API format)") with
its `sha256`, the video memory it needs (`vramGb`, a fact for the owner and for routing; the worker never reads the GPU's
load), the whitelisted `params` (type and bounds of each, and where each goes in the graph: node id and input name), the
`seed` targets, the model files it needs and the most images one job may ask for. A task names only a preset id, its
parameters, and a count; never a graph, because a graph can hold custom nodes and custom nodes run arbitrary code. The
parameters are checked against the whitelist before anything is sent (a name outside it, a wrong type, a value outside its
bounds, a missing required one: `ValidationError`, not retried). The seed is not a parameter of the list: the job may give
`seed`, else it is derived from the execution id (a repeat of a job makes the same images, a new execution new ones); image
number `i` of a job uses seed + `i`.

**Availability.** A preset is available only when verified: its workflow file has the pinned sha256 and is an API-format
graph whose parameter targets exist, its model files are under a model root, the output folder is writable, and, while
ComfyUI answers, `/system_stats` reports a version at least `minVersion` (0.28.0, the one whose routes were read), `/object_info`
has every node class of the graph, and every choice input the graph sets (a model file name) is among what ComfyUI offers. A ComfyUI
that is not running is not a failure when the worker can start it (`launch`): its node classes are then checked at the first
job, right after the start and before anything is sent (a failure there is a retried machine error with the reason). A wrong
hash makes the preset unavailable and a job on it is refused before ComfyUI is asked.

**One job.** Image by image (the GPU holds one job of the factory at a time): the prompt id is a uuid v5 of the execution id, the
image's number and a resubmission number, so a repeat is the same prompt. ComfyUI does not refuse a repeated id, it queues it
again, so before sending the adapter asks `/history/{id}` and `/queue`: finished is collected, queued or running is attached
to, absent is sent. A prompt that vanishes from both while watched (ComfyUI restarted: its queue and history are in memory)
is sent again once. Heartbeats carry the `promptId`. The job is watched every `pollMs`; ComfyUI unreachable for longer than
`unreachableSeconds` is `died`. Output files of the output nodes (`type: output`, never previews) are fetched through
`/view`, their type and size read from the bytes (PNG and JPEG only), hashed, and kept in `<execution folder>/gpu/` with a
manifest written last. `UploadResults` sends each as an artifact of type `file` with the metadata `{name, mime, width, height,
seed, preset, workflowSha256}`; for such an execution the run comes from the server's brief, as it has no worktree.

**Cancel is by id.** A job is cancelled with `POST /api/jobs/{id}/cancel`, which cancels that one job whether it runs or
waits and does nothing for an id that is finished or unknown. The adapter has no call of `POST /interrupt` without an id: that
one stops whatever runs, which may be the owner's own job. The same cancel ends a job over its time limit (then `died`, with
the reason) and a job whose activity the server cancelled. A cancel ComfyUI does not confirm within `cancelSeconds` is a retried machine
error, never an answer, so the job is not repeated beside a still running one.

**Out of memory** (`OutOfMemoryError` in ComfyUI's own error) is the `resource` class (temporal.md "Retry classes"): the activity
fails with the retried `ResourceExhausted` and no answer is stored. The next call finds the first prompt's history entry,
and sends the next one (a new resubmission number). Every other ComfyUI error is an answer `failed` with ComfyUI's message, and a
repeat of the call returns it without sending again.

**On demand** (owner decision). When a job comes and ComfyUI does not answer, the worker starts it from `launch` (hidden
window, no shell, output to `<root>/worker/comfyui/comfyui.log`), records the process identity (pid and creation time) in
`<root>/worker/comfyui/process.json`, and waits at most `startTimeoutSeconds`; one that does not answer in time or ends while
starting is ended by its identity and the job waits as a retried machine error. After `idleSeconds` with no job of the factory
the worker stops that process, found by the recorded identity: never by image name, never a process it did not start, never a
pid that now belongs to another process (its record is dropped), and not while ComfyUI holds any job, the owner's included. A
ComfyUI the owner started has no record and is never stopped. A worker that restarts finds its own record and keeps the same rule.

## Retention of execution folders (D24)

An execution folder stays on the machine after upload until its retention period (`retention.executionSeconds`, no default,
counted from the end of the execution) has passed; then the retention sweep removes it (database.md "Retention"). The folder of
an execution that has not ended is never removed. The cleanup command (api.md) does not remove execution folders.

## Open, decided in its phase

| Question | What it changes for the owner | Phase |
|---|---|---|
| Network access of a profile (which hosts a profile may reach; default off) | What an agent can fetch and leak | 4 |
| Codex login: ChatGPT plan or API key. The documentation recommends the key for automation, keeps the plan login for trusted private automation and says one `auth.json` must not be shared by concurrent jobs or machines and not used for public repositories | What Codex runs cost, whether they may run in parallel, whether public repositories may use the plan | 4 |
| Claude subscription in unattended runs: `claude -p` and `claude setup-token` are documented for scripts, the consumer terms forbid automated access unless explicitly permitted, the help center says `claude -p` draws from the plan's limits; own scheduled runs, a server and several machines are not addressed; the edition for the EEA and Switzerland also bars commercial or business use, other editions were not read | Whether Claude runs stay on the subscription or need an API key | 4 |

Sources and quotes: [provider-terms.md](../reports/provider-terms.md). Whatever is chosen, the adapters start only the unmodified `claude`
and `codex` programs with the owner's own login or key, and never read, store or pass on a login of either.

Spec 6.1 lists `getStatus` and `streamOutput` as adapter operations, while the architecture has the worker read the
execution folder through activities. Both are kept; `getStatus` is derived from the folder, not from the provider.
