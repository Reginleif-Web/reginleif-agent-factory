# Agent Factory security

Design, nothing is built. [architecture.md](architecture.md) is binding (D1 to D34 are its decisions; "call" marks a choice made in these documents, open to veto); the Decision Registry and
the regulation are in [governance.md](governance.md); facts about Rig and
the hub are in [audit.md](audit.md); tests are in [testing.md](testing.md). This file states weakness classes and defences,
never steps to exploit the existing hub.

"Enforced in": **code** (a program refuses), **config** (a deployment setting or certificate refuses), **prompt** (agent
text only; never counted as a defence). A threat with only prompt text is listed as undefended.

## Assets

| Asset | Why it matters |
|---|---|
| Owner decisions (accept, reject, budget, permissions) | they gate every outward effect |
| Task requirements and revisions | agents act on them |
| Repositories, worktrees, unpublished commits | the work product |
| Credentials: tokens, certificates, database passwords, agent logins, Git remote credentials, API keys | spend money, publish, decide |
| Release of the worker and runner | code that holds all credentials |
| Policy files (profiles, allowlists, roles) | define what agents may do |
| Backups, logs, artifacts | may hold code and leaked secrets |
| Physical equipment, people and surroundings near a robot, hardware limits, qualifications (D34) | a wrong command can injure, destroy or leak what a camera saw |

## Actors and trust borders

| Zone | Trusted for | Not trusted for |
|---|---|---|
| Server: API, Control Worker, PostgreSQL, Temporal | decisions, state, audit | exposure to a network without TLS and client auth |
| PC: local worker, runner, adapters | executing activities, holding its own credentials | deciding anything; reaching PostgreSQL |
| Hub (on the PC, loopback, no authentication today) and the Telegram client (relay role) | carrying owner buttons if the fork adds per-client keys | any request reaching it from a local process (class: unauthenticated local service) |
| Agents (Claude, Codex, OpenAI, tools) | producing a report | everything else: they read untrusted text, so their output is untrusted |
| Client (Android, Windows; D33) | owner views and presses through the API, with a device session | any text or markup from tasks, logs, agent output or chat messages; a secret, a database or Temporal account |
| Robot: runtime, controller, independent safety circuit (D34, [robotics.md](robotics.md)) | executing a command it has checked itself, and stopping on its own circuit | deciding a right, a qualification or a limit; being reachable from the internet; trusting a command for its form alone |
| Compute for robots (a local or remote machine running a model or a simulator) | proposing an action | driving a motor, a pin, a driver or a relay; a shell on the robot |
| Repositories | content | their hooks, configuration and instructions (class: repository-controlled execution) |
| Generated files (rules, settings, policy written by Rig or Factory) | being regenerated | being edited by an agent in a task |
| Temporal UI | diagnostics for the owner | being published |

Borders that carry authentication: client to API (device session, see Roles), worker to API and Temporal (a certificate the CA
issued and did not revoke, plus token; the proxy checks the certificate and the method), relay to API (token with role relay),
API to PostgreSQL (own account).
Borders that do not: the Control Worker to Temporal and the owner's tools to Temporal, which use plaintext on loopback
(127.0.0.1:7233) with no credential (D6). Temporal has no authorizer, and the Temporal UI (127.0.0.1:8233, profile `ui`) has no
login. Both are published on loopback only, so any process of the same Windows user reaches them: it can start, signal or
terminate a workflow, complete an activity and read every history, whatever the proxy allows a worker. This is covered by D13
(and D4), not by a control (T8).
There is no border between an agent and the Windows user who runs it (D4, D13).

## Threats

| # | Threat (class) | Defence | Enforced in | Proof |
|---|---|---|---|---|
| T1 | Anyone reaching the Temporal frontend (no authorizer by default) | from another machine: only the proxy is reachable (mTLS, a client certificate required, and only one the CA issued and did not revoke is let in), and Temporal's own port is published on loopback only, never on another address. From a process of the same Windows user: nothing; loopback Temporal and the UI carry no credential (D13, T8) | config | `deploy-ports` (nothing is published beyond loopback), S6 |
| T2 | The worker's credentials start a workflow or send an Update | separate certificates and a proxy with a method allowlist: the worker may poll, heartbeat and complete activities; workflow-task polling and completion stay off the list (without it they were accepted in the trial). Holds for a connection through the proxy only; a process on the loopback port is T8 | config | S6 |
| T3 | Forged decision: sent as a Temporal message, or as the answer to the workflow's own read of it | the Update carries only a decision id; the workflow reads the decision from PostgreSQL in a local activity (D28), so the read is never in a queue, and checks actor, revision and single use | code | `wf-forged-update`, `control-no-queue`, S6 |
| T4 | Forged or replayed API call | token hash, role check on every route, unique idempotency key, revision check | code | `api-authz-matrix`, F6 |
| T5 | An agent holding a deciding token | agent environment is built from an allowlist; no Temporal certificate is handed to it (Temporal on loopback needs none, so a process that dials 127.0.0.1:7233 is T8 and is not stopped here), no push credential, and no API token except one: the `registry` token, bound to one session or run, which can only search, open an inquiry, give a verdict, propose a draft, ask the rights check and file a right request; it decides nothing, activates nothing and gives itself no right | code | `env-allowlist`, `api-authz-matrix` |
| T6 | An agent pushes or publishes | push and publication done by the worker after an owner decision; profile denies Git remote operations; no credentials in the agent environment | code plus profile | S3. Not stopped: saved credentials of the same Windows user (T8) |
| T7 | An agent leaves its directory or uses a forbidden tool | permission mode, tool and directory lists (Claude), sandbox (Codex), worker checks of repository, directories, Git operations | profile plus code | S3, `path-escape` |
| T8 | A process of the same Windows user reads files, saved credentials, the hub key, the worker's credentials, or uses the loopback Temporal frontend and UI, which have no credential (D6) | none in version one (D13); untrusted repositories must not run | undefended | none possible on one user |
| T9 | Local process speaks to the unauthenticated hub endpoints | fork adds a per-client key, a button press is checked against allowed users and works once | code in the fork | `hub-key`, `hub-once`. The unmodified hub stays open; a local process of the same user is T8 |
| T10 | Replayed or forged Telegram button | the relay submits a decision only with the hub's press id and a Telegram user mapped to an owner (`owners.telegram_user_id`); each `press_id` works once (unique in `task_decisions`); expiry on an injected clock | code | `button-replay`, `relay-press-once` |
| T11 | One stray press does something dangerous | second press in the same channel, a `confirmations` row issued by the API (see Dangerous operations, D23) | code | `second-confirm` |
| T12 | Secret leaks into PostgreSQL, events, logs, artifacts, `state.json` | redaction of every known secret value at the worker and the API; a canary secret test over every sink. The call of a rights request (a tool call of the permission hook: a command line, a file's text) is stored and shown only in its rights mask (`F/rights/redact.ts`: the same pattern list, but only the secret token is replaced, never a metacharacter, a space, a quote, a brace or a line break, so every command of the call stays visible), so the request, the grant copied from it, the audit rows of both, the answers of the API and the chief engineer's prompt hold no secret; no decision reads the masked form: the check, the danger rule, the owner's list and the width read the raw call in memory, and an exact grant is matched by the keyed HMAC-SHA256 digest of the raw call (`F/rights/call-key.ts`, key derived from `af_api`; never a bare hash), so a call that masks like a granted one is not that call (governance.md "A secret in a call") | code | `secret-canary` (also over the rights request path: `tool-grants`). Unknown secrets typed by an agent are not recognised |
| T13 | Prompt injection through task text, repository files or tool results | no defence in the model. Limited by T5, T6, T7 and owner acceptance; "do not" lines in prompts are not counted | prompt only | none for the injection itself |
| T14 | An agent changes policy, hooks, rules or its own profile | policy files live outside worktrees; collecting a result refuses a diff touching policy paths unless the owner confirms; two known Rig-written files are told apart | code | `policy-diff` |
| T15 | The running release is replaced from inside a task | worker runs from an installed release (D11); installing is an owner action; the worker checks release checksums at start and refuses on mismatch | code | `release-checksum`. A same-user write to the release directory is T8 |
| T16 | Path traversal, links and junctions out of a worktree | real-path resolution against the allowlist before use | code | `path-escape` |
| T17 | Injection through client data: SQL, markup or a link in a message, a forged message that looks like a command or an approval (D33) | parameterised queries only; a message that does not parse is plain text, links and markup inert until pressed, never a command or an approval; the client makes no request to a provider or a model; no cookie, so no request forgery by a browser | code | `sql-param`, `client-no-model`, `client-contract` |
| T18 | Repository-controlled execution (hooks, filters, config) when the worker runs Git | worker runs Git with hooks and external filters disabled and its own configuration; what an agent can write in the shared Git configuration or in attributes cannot make it run a program (paragraph "Agent-writable Git configuration" after the table) | code | `git-hardening` |
| T19 | Foreign process killed or attached by a recycled pid | identity is pid plus creation time everywhere, including the Codex launcher (D3 change) | code | `identity-recycle` |
| T20 | Duplicate external effect | idempotency key per effect, target checked first, unclear state asks the owner (D16) | code | F13, F6 |
| T21 | Runaway spend or time | budget and time limits held by the runner and the workflow; the owner raises them | code | F12, S4 |
| T22 | Supply chain: floating images, unpinned dependencies | image digests and lockfiles; a check refuses `latest` | config plus code | `pin-check` |
| T23 | Database or UI reachable from outside | only loopback or internal network binding | config | `deploy-ports` |
| T24 | Backup exposes secrets | backups encrypted; key stored apart from the backup. Off-host copy needs a server | config | open until a server exists |
| T25 | Device session theft, or reaching the API from outside the home network (D6, D33) | cleartext on loopback only; the API process never leaves loopback (it refuses a non-loopback bind): the TLS proxy (the PC's own certificate, pinned by the device) is what is published, on an address that defaults to loopback and is changed by the owner's switch, home network first, outside only by another switch; the device secret is in the system key storage, never in the build, cache, log or stream, and a session is revoked alone, at once | config plus code | `client-no-secret`, `client-approval`, `deploy-ports`; outside access open until a server exists |
| T26 | A worker certificate takes another machine's activity and answers it with a forged result (the method allowlist does not see queue names; accepted in the S6 trial) | one machine only: the API refuses a second one until a gateway that binds a certificate to its own queues is in place (D28). The proxy does not do that binding and is not meant to: it decides by identity and method, and the queue name is in the message body, which Envoy's rule does not read. With one machine every issued identity belongs to that machine, so the binding adds nothing now; with a second machine each certificate could poll the other's queue (residual risk, closed only by the gateway) | code | `second-machine-refused`; the gateway gets its own proof before it is switched on |
| T27 | A record is used as a permission: similar text, a `decision` record or a search result makes the check let something through (G7, D31) | a right comes only from a `permission` record matched exactly (action, target, arguments, project); a refusal (guard or deny rule) wins and no record overrides it; similar text, a `decision` record, an unreadable call, a consumed `once` record and the search give nothing; a draft in conflict with the list of guards is refused activation, also for the owner (`guard_conflict`) | code | `permission-by-record`, `registry-authority` |
| T28 | A forged press creates a wrong project record, or tries to make a permission (same Windows user, T8, D13) | the press names a poll the hub registered before sending, never text of its own, and is checked like a relay decision (T10: press id, mapped Telegram user, once); the category an agent gave is not trusted; only an offered option pressed in Telegram becomes active (G8); a `permission` record is made only by the owner's button, never by a poll press (the database refuses another source); every dangerous operation keeps its second press, with a record or a grant (D23); the result of a press is listed with its source | code; the forgery itself is undefended (T8) | `registry-capture`, `permission-second-press` |
| T29 | Prompt injection through text in records: a record steers a later agent | only what the owner pressed or confirmed by the button binds (a poll's question, options and pressed option word for word; a draft's shown text); fields the owner was not shown (summary, tags) serve the search and never bind; a precedent is advice; a verdict `applies` cites a record, it does not copy its text into a command | code plus prompt | `registry-capture`, `registry-authority`. Injection into the agent's reading stays T13 |
| T30 | An agent changes the regulation | the `registry` role may only propose a draft version; activation needs the owner and two presses (D23); the rules on changing the regulation are guards in code, not clauses | code | `regulation-change` |
| T31 | The chief engineer is talked into a grant by the request text | the chief engineer is a fresh run with no tools and the text is data; code checks every `grant`: an active clause covering the action, off the owner's list, no wider than the width the engineer chose (`exact`, `command` or `tool`; a dangerous call is stored `exact` whatever the model said, and no wide grant covers one, governance.md "The width of a grant"), not for its own run; otherwise the code records `refuse`; only a request on the owner's list is a `code` `call_owner`, and an owner's grant after it stands on the owner's own act, not on a clause; an empty regulation grants nothing; a repeat of a refused request gets the same refusal | code | `chief-engineer` |
| T32 | A grant outlives its task, or passes to a participant it was not given to | a grant belongs to one participant of one task; it passes to that participant's next attempt and ends with the task (in an ordinary session, with the session), by the owner's revocation or by a critical suspension of the agent (`ended_by = 'critical'`); a restore never revives an ended grant; a run ending ends nothing; the search never finds a grant. A right can live in six places (a role, a grant, a `permission` record, an API token, a live session, a Codex sandbox profile), and the suspension closes each: the gate refuses at step 1, the grants and the token end, the run is killed by its identity | code | `grant-ends`, `rights-suspended` |
| T33 | An agent gives itself a right (a role, a `permission` record, a grant) | a role is given only by the chief engineer and its contents change only with the regulation (two presses, D23); a record is activated only by the owner's button; a grant is written only by the code that checked an answer of the chief engineer, never by the `registry` token | code | `role-rights`, `permission-by-record` |
| T34 | The check or the chief engineer is down, or the hook is made to wait | the hook never allows silently: an unavailable chief engineer means the request waits (no prompt, nobody else answers, and the unavailability itself is not reported to the owner; the client shows the wait; the one exception is a critical security or data-loss event from a list in code, personnel.md Hierarchy, which notifies the owner whatever the hierarchy says); the usual prompt appears only on `call_owner` or, in an ordinary session, when the registry itself is off or unreachable (fail-open, G1; the owner's press on that native prompt is the owner's own act, never a grant); a Factory run (`claude -p`) has no such prompt and is denied when the registry is unreachable; a refusal denies with the reason | code | `permission-by-record`, `chief-engineer` |
| T35 | A command is wrapped (a script, a shell inside a shell) to slip past an exact match | matching is by the call as the agent made it, exact; a call the check cannot read matches nothing and goes to the request path; a record for the wrapper gives nothing for what it runs | code | `permission-by-record` |
| T36 | Score manipulation, or an agent writes its own facts (D32) | facts come only from checks, reviews and runs the server recorded, never from an agent's report or its token; a fact has one event key, so a repeat adds nothing; below the minimum facts the result is "not enough data", not a score; the assessment is computed by code from the facts ([personnel.md](personnel.md)) | code | `personnel-facts`, `personnel-score` |
| T37 | A measure removes rights without evidence | a measure needs evidence, an author other than the accused and, for a limit, a term; every level, 1 and 2 included, needs an independent check tied to the incident; in `observe` levels 3 to 6 are only proposals; a measure is restored by a record, not by editing it | code | `personnel-decision`, `personnel-effect` |
| T38 | Protected conduct is punished (a question, an honest report of a failure, a refusal the regulation requires) | the list of protected conduct is in code and the database refuses an incident that cites it (`protected_conduct`); the attempt is audited | code | `personnel-protected` |
| T39 | The critical reaction is used to stop a run falsely, or leaves a right open | the reaction (stop the run, close the rights, notify the owner) is a list of events in code, works in every mode and exists since phase 4, the first phase in which an agent holds a right; an event on the list needs a recorded fact with its key, never a claim; the control component writes the suspension, the ended grants, the revoked tokens, the audit row and the stop order in one transaction, and a right a running process cannot be deprived of (the Codex sandbox) is closed by killing the run by its identity; the owner is notified; a restore is a recorded act of the chief engineer, or of the owner when the chief engineer is the subject, never of the suspended agent | code | `personnel-safety`, `rights-suspended` |
| T40 | The chief engineer is assessed or removed by itself, or its replacement is forced | the chief engineer is assessed by an independent evaluator of another provider, which cannot read drafts of, change or stop its own assessment; a measure on the chief engineer is the owner's; replacement runs only under a procedure the owner approved beforehand, otherwise the owner decides | code | `personnel-chief` |
| T41 | A press is replayed, changed or sent from another place: an offline queue, a revoked device, another channel (D23, D33) | a press is bound by hash to operation and parameters in a `confirmations` row; a changed parameter, a used or expired one, a revoked device session or another channel is refused (`confirmation_invalid`); a dangerous press is never sent from an offline queue; every mutation carries an idempotency key; audit records device and session | code | `client-approval`, `client-retry`, `second-confirm` |
| T42 | A third-party tool's own prompt (Claude Code, Codex) is shown or answered as a client approval, or a poll is answered twice (D33) | tool permission prompts are never displayed or answered in the client and the hub does not send their text to the API: the API records only that the session waits for a permission answer (a state, no text), and the client shows "answer in Telegram or at the terminal"; a message cannot become a prompt, text that merely looks like one is ordinary text without controls; no route answers one and the list of served and not served prompts is in code; only the hooks of governance.md Rights answer them; each poll kind has one arbiter: the hub for an ordinary session (the client's answer is a request row sent with an idempotency key and retried until the hub confirms; the API never decides it), the API for a Factory decision (`task_decisions`); the first answer the arbiter takes wins and a late one is refused (`poll_closed`) | code | `client-foreign-prompt`, `client-sessions`, `poll-arbiter` |
| T43 | The factory cannot be stopped when the client, Temporal or a model is down, or a stop is forged (D33) | stop-all is served by the API and a button on the PC without the client, Temporal or a model; it ends runs and closes rights; it is a dangerous operation (two presses) and audited | code | `client-stop` |
| T44 | A forged, replayed or late command reaches a robot (D34) | the robot's runtime checks authenticity, freshness, sequence and lease number of every command against the signed lease package it holds (its limits only lower than the runtime's own) and moves only as robotics.md Table 1 says: a signed answer to its own challenge, aged on its own monotonic clock from the issue of the challenge, so a delayed, duplicated or replayed answer cannot extend authority; the package and every answer are signed over the boot nonce and the lease number; a used `command_id` runs nothing; a command carries exactly one of a qualification or an admission, and the largest command lifetime is a setting below the lease expiry; a device has its own identity, TLS and minimal rights and is revoked alone; a physical operation is never retried (the real state is observed first, a new action gets a new `command_id`); the one restart rule of Table 1 applies, and a lost memory adds the chief engineer's recorded re-enrolment | code on the robot and the API | `robot-command`, `robot-lease`, `robot-unknown` |
| T45 | Two controllers drive one platform, or an old agent keeps control after a change (D34) | at most one active controlling lease per platform, enforced by a partial unique index and again by the runtime; a new lease only when Table 1 shows every lease `none` or `ended` (a confirmed `rep(h)` or the bound `B` passed); a change of agent is safe stop, handover, the end requested, checked new assignment; watching needs no lease | code | `robot-lease` |
| T46 | A model or an agent pushes a safety limit, a qualification or a gate (D34) | gates 4 and 5 (runtime limits, safety circuit) live on the robot and nobody makes them from software; a limit is changed only by the owner with two presses and a written record, never by a task, a token of an agent or a grant; a qualification is bound to platform, configuration, controller version, calibration, control software, agent model, zone and skill, and its steps are Table 2 (a review of an independent run and provider, D20, with its hash); the package limits of a lease are only lower than the runtime's own; presence and attendance are two reasons, each answered by an interlock, a start press, a policy or the owner's D23 confirmation (robotics.md "People in the zone, and attendance"), and a confirmation of uncertainty is never proof of attendance | code on the robot and the API | `robot-five-gates`, `robot-qualification`, `robot-safety` |
| T47 | Physical injection: text, a QR code, a sign, a sound or a screen seen by the robot becomes an instruction (D34) | what a sensor reads is data about the world, never a command, a right or a limit; the only way to an action is a task with a command checked by the five gates; the model has no path to GPIO, PWM, motor drivers, relays or a shell on the robot (the interfaces are RobotAdapter, SensorAdapter, ActuatorAdapter, SafetyStatusProvider only) | code | `robot-injection` |
| T48 | A camera or microphone is used beyond the task, or its recording leaks (D34) | a sensor is read only under a lease for a task; recordings and video are kept in their own store, not in the application PostgreSQL, with a stated retention; no sensor of a robot is shown or kept for another purpose | code plus config | `robot-privacy` |
| T49 | A robot controller is reachable from the internet, or a device identity is stolen (D34) | controllers are never served outside the private network, with no port published (a non-loopback bind stays the owner's two presses, D6, T25); a device certificate is revoked alone and at once, and the gateway's challenge answers to that robot stop with it; a robot in `quarantine` takes no lease | config plus code | `robot-lease`, `deploy-ports` |
| T50 | A stale map, a stale state or a lost link is treated as the real world (D34) | the state shown and used is what the robot last confirmed, with its time; older than its freshness setting it is `unknown`; `unknown` blocks every physical task (`physical_unknown`) until the motionless diagnostic of Table 1 and the chief engineer's release; a stop pressed in the client is a request, the confirmed state comes from the robot; a lost link is an unanswered challenge, which ends authority on the robot itself | code | `robot-unknown`, `robot-stop-view` |
| T51 | Evidence is edited or invented to qualify a skill, a first physical test runs without a bound permission, or the owner is drowned in physical approvals (D34) | experiments and evidence are immutable (a trigger and grants); every record that rests on a review, qualification, stage exit, admission, policy or confirmation is written step by step as Table 2 says, each step by one actor, none usable before its final state; a change of the plan or limits after the review voids it; the first physical test of an unqualified skill needs an admission (robotics.md); a stage opens only on an independent confirmed exit of its own evidence that rests on the standing exit of the previous stage; the load on the owner is measured | code | `robot-evidence`, `robot-owner-load`, `robot-no-regression` |
| T52 | Content an agent controls configures or steers a later run or a decision of the factory: a `.claude/settings.json` hook, a `CLAUDE.md` or `AGENTS.md` aimed at the reviewer, a remote removed from the worktree so that a public repository reads as private, a free-text answer of the chief engineer that approves a dangerous operation | one rule, three places. (1) Launch: every Claude run loads only the owner's user settings and the factory's own file (`--setting-sources user`), never the settings of the worktree. (2) The protected paths (Git internals, `.claude/`, `.codex/`, `.raf/`, `.agent-rig/`, instruction files `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` and `.mcp.json`; `lib/protected-paths.ts`) are refused by every write channel of the permission hook (Edit, Write, NotebookEdit, shell redirects, `tee`, `cp`, `mv`, `rm` and the other writing programs, Git subcommands that write the tree) and, as the backstop, by CollectResults: a change to one of them since the task's base commit, committed or not, commits nothing and ends the run as a schema finding that names the paths. Only a `change_protected_path` right of the task's brief lifts it, for the path it names. (3) What the factory decides with comes from its own records: the Codex visibility check reads the addresses of the repository from the worker's record of the task's repository, never from the worktree's Git; the chief engineer's answer to a block that goes to the agent as free text is read by code (`rights/blocks.ts`), and a text or a block that names a dangerous operation is the owner's whatever the model put in `operation` | code | `adapters-claude-launch`, `adapters-claude-protected`, `worker-git-protected`, `worker-collect-protected`, `adapters-codex-rules`, `blocks-free-text` |
| T53 | A refusal of authority leaves no trace: another run's registry token on the rights routes, a request in another run's name, a revoked or ended-run token, an agent's token on an owner route, an unknown or missing credential | the server writes one `denied` audit row for every `401` and `403` of every route from its one refusal path (`api/denial-audit.ts`, api.md "Audit"): principal (never the token text), route, target, reason, kind of credential presented; the audit repository refuses a secret in `details`. A new route gets it without code. An unauthenticated flood is limited only by the failed-authentication rate limit | code | `denial-audit` |

**Agent-authored configuration (T52).** An agent that is allowed to write files in its worktree can write what a later run reads as its own configuration: Claude loads `<worktree>/.claude/settings.json` and `settings.local.json` (hooks run as commands) and `CLAUDE.md`, and Codex reads `AGENTS.md`. The rework run of the task, the review and the settling run at its commit, and every reader of the pull request would then be steered by the author of the change. Checked with a real `claude -p`: with `--settings` alone a hook of `<cwd>/.claude/settings.json` runs beside the one of the file; with `--setting-sources user` it does not, and the file given with `--settings` and the owner's user hooks still do (the owner's global hooks load in every factory run by design). The `env` block of `settings.local.json` that Rig's `project-tmp` hook writes is therefore not loaded in a factory run; the Bash tool still gets `TEMP` from the hook's `CLAUDE_ENV_FILE`, and the runner sets the environment of the process itself. The permission hook states its own limit (it sees the call, not the program): a script an allowed program runs can write a protected file, so the collect step is what makes the class closed. Collect compares with the task's recorded base commit, not with the run's baseline, so a planted file that an earlier run left or that a refused collect kept in the worktree is found again by every later collect; nothing is dropped or reverted by the worker. The brief allows a protected path only through a right `change_protected_path` (action and target, a repository-relative path or folder) that only the owner can put in the task's profile (it is on the owner's list below, so the chief engineer never grants it).

**Agent-writable Git configuration (T18).** An agent's worktree shares the repository's `.git/config` and may carry `config.worktree`, `.gitattributes` and `.git/info/attributes`; the worker later runs Git there with its own environment, which holds the push credential. Any key that names a program (filters, `diff.*.textconv`, `core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, `credential.helper`, `url.*.insteadOf`, `alias.*`, `gpg.*.program`, `include.path` and the rest) would run it with those rights. A list of `-c` overrides cannot cover that class, so one guard runs before every worker Git call (`assertConfigSafe`): it reads the effective repository-local and worktree configuration with its origin and refuses, with a non-retryable `UnsafeGitConfig` that names the key, every key that is not on a short allowlist of what the factory itself writes (plain core settings, user name and email, the base-commit marker and upstream of a task branch, a configured remote's URL and default fetch refspec); includes are refused, and a `.git` pointer or `commondir` redirected to another repository is refused by comparing the common directory with the registered repository. Attributes are neutralised (no system attribute file, `core.attributesFile` off) and are inert anyway because no driver key can survive the allowlist. Push, `ls-remote` and the credential lookup use the URL the worker was configured with for that remote, never the repository's own `remote.*.url`; an unconfigured target is refused. The guard is checked at each invocation, so on its own it leaves a gap: the configuration, the hooks folder and the attributes of `.git` belong to every worktree of the repository, and an agent that is alive in task A's worktree can rewrite them between the check and a Git call made for task B (a repository-level call such as the `worktree add` of PrepareWorkspace, or a call in B's own worktree; the gate of `worker/git-gate.ts` ends only the runs of the worktree it is given). Waiting until no agent of the repository is alive would let no task of it start or finish while another runs, so the invocation closes the gap instead. Every Git child of the worker carries the command-line settings of every key that runs a program, the last scope Git reads (hooks folder, file-system monitor, pager, editors, askpass, SSH command, signing; `lib/git-inert.ts`), reads its attributes from an empty tree (`GIT_ATTR_SOURCE`, so a driver an agent named in a worktree's `.gitattributes` is never selected), and every `diff` of the worker passes `--no-ext-diff --no-textconv`; an alias never shadows a built-in command. A call that reaches a remote (`push`, `ls-remote`) is the one that carries the credential, and it never runs in the repository: it runs in a shell repository that only the worker writes (`<factory root>/worker/git-seal`: fixed config, no hooks, the repository's objects as alternates, the commit pushed by its id), so no `url.*.insteadOf`, `http.*`, helper, `remote.*` or SSH key of the repository can steer it, whenever it was written; `runGit` refuses those subcommands. The credential is in the environment of that one child only. Test: `tests/worker-git-race.test.ts` rewrites the configuration after the guard has passed, with a control that plain Git runs the program. Residual limit: a driver named in `.git/info/attributes` together with a `filter.*` key written after the guard would run with the worker's rights and without the credential (no command-line setting can name a driver an agent chose); `.git` of the registered repository lies outside every agent's writable roots, and the allowlist guard refuses both at every call that does not race. Git older than 2.40 ignores the attribute pin.

## Roles and rights

| Role | May | May not |
|---|---|---|
| owner | decide (accept, request changes, reject, pause, resume, cancel, force-close, resolve a block, allow an agent, priority), edit requirements, budgets and allowlists, create and rotate tokens, install a release, confirm dangerous operations | nothing is blocked; dangerous ones need the second press |
| worker (a machine) | poll activity queues, heartbeat, upload results and logs, read tasks assigned to it | decide, start workflows, send Updates, poll workflow tasks, reach PostgreSQL, read other machines' data through the API. Temporal does not hold it to its own queues (T26) |
| device (the client, one session per device, D33) | read like a reader and the owner's client routes: answer a decision or a conversation poll (channel `client`), send a conversation message, read the event stream, stop-all (two presses) | create, rotate or revoke a token, add a device (the PC only), change a role, hold the role of an agent, reach PostgreSQL or Temporal; a device is revoked alone |
| hub (the owner's hub fork, second output) | record conversation messages, polls and states, each once by session and key; arbitrate the polls of ordinary sessions and write the result of a client's poll answer request (`POST /hub/poll-answers/{id}/result`, the only route that sets those columns) | read, answer a poll of a Factory decision, decide anything |
| relay (the Telegram client) | read like a reader, acknowledge notices, submit a decision or record a poll press with a hub press id and a Telegram user mapped to an owner, each press id once | act for an unmapped user; reuse a press id; hold any other right |
| reader | read tasks, history, status | read secrets or raw agent logs flagged sensitive; any change |
| Control Worker (internal service identity) | start workflows, send Updates for recorded decisions, run server steps as local activities | accept anything by itself |
| registry (an agent's token, bound to one session or run, T5) | search the registry, open an inquiry, give a verdict, propose a draft | activate, revoke or supersede a record, change the regulation, record a press, read anything else through the API |
| chief engineer (a fresh Claude run with no tools, never the owner, G14) | give a participant its role; answer a right request with `grant` (with a clause), `refuse` or `call_owner` | change what a role contains (the regulation does); grant without a clause, wider than the width it chose, a dangerous call wider than exact, on the owner's list or for its own run (code refuses it, stores `exact`, or calls the owner for the owner's list); decide anything else; hold a token |
| evaluator (a fresh run of another provider, no tools, D32) | read the facts of the chief engineer and write its assessment | read drafts of, change or stop its own assessment; decide a measure; hold a token |
| permission through the check and requests (the `registry` token) | ask the rights check and file a right request for its own run or session | give itself a right, read other runs' requests, activate a `permission` record or revoke a grant |
| robot (`B`, D34; not the client's device session) | report state, receipts, safety events and telemetry artifacts; fetch and acknowledge the commands of its active lease (never an expired, recalled or other-lease one), confirm the end of a lease | create or end a lease or an assignment, qualify a skill, change its own configuration or limits, read another robot's data, read a secret, start a task, call any route but its own report and command routes (api.md, Robotics); the independent stop and the hardware limits do not depend on it at all |
| agent | nothing else against the API | holds a token of any role except `registry`; reach a robot route, a lease, a qualification, a limit or a motor |

Temporal roles follow this table (T2). The owner's tools, Temporal admin and the UI sit on the loopback of the server
(`127.0.0.1`, ports 7233 and 8233, no credential), so any process of the same Windows user can reach them; this is
accepted under D13/D4 and is not a control (T8). Workers do not use these ports: they reach Temporal only through the
proxy, with the few calls its allowlist gives them.

## Secrets and rotation

| Secret | Where it lives | Rotation |
|---|---|---|
| API tokens | hash in PostgreSQL; plain value shown once | owner creates a new token, old one revoked; two valid at once during a short overlap. An owner who lost the token gets a new one from `raf factory owner token` on the server (proof: the server mark and the API's own database account, as for `machine add`; the second press of this operation is typing the owner's name on the server, the owner's decision of 1 Dec: it shows the tokens it will revoke, a wrong name or no terminal changes nothing, and no flag skips it): every live token of the owner is revoked in the same transaction that issues the new one, shown once, with an audit row and an owner notice |
| Join code of a machine (owner's decision of 1 Dec) | sha-256 in `workers`; the code is printed once by `raf factory machine add` and reaches the new machine on standard input, never in an argument, environment, file or log | none: valid for one hour and good once; a new code replaces it. A worker token issued by a join is stored only in the machine's credential store |
| Worker certificate and key | Windows credential storage on the PC, restricted files on the server | issue a new one for a new id with `--replaces worker-1` naming the old id (the old id leaves the allowlist in the same write) and restart the worker (see Revoking a worker certificate below) |
| Temporal CA and server certificates | server files, restricted rights | planned reissue before expiry; the expiry date is checked by diagnose |
| PostgreSQL passwords (two accounts) | server secret files, never in Compose text | change on the server, restart the two consumers |
| Hub per-client key | PC, restricted file | regenerate, restart hub and client |
| Agent logins and API keys | the agent's own store, or the OpenAI key in the credential store | owner replaces; usage keys are scoped to a budget where the provider allows |
| Git remote credentials | held by the worker only | owner replaces; never in an agent environment |
| Backup key | apart from the backups | rotate with a fresh backup |

Never in PostgreSQL, events, logs or `state.json`. Proof: `secret-canary`, and `rotation-old-refused` (after rotation the
old token is refused; after a revoke and a proxy start the revoked certificate is refused, the new ones work). A leak is
handled by revoking first, then rotating.

### The model API key

The OpenAI key is the credential `openai-key` in the machine's credential store, never a setting. The settings and the request
file name it; they never hold it. The `api-call` program reads it by name at the moment of the one request and holds it in
memory only: it is not in the environment of the runner or of any agent (the launch spec has an empty environment), not in
the launch spec, an event, a log line, an outcome, a check detail or any file of the execution folder. The error text of the
credential store is not copied anywhere. A provider that echoes the key in an error text has it cut out of the answer file
before the file is written, and the adapter masks and shortens the provider's text again before it reaches an outcome. The key
is in `knownSecretValues`, so an artifact that holds it is masked. What leaves the machine is scanned first: a secret pattern
in the task text or the diff of a review refuses the send (`BadInput`) and is never masked, because a masked secret still
tells the provider that one existed; `api-call` scans the request file again just before sending and refuses if the payload
holds the key's own value. No redirect is followed, so the key is sent to the configured endpoint only. A model with no
tools cannot write a path: its answer is data, and nothing it names is opened (`api-no-tools`).

### Revoking a worker certificate

There is no certificate revocation list and no Temporal authorizer. The proxy accepts a worker certificate only when it is
signed by the proxy's CA and its identity (`spiffe://agent-factory/worker/<id>`, one exact id per certificate) is in the
allowlist. `certs.ts` keeps a registry of the ids it issued (`workers.json`, in the CA directory) and writes the allowlist
(`workers.allow`) from it; the proxy reads the allowlist when it starts.

- Issuing registers the id; a certificate the CA signed outside `certs.ts` is refused by the rule, as is one of another CA.
- A credential grants only what its registration allows. The proxy cannot bind a certificate to its own queue, and a
  second machine is refused at registration (409 `queue_isolation_required`, D28, T26); so without a queue gateway
  `certs.ts` keeps at most one live id: issuing a second is refused, naming `revoke`, and writes nothing, and `allowlist`
  refuses a registry that holds two. `worker --replaces worker-1` (the old id) renews under a new id and revokes the old one in the
  same write. A queue gateway is declared in `workers.json` (`queueGateway`, set by `declareQueueGateway`; there is no
  command yet) and lifts the rule.
- `revoke --id <id>` removes the id from the allowlist and keeps it in the registry as revoked: that id is never issued
  again. It takes effect at the next proxy start (`docker compose up -d --force-recreate proxy`), which also drops the open
  connections; until then the running proxy still accepts the id.
- A certificate of an id that is still listed stays valid until it expires (90 days); a lost key of a listed id is cut
  off only by revoking the id, so each worker has its own id and its own certificate.
- Replacing the CA ends every certificate at once.
- The worker's key is written where `--out` says and never into the CA directory (which holds `ca.key` only).

## Permission profiles and what they do not stop

A profile is chosen by the owner per task and recorded in the decision. Claude: permission mode, tool list, directory
list. Codex: sandbox mode. It is computed from the role of the participant, the `permission` records and the live grants
(D31); for Codex only the sandbox is set, at job start, and there is no hook, so it is a snapshot (governance.md, Rights,
the snapshot rule): it holds no `once` record and no right narrower than the sandbox can express, the run stores the
rights it was built from, and the end of any of them stops that run by its identity. The worker adds its own checks on
repository, directories, Git operations and limits, and a profile never grants more than the task's approved scope.

They do not stop (version one, D4): reading files of the same Windows user; use of saved credentials; network access of a
tool the profile allows; a local process speaking to the hub; writing to a release directory the user owns; a model
following injected instructions inside its allowed tools. A profile is a limit, not a wall. Closing this needs a separate
Windows user or a container, which is not planned for version one.

## Residual risks

| Risk | Decision | Status |
|---|---|---|
| Same-user compromise (steals keys, accepts its own task through a stolen token) | D4, D13 | accepted, the loopback Temporal frontend and UI included (no credential, T8); untrusted repositories must not run |
| Forged results between machines (T26) | D28 | absent with one machine; the gateway is a condition of the second |
| Hub endpoints unauthenticated for the unmodified hub | D5 | fork fixes the Factory path only |
| Failure notices and buttons stop when the PC is off | D5, D6 | open until a second hub on a server |
| Decision recorded but not yet applied | D10 | by design; clients show the delivery state |
| Release directory writable by the same user | D11, D13 | detected at start, not prevented |
| Codex launcher survives a reboot looking alive | D3 | closed by the identity change; test T19 |
| Cleartext traffic until TLS exists | D6 | acceptable only on loopback (the Control Worker and the owner's tools reach Temporal on 127.0.0.1:7233 in plaintext); any other address takes TLS (T25) |
| A lost or stolen device holds a live session until it is revoked | D33 | the owner revokes it from the PC or another device; the secret is in the system key storage |
| Push through Google is an outside service | D33 | off until the owner orders it; Telegram and the open client deliver |
| Automatic acceptance | architecture, last section | off; turning it on is a dangerous operation |
| The question gate and the rights check fail open in an ordinary Claude session: a slow, down or unreachable registry leaves the usual prompt to the owner | G1 | by design; the owner is asked as today, and a press on that native prompt is the owner's own act, not a grant. A Factory run (`claude -p`) has no such prompt and is denied instead |
| A question in plain text at the end of a turn is not gated | G9 | stated limit; only the rule and the reflection check act |
| Codex has no permission hook: a record or grant cannot change what a running Codex job may do, and a Codex run cannot ask the rights check or file a right request per call, so a grant of the chief engineer (always a call) is never usable by a Codex run | D31 | stated limit; a record only chooses the sandbox at job start and a single-use or narrower right never enters it; the end of a right the profile holds, and a critical suspension (every live run of the agent), close it by killing the run by its identity |
| Until phase 4 there is no chief engineer: a request with no record shows the usual prompt | D31 | by design; the check and hook land in phase 2; the suspension gate and `POST /system/stop-all` exist from phase 2, and the critical reaction from phase 4 |
| The hook is installed at the PC by the owner; a session without it gets no rights check | D31 | stated limit; the usual prompt stays |

## Self-modification

- An agent working on Factory or Rig works in a worktree and a branch; it never touches the running release (D11).
- Tests run before any update; a failing result cannot reach AWAITING_APPROVAL.
- The previous release stays; rollback switches the pointer. Installing a release is an owner action and a dangerous
  operation; it never runs from a task.
- A change to policy, profiles, roles, allowlists, hooks or security text is refused by the worker's result collection
  (T14) until the owner confirms it twice. Prompt text does not count as the guard.
- An agent never edits Rig's generated rule files; a change to them is made in the rule sources by the owner.

## Dangerous operations and second confirmation

The API, not the client, requires it (D23): two presses in the same channel. The first press records a `confirmations`
row and the API issues a nonce bound to the actor, channel, operation, target and request hash; a second request
carrying it, within `confirm.windowSeconds` measured on an injected clock, is the second press; the row works once.
Telegram, the client and the command line all go through the same two calls, so no channel can skip the second step.
A second press in another channel is not accepted (call: the cheapest form that the owner chose, and no channel needs
the other to be reachable).

| Operation | Why |
|---|---|
| Merge into main, release, publication outside, a push that rewrites history (governance.md Rights) | outward and not undoable |
| ACCEPT of a task whose diff touches policy, hooks, rules or release code | changes the guard |
| Install, switch or roll back a Factory release | code that holds all credentials |
| Create, rotate or revoke an API token or certificate | changes who may decide |
| Add a device (a one-time code, made on the PC) | a new place that can press for the owner (D33) |
| Stop-all | ends every run and closes the rights in force; two presses, though it needs neither the client nor Temporal (D33) |
| Change a safety limit or a hardware circuit of a robot, or switch one off (D34) | the only guard against injury; two presses and a record, and the limit stays on the robot; no task, token or grant can do it |
| People present in the working zone of a robot (D34) | the owner's two-press confirmation (operation `robot_start`, reason `people_possible`; not one press), with a check of the applicable norms first; only a `fenced` zone with a closed, fresh interlock counts as without people; changing a zone's `access` is the owner's second press (robotics.md "People in the zone, and attendance", Table 2) |
| Release a robot from `quarantine` (D34) | a new hardware check and a new permission first; `quarantine` is the owner's, two presses (`owner_only` for the service). A release from `stopped`, `unknown` or `maintenance`, and after every restart, is the chief engineer's (Table 1), never the owner's and never refused for an unconfirmed state |
| A routine physical action of a qualified skill (D34) | not a dangerous operation: it needs no owner and no second press (robotics.md, Ordinary physical work needs no owner). The cases that do need the second press are the owner's list of robotics.md, Ordinary physical work. Actions on people, animals, dangerous tools, chemicals, hot surfaces and mains voltage are prohibited in the first implementation and refused, never offered for a press |
| Start an unattended print or another unattended physical process (D34) | nobody watches the result; a valid `unattended_policies` row for that equipment, room and material (Table 2) allows it, and a person's recorded start press shows attendance; with neither the start is refused (`unattended_policy_missing`) unless the owner's two-press confirmation of this start lists `no_unattended_policy` (it is not proof of attendance); thermal protection stays on; a finished print proves no fitness (robotics.md) |
| Switch on a non-loopback bind of the API | reach from outside; refused until TLS is configured, then the owner's switch (D6, T25) |
| Raise a budget or limit; change a profile to a wider one | spend and reach |
| Change directory, repository or machine allowlists | scope |
| Turn on automatic acceptance | removes the owner |
| Restore a backup or run a migration | state loss |
| Allow network or push in a profile | reach |
| Allow a run to change protected paths (agent policy folders, instruction files) | steers later runs (T52) |
| Activate or revoke a regulation version | changes what agents must do |
| REJECT, CANCEL and force-close of a task | closes a task for good (D7, D21, D23) |
| `personnel.mode` set to `enforce` | measures of levels 3 to 6 then take effect; a second press, and `calibration_missing` refuses it before calibration (D23, D32) |
| Appointing or removing the chief engineer, changing the replacement procedure | a second press; the procedure approved beforehand is the only way a replacement runs without the owner (D23, D32) |
| Emergency erase of the text of a history row or chronicle entry (history.md) | the only change to an immutable row and not undoable; the owner's alone, never granted to an agent or role, the chief engineer included; two presses (D23), only for `secret` or `personal_data` |
| The owner's part of publications and deletions of data, with a record or a grant | the second press stays (G7, D23); the split is in governance.md Rights (G15), what it does not name is the owner's |

The chief engineer never decides a row of this table, in a block, in an agent's question, in a right request or in a physical
decision (governance.md G15, G18): what asks for one goes to the owner with the two presses, in code (`rights/blocks.ts`,
`rights/chief-engineer.ts` read the same list), whatever an agent or the model says; a routine qualified physical action is
the one row that is not an operation of the owner's.

REJECT, CANCEL, force-close and the owner's part of publications and deletions always take two presses (D23). PAUSE takes one: it only stops new work and
RESUME undoes it (call).

## Open, decided in its phase

| Question | What it changes for the owner | Phase |
|---|---|---|
| Whether the `reader` role may see raw agent logs, or only reports | What a read-only view can leak | 2 (the API route) |
| Whether an agent may have network access in any profile in version one (affects T6 and T13) | Reach and leak risk of every run | 4 (profiles) |

## Honest limits

- The specification (15.1) says agents must not have unrestricted access to the operating system; D4 and D13 accept
  that, on one Windows user, they do. The design says so plainly instead of claiming a wall.
- The architecture says agents get no push credentials, but saved Git credentials of the same user stay readable (T8):
  "no push credential in the environment" is true, "an agent cannot push" holds only where S3 proves the profile and
  only until the credential store is opened.
- The specification asks for TLS and Temporal UI access control (15.3). TLS is the proxy of `deployment.md` ("TLS
  proxy"): mTLS for Temporal, server-only TLS for the API. The Temporal UI is published on loopback only and is not
  behind the proxy.
- The proxy sees method names and the certificate's identity, not task queue names (T26), so it cannot bind a certificate
  to a queue; with one machine (D28) that is not needed. It has no revocation list: a revoked id is dropped from the
  allowlist and refused from the next proxy start, an id still listed works until its certificate expires (90 days), and
  replacing the CA ends all of them (Revoking a worker certificate). The owner's tools and the Control Worker use the
  loopback Temporal port in plaintext and are not on the proxy's allowlist, so the allowlist never grants the owner anything
  and also never restricts a local process (T8). The proxy's own keys sit in the secrets
  directory with the same rights as the other secrets (Windows file rights only).
