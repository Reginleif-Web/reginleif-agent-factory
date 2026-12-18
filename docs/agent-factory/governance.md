# Agent Factory: governance and the Decision Registry

Design, nothing is built. Binding: [architecture.md](architecture.md). Tables: [database.md](database.md). Routes:
[api.md](api.md). Threats: [security.md](security.md). "Owner" marks the owner's decision, "call" a choice made here,
open to veto.

## Intent

Two parts. **Factory Governance** is the regulation: how agents must work, versioned, changed only by the owner. The
**Decision Registry** is the memory: decisions, exceptions, precedents and facts in PostgreSQL. An agent with a question
looks there first. It asks the owner only when no active record applies or the circumstances differ, and it records the
difference. A question already answered is a defect of the system.

Anti-goals: a permission from a similar text or from an agent's word; an agent that makes its own proposal binding; an owner's chat message that
switches off a security guard; a registry that stops ordinary work when it is down; old decisions that vanish.

## Decisions

| # | Decision | Source |
|---|---|---|
| G1 | The registry serves Factory agents and ordinary Claude and Codex sessions. Rig is the factory and the server parts are optional: without a configured server the hooks are silent (no output, exit 0, Claude Code's own permissions apply); with a configured but unreachable server an ordinary session asks the owner and a factory-launched agent gets deny. | Owner |
| G2 | An answer to a poll becomes an active record by itself, word for word, inside one project. Global rules, anything about security and everything from ordinary messages become active only by the owner's button. | Owner |
| G3 | Search by meaning uses a local embedding model; no text of a record leaves the PC. | Owner |
| G4 | The registry starts with drafts taken from the Factory documents and the projects' memories; the owner confirms them as one list. | Owner |
| G5 | The registry is built and working before Temporal is installed. | Owner |
| G6 | The regulation's text is written by the owner later; until then the regulation is empty and only the mechanism exists. | Owner |
| G7 | A permission is given by a record of the registry, in Factory and in ordinary sessions. Second presses stay. | Owner |
| G8 | A poll answer is recorded by itself only when an offered option was pressed in Telegram. Typed answers and answers in the terminal become drafts. | Owner |
| G9 | The check before a question is code, not only a rule in a prompt. | Call |
| G10 | A new version of the regulation applies at once, also to work in progress. | Owner |
| G11 | Drafts are confirmed as one list, daily or on demand. | Owner |
| G12 | The hub's buttons and the relay for the registry are built in phase 2. | Owner |
| G13 | Every participant of a task has a role with the rights the task needs. An agent that needs more asks the chief engineer, who grants by the regulation, refuses an unfounded request, or calls the owner in an extreme case. An agent whose superior is unavailable goes on with the work that needs nothing from it and queues the rest; nobody goes over the superior's head and no prompt or notice reaches the owner. The exception is a critical security or data-loss event (a list in code), which notifies the owner and suspends the agent (closing every right at once) whatever the hierarchy says ([personnel.md](personnel.md)). | Owner |
| G19 | A chief engineer that is only away (a usage limit, an outage, suspended) is silent, as G13 says. One whose adapter cannot run at all, for a reason that repeating will not change (its environment checks fail, a path or the model is not accepted), is broken, not away, and only the owner can fix it: one `infrastructure_unavailable` notice (dedup key `infrastructure_unavailable:chief-engineer-adapter`) tells the owner on the first such refusal, and the first start that works resolves it. This adds a case to G13; it does not change G13's text. (Decided 1 Dec.) | Owner |
| G14 | The owner selects Claude or Codex with `raf engineer` (`/raf engineer` in Telegram). The same persisted choice serves the conversation and the internal role. Without a recorded choice the provider is Claude. The owner assigns matching-adapter principals through `chiefEngineer.claudeAgentId` and `chiefEngineer.codexAgentId`; legacy `chiefEngineer.agentId` is accepted only for a matching adapter. Switching never expands rights or changes an existing run's provider or principal. | Owner |
| G15 | The chief engineer gives participants their roles. Only the owner decides: the regulation, switching off a guard, and a part of the publications and deletions (the list in Rights). | Owner |
| G16 | A right granted by the chief engineer is not written into the registry. | Owner |
| G17 | Such a right belongs to one participant of one task, passes to its next attempt, ends with the task, by revocation or by a critical suspension, and is kept in the grant log, which is an audit trail and never a precedent. | Call, from "rights the task needs" and the audit duty of spec 12 |
| G18 | The chief engineer answers every non-dangerous agent question and every non-dangerous BLOCKED task at once; the task does not wait for the owner. The owner sees each such decision and can override any of them. A dangerous operation (security.md, Dangerous operations) is always the owner's, with two presses, and never the engineer's. (Decided 1 Dec.) | Owner |
| G20 | Tasks of one project run in parallel, and what one of them merges into the target branch can make another's result stop merging (spec 9.2: detect the conflicts of files and branches before the results are merged). The owner chose "to rework" ("На доработку"): both tasks run; before a task that passed its review is shown to the owner, the factory checks whether its commits merge cleanly onto the current tip of the target branch. If they do not (a textual conflict), the task goes to rework with the reason "base changed" and the conflicting paths, and the implementer itself carries its work over onto the fresh base by merging it into its own branch. The owner never merges by hand. Nothing is overwritten: no reset, no force push, no deleted work. The round counts against `rework.maxRounds`, so the existing limit behaviour (BLOCKED `rework_limit`, the chief engineer first) applies. A target that cannot be read is a transient failure of the check and is retried, never a conflict. The check runs again when the owner approves, before the task becomes ACCEPTED (final): an approval that meets a conflict does not take effect, the task goes to rework the same way and the owner gets one notice that the approval was superseded by the base change; an approval whose check cannot read the target ends in BLOCKED `execution` and is given again after the block. The mechanism is in [temporal.md](temporal.md) "The base moved". | Owner |

G8 because a typed answer is often a counter-question, and a terminal answer has no checked Telegram user behind it.

## Records

One table, one series of ids (`DEC-00042`), kinds kept apart:

| Kind | What it is | Who makes it active | Binds |
|---|---|---|---|
| `rule` | a clause of the regulation | owner, two presses | every agent in its scope |
| `decision` | the owner's answer | owner's press (G2, G8) or the button | every agent in its scope |
| `exception` | a named departure from one rule or decision | owner's button | only where it applies |
| `permission` | a right to one action on a named target (see Rights) | owner's button, never a poll press (a sensitive category) | the permission check, by exact match |
| `precedent` | a technical case agents settled themselves (D18, D25) | the Control Worker, with evidence | advice; never replaces a decision that is the owner's |
| `fact` | a measured or tested result with its conditions | whoever ran it, with evidence | nobody; it never becomes a rule by itself |

A record holds: kind, authority (`owner`, `agent`), status, scope, category, the problem, the decision, exceptions in words,
grounds, consequences, reuse, version. A record from a poll also holds the question, the options and the pressed option
word for word; those fields are the decision, and an agent's summary and tags serve the search only.

- **Scope**: `global` or one project; optionally narrowed to a repository, machine, action or target. A record never
  applies outside it: "may push to repository A" says nothing about repository B.
- **Reuse**: `standing` or `once`. A consent to one irreversible action is `once` and is never found as an answer, only as
  history. The asking agent declares the intent before the question; undeclared is `once`.
- **Status**: `draft`, `active`, `superseded`, `revoked`, `rejected`. Content is immutable. A change is a new record that
  supersedes the old one; a status change is an audited event. Nothing is deleted (D24).
- **Links**: `supersedes`, `exception_to`, `evidence`, `conflicts_with`. A draft names the record it would replace; the old
  one becomes `superseded` in the transaction that activates the new one, not before.
- **Sensitive categories** (security, permissions, credentials, publication, spending, deletion, regulation) are a list in
  the code. A record in one is never active without the button, whatever the poll. The agent's own label is not trusted:
  recording by itself is open only to a short list of harmless categories in the code, the server also compares the real
  question and options with the sensitive categories (words and meaning), and any hit or doubt makes a draft. The poll
  shows the owner one line, "will be recorded: category, project, standing or once", so the press covers it too.

## Order of authority

1. **Guards in code**: second press, profiles, allowlists. They are not records and no record changes them. A draft
   in conflict with the list of guards is refused activation, `guard_conflict`, also for the owner; a guard changes only
   by a release.
2. **Regulation**, the active version.
3. **Owner exceptions and decisions**: an exception wins over the one record it names, inside its scope. Otherwise a
   project decision does not override a rule.
4. **Agent precedents.**

On one level the narrower scope wins. Newer does not win over older: only a `supersedes` link replaces a record. Two active
records of one level and scope that disagree are a conflict; the search returns both, and the conflict goes to the owner
once. Activation looks for such records and shows them to the owner before the press.

## Path of a question

1. The agent opens an **inquiry**: problem, category, project, action, target, intent of reuse. The server searches and
   stores what it found, with versions.
2. For each found record the agent gives one verdict of four: `applies`; `not_applicable` with the difference in words;
   `outdated` with the changed circumstances; `conflict` with the other found record it disagrees with.
   - `applies`: the agent acts by it, the id goes into its report, the owner is not asked.
   - only `not_applicable`, or nothing found: technical matters agents settle themselves (D18) and record a precedent;
     matters of the owner become a question.
   - `outdated` is the **revision request**. The record stays active until the owner answers. A pressed answer in the
     same project, at the level of a project decision and not sensitive, supersedes the named record in the transaction
     that writes it; anything above that level becomes a draft.
   - `conflict` goes to the owner as a question; the answer is a draft that names both records.
3. The question shows the owner the closest record and why it did not fit, in one line.
4. The answer becomes a record (G2, G8), linked to the inquiry.

**The gate (G9).** The question tool is checked before the question leaves: it must carry an inquiry id of this session
(`metadata.source`), every found record must have a verdict, and the server searches once more by the real text of the
question, so a different wording in the inquiry does not slip by. A failed check refuses the tool call with the found
records in the reason. A question with a verdict `applies` is refused too: it has an answer. The question passes when
no record is without a verdict and none has `applies`, so the gate never blocks for good: a new inquiry with a stated
difference, changed circumstances or conflict is always open to the agent.

- **Claude**: hooks before a tool call run in parallel, so a separate gate hook could refuse a question that the hub has
  already sent to Telegram. The hub's own question hook therefore runs the gate first, as an optional command in its
  settings (a generic mechanism in raf-hub, off by default). Without Telegram mode the same hook runs the gate alone.
- **Codex**: a job started by a Claude session that ends as `question` reaches the owner only through that session's
  question tool, so it passes the same gate, from phase 2. An interactive Codex session has no question tool a hook
  could refuse: there the rule and the `raf factory registry` command act. This is a limit.
- **Factory agents**: `agent_question` and BLOCKED `scope` raised by a question go through it on the server. The other kinds of
  BLOCKED come from the system (a fault, a limit, a missing check), not from an agent's question, and do not pass the gate.
  Since G18 every one of them, `agent_question` and `scope` included, goes to the chief engineer next, not to the owner: the
  question the gate lets through is answered by the engineer at once (Blocks and questions below). The owner is asked first
  only for what needs the owner: a dangerous operation, a cost, an owner's own credential such as a login (temporal.md, BLOCKED).
- **A question in plain text at the end of a turn** cannot be refused before it is sent. There only the rule and the
  existing reflection check act. This is a limit.
- **Registry down or slow**: after `registry.gateTimeoutMs` the question passes. The gate fails open by design (G1).
  The hub also sends the poll when its registration fails or the timeout passes; such an answer is not recorded by itself.

## Recording

- **Poll in Telegram**: before it sends the poll the hub registers it with the API (question, options, inquiry, as
  shown). The press then names only the registered poll and the number of the option, with its press id and Telegram
  user; the API checks them as it checks a relay decision (security.md T10) and writes the record from the registered
  text. The agent writes neither. A poll that was not registered (registry down) leaves no active record.
- **Message in ordinary words**: the agent proposes a draft with the quotation; the owner confirms with a button.
- **Orchestrator**: after a settled dispute, a resolved block or an answered question `TaskWorkflow` writes a precedent or a
  draft. From phase 3 (a local activity, D28).
- **Buttons and the relay** for polls and drafts are built in phase 2, before Temporal: the hub's generic button
  mechanism (D5) and the relay client move there from phase 6.
- **Confirmations are batched**: drafts wait for one list on the owner's demand or a daily notice, never a message each
  (G11).
- **Import (G4)**: a one-time command reads the decision tables of the Factory documents and the memories of the projects
  and makes drafts with the source named. The list is shown once. Nothing is active before the press. The contents stay in
  the database and never enter the repository.

## Rights

**The check, in code, in this order.** (1) A refusal: a guard, a deny rule of the tool or of the role, or an open
suspension of the agent (`rights_suspensions`, reason `suspended`, below). It wins
over everything below. (2) The role of the participant in the task. (3) An active `permission` record. (4) A live grant of
the chief engineer. Nothing found is not a permission: the request goes to the chief engineer, in Factory and in an ordinary
session alike. The owner is asked only when the chief engineer calls
the owner. If the chief engineer cannot be reached, the request waits. An agent's statement "I am allowed" is never a source.

**Roles.** A role is a named list of rights: tools and commands, directories, repositories, network, machine actions. A
task's plan proposes a role for each participant and the chief engineer gives it; the run receives only its rights. Giving
a role is checked as a grant: a defined role, not for the chief engineer's own run. What a role contains is a part of the
regulation, versioned and changed with it (call). A right is a structure (action, target, conditions), never free text.

**A `permission` record** holds the same structure. The check compares the actual call with it: tool, program and
arguments, real path, repository, project. Search by meaning never gives a permission; it only finds the record for the
agent to read. A call the parser cannot read completely does not match. `once` is consumed by the first use.

**Second presses stay** (G7) for the operations of the owner: a record or a grant gives the right to begin one, and the
owner's second press is asked as before. The split of publications and deletions (G15):

| The chief engineer, without a second press | The owner, with a second press |
|---|---|
| push a working branch; open or update a pull request | merge into main; a release; publication outside (a site, a store, a message to people); a push that rewrites history |
| delete temporary files, worktrees with nothing unsaved, logs and draft artifacts of closed tasks | delete unsaved work, rows of a database, backups, other people's projects, a remote branch |

The split is a list in the code by exact action and target; what it does not name is the owner's. The chief engineer still
needs a clause, so with an empty regulation this part waits too. Cancel, reject, acceptance and force-close of a task stay
the owner's.

The owner's list (G15) also holds two items of D34 ([robotics.md](robotics.md), Permission to move): changing safety limits
or hardware circuits (switching off a guard), and a purchase or any financial obligation outside an approved budget. The
code answers a request for either `call_owner`, and no grant covers them. A qualification of a physical skill is a gate
beside the rights, not a right: a role, record or grant gives the right of the task (the first of the five gates) and
never a qualification, and a qualification gives no right. An ordinary qualified physical action is
not a dangerous operation (D23) and needs no owner; the owner's full list for physical work is in robotics.md, Ordinary
physical work (limits and circuits, quarantine, purchases outside a budget, people in the zone unless the zone is fenced
with a closed, fresh interlock, a start with nobody attending and no valid unattended policy; each of these two reasons is answered by the owner's two-press `robot_start` confirmation, D23, one row listing both when both hold, and attendance is proven only by a person's recorded start press: robotics.md "People in the zone, and attendance"). Actions on people, animals, dangerous tools, chemicals, hot
surfaces and mains voltage are prohibited in the first implementation and refused, never offered for a press.

**The chief engineer.** A request names the run, the action, the target, the reason and what was tried. Code first:
a right already held (role, record, live grant) is answered at once and makes no request row; a request for something on the owner's list (G15) is answered
`call_owner` by the code itself (a `code` step, not final: it puts the request on the owner's list and the owner's step
follows); a repeat of a request the chief engineer or the owner refused, in the same task, gets the same refusal (a `code` refusal about the state of
the moment, such as a suspended requester, a task that ended or a guard of the database, is never repeated: it is no judgement of the call). The rest goes to a fresh Claude run that sees the
request, the task, the role, the active regulation, and nothing else. It has no tools, and the request's text is data
for it, not instruction. It answers `grant` with the clause it stands on, `refuse` with the reason, or `call_owner`, as one
decision object of its own run role `decide_right` (agent-adapters.md, "The answer of each role"), never as a task report.
Code then checks the answer: a grant needs an active clause that covers the action, stays off the owner's list, is no
wider than the width the engineer chose (below; a dangerous call is granted exactly or not at all), and is not for the chief engineer's own run. Otherwise the code
records `refuse` with the failed check as its reason, and the owner is not called: a failed check is routine. While the
regulation is empty (G6) the chief engineer can only refuse or call the owner.

The chief engineer has a second kind of run, for a routine physical decision (D34: assign a platform, release one from
`stopped`, `unknown` or `maintenance`, and after any restart (robotics.md Table 1), admit an experiment, qualify a skill, record a re-enrolment (kind `reenrol`) of a robot that lost its persistent memory after a hardware check, bookkeeping, or `call_owner`). It is no
request: it is its own run, and its one decision row is a `task_decisions` row of kind `physical_decision` on the
standing task or the physical task. The limits stay those of G15: the owner's list (limits and circuits, quarantine,
purchases, people possibly in the zone, a start with nobody attending and no valid policy or start press) is answered `call_owner`, and no such run
grants a right or a clause.

**Every step is a row, none is final.** A request is an immutable `right_requests` row; each step that answers it is one
immutable `right_answers` row (`step_kind` `code`, `chief_engineer` or `owner`). `call_owner`, from the chief engineer or from the code, is therefore
not the end: the owner's answer is a further `owner` row, which may be a grant, and the grant refers to the row it
stands on. The authority of a grant depends on who gives it: a grant of the chief engineer or of the code needs a clause;
a grant of the owner after `call_owner` stands on the owner's own act and needs no clause, its row records the press or
confirmation instead (`owner_act_ref`). A request is closed by a final answer, never edited. The run of the chief engineer
belongs to a task: that of the request, or, for an ordinary session that has none, the project's standing task
(database.md, Standing tasks); the request row names it (`handling_task_id`), and a run on a task that no request
names is refused, except a run for a routine physical decision, whose decision row (`physical_decision`) names the
task it stands on.

A request waits without holding a machine. The chief engineer unavailable (limit, outage): the request waits until it is
back. No routine message goes to the owner and nobody else answers (G13, G14); the client shows the waiting requests. The
one exception is a critical security or data-loss event from a list in code, which notifies the owner and suspends the
agent whatever the hierarchy says ([personnel.md](personnel.md) Hierarchy, Critical). From phase 4 the suspension is
one transaction of the control component: the suspension row, every open grant of the agent ended (reason `critical`),
its tokens revoked, an audit row and one order to kill each live run of the agent by its identity (every run of every
configuration of the same agent, not only the run that caused the event); no new run of the agent starts until the restore; a restore is a recorded act of the chief
engineer, or of the owner when the chief engineer is the subject, and revives no grant. A call to the owner goes through
the gate (G9), so a known answer is found first.

**Grant log.** Requests and answers are kept with the run, the clause and the reason. They are shown in the client and
never found by the search (G16). A grant ends with the task, by the owner's revocation, or by a critical suspension
(reason `critical`); in an ordinary session, with the session. When one kind of request repeats, the owner sees the count and may change the regulation; nothing changes by itself.
The chief engineer answers a request at once, through the Control Worker's rights request loop (temporal.md "Loop steps"), and the owner sees each
answer in this log (`GET /rights/requests`, `GET /rights/grants`) and may cancel a grant at once by revoking it (`POST /rights/grants/{id}/revoke`). Unlike a
block, a right request has no notice per decision (`engineer_decision` is raised per `block_answers` row only); a notice for a request, and the client that shows the log, are phase 6 and
not decided here.

**Ordinary sessions.** In Claude a permission hook asks the check. An exact match, or a live grant (exact, or by its width), answers "allow"; a refusal
answers "deny" with the reason; with nothing found the hook sends the request to the chief engineer and waits for the
answer, also when the chief engineer is away. Before the tool's own hook limit it answers "deny, request still waiting",
and the agent asks for the answer by the number of the request; a second request is not made. The usual prompt appears
only on `call_owner`, or when the registry itself is off or unreachable (G1). It never fails to "allow". It is installed and switched on by the
owner at the PC, never from a chat message.

**Factory runs: one decision point.** A Claude factory run is decided by the same check. Its profile is only a shortcut:
the run's own hook allows outright what the profile certainly covers (never wider than the stored rights) and refuses
outright what a guard refuses (the role's ceiling, the directories, protected paths and texts, the network allowlist, Git
remotes and configuration, a command it cannot read completely); a grant never lifts a guard. Every other call goes to
the check with the run's own `registry` token, and the exchange is the one above, except that a factory run has no prompt:
`call_owner`, an unreachable or unreadable factory and a request still waiting at the hook's limit are all "deny". A grant
of every width is therefore used by the next call of the run that asked for it, and only the check applies its width and
path bound. A Codex run has no per-call hook and cannot ask: no grant of a call reaches a running Codex job (the snapshot
rule below).

**The width of a grant.** A grant is made from the request itself, and the chief engineer chooses how wide it is, so the same kind of call does
not cost a new request, a new run and a new payment each time (the owner's product decision: the chief engineer decides, the owner sees the grant
and revokes it). The answer `grant` carries an optional `scope`: `exact` (the default), `command` or `tool`. Code confirms it and stores the
confirmed width on the answer and on the grant (`right_answers` and `right_grants`: `scope`, and `scope_key` for the two wide ones); the model's
word is data.

| Width | Covers | `scope_key` |
|---|---|---|
| `exact` | the one call: the tool and its whole input, as a role right and a record are matched. The only width of a call the code does not know is safe | none |
| `command` | for a shell tool (`Bash`, `PowerShell`): the same program, and the same subcommand for `git`, with other arguments that are on the allowlist: `git diff` covers `git diff --stat main` and no other git subcommand and no `git diff --output=x`. For any other tool it has no meaning and is stored `exact` | the normalized program and subcommand: `git diff`, `ls`, `get-childitem` (lower case, one space, no `.exe`; a PowerShell alias is its cmdlet: `gci`, `ls`, `dir` are `get-childitem`) |
| `tool` | the tool for the rest of the task (the grant ends as every grant does): for a shell tool, any line whose every part is on the allowlist; for a file tool (`Read`, `Glob`, `Grep`, `LS`, `Edit`, `MultiEdit`, `Write`, `NotebookEdit`, `NotebookRead`, `TodoWrite`), any call whose every path is inside the task's worktree and is not a secret (nor, for a write, configuration). A call of any other tool (the web, an agent, an MCP tool) is judged call by call | the tool name |

**Wide only what is known safe.** The owner's decision is that a dangerous call is granted exactly; the code implements it strictly, as an
**allowlist** (`F/rights/grant-scope.ts`, `SHELL_ALLOWLIST` and the file tools' fields): a call may be covered by `command` or `tool` only when
the code positively knows it reads, locally, inside the worktree, with no network, no code execution and no write outside the worktree.
Everything else is stored and covered `exact`, whatever the engineer chose, because a list of dangerous programs over an open set of
programs, flags and aliases cannot be complete (`git grep -O<cmd>`, `python -m pip`, `node --import=data:`, a PowerShell script block, the
aliases `sc`, `ni`, `saps` all passed such a list). The danger families (deletes, network, installs, runs code...) remain only as the words of
the reason the owner reads; the decision is the allowlist.

- *The shell allowlist.* Bash: `git` with the subcommands `status`, `diff`, `log`, `show`, `diff-tree`, `shortlog`, `rev-list`, `rev-parse`,
  `ls-files`, `ls-tree`, `blame`, `merge-base`, `grep`, `describe`, `cat-file`, `show-ref`; `rg`, `grep` (no `-r`: it would read every dotfile
  below a folder), `find` (name, type and depth tests only), `ls`, `cat`, `head`, `tail` (no `-f`), `wc`, `diff` (no `-r`), `echo`, `pwd`.
  A program that reads a folder below it (`rg`; `diff` of two folders, which compares the same-named files of both) reads the hidden and
  credential files too, and `rg`'s own include glob (`-g .env`) switches its hidden-file filter off, so it is wide only when every operand is
  provably one existing file of the worktree (the code stats it where the worktree is on its machine) or the call only lists names (`rg --files`);
  with no operand, a folder, or a path it cannot stat, it is exact. The Grep tool runs `rg --hidden`, so it is wide only for a `path` that is one
  provable file, never with no path. Glob, LS, `ls`, `find` and `Get-ChildItem` list names, not content, and stay wide. The git subcommands
  that print file content (`diff`, `show`, `log` and `diff-tree` with a patch, `grep`, `blame`, `cat-file -p`) read tracked files and history,
  so a secret-named file that is tracked now or was once (an `.env`, a key) would be printed by a command-width `git show`; they follow the
  same rule: wide only when the call provably cannot print a file with a secret name (`F/rights/git-reads.ts`). The code asks git itself,
  names only, in the task's worktree (hidden process, the worker's inert git configuration, a time and size bound; the API never waits for a
  child process with its event loop, so the asking is asynchronous end to end, at most as many git processes at once as the cores less one,
  and a call is asked once per request): for a diff-family call
  the paths the same call lists with `--raw -z --no-renames` and the other pinned options (same revisions, same pathspecs, renames not folded so
  the old name of a renamed secret counts, the mode of every record read so that a gitlink is seen); for `git grep` the files `git ls-files` (no tree named) or `git ls-tree -r` (each named tree, whole) lists. Wide
  when no listed path has a secret name in any segment; so `git show HEAD` is wide when HEAD touched no secret file, `git grep KEY -- src` is
  wide in a repository that tracks an `.env` elsewhere, and `git log -p` is exact once any commit it walks touched one. An object operand
  that is not the kind the call needs (a commit for `show`, `log` and `cat-file`, a commit or tree for `diff` and `grep`) is exact: a blob
  named by its hash is printed whole by `show`, `cat-file -p` and a blob-to-blob `diff`, whatever its name. A `revision:path` operand of a
  diff is exact; of `show` and `cat-file` it is as wide as the path is not a secret by name, with no worktree needed. A pathspec with magic (a leading `:`), `status -v`, a call git
  cannot answer (an unknown revision, a timeout, an output over the bound) and a worktree that is not on the checking machine are exact.
  Calls that print names and metadata only stay wide with no worktree: `status`, `log` and `show` without a patch (`--stat`, `--name-only`,
  `--name-status`, `--raw`, `--numstat`, `--summary`, `-s`), `ls-files`, `ls-tree`, `rev-parse`, `show-ref`, `describe`, `shortlog`,
  `rev-list`, `merge-base`, `cat-file -t/-s/-e`, `diff --stat/--name-only`; a flag of the allowlist not named as names-only is judged a
  content flag.
  *The flag rule.* A content-reading `log`, `show`, `diff` or `diff-tree` is wide only when the replay lists every file whose content or diff
  lines the real call can print. Every flag the allowlist admits on such a call therefore has a verdict (`F/rights/git-flags.ts`, one reason
  per flag, proven with real git): `replay` (it chooses commits, trees or files, so the replay is asked with it: `--all`, `-n`, `--cached`,
  `--root`, `--full-diff`, which makes git print every file of a commit that touches the pathspec, a tracked `.env` included), `names` or
  `names-format` (it prints no content and no file the replay does not list), `patch` (it makes the call print content, and only of files the
  replay lists: `-p`, `-U`, `-W`, `-S`, `--word-diff`, `-c`), or `exact`. The replay is asked with the `replay` flags and no other. A flag
  that can make git print a file the names-only replay does not list is `exact`, and a content reader that carries one is exact-only:
  `--follow` (earlier names) and `-C` / `--find-copies` in any count (a second `-C` takes every unchanged file as a copy source and prints
  `copy from .env` with its lines; the setting `diff.renames=copies` is one `-C`, which does not). A flag with no verdict is exact-only whatever
  else the call is; the allowlist does not load while a flag of it has no verdict, and `F/tests/rights-git-flag-oracle.test.ts` runs real git
  over every flag.
  *The configuration rule.* The agent's git and the replay's git read their configuration separately (the agent's own global and system config,
  the repository's config), and the rights path does not run the worker's config guard, so the replay never relies on a key having the same
  value in both: it must list every file the call can print under any value of any key. Every key that can change which files a content
  reader prints has a verdict with its reason next to the code (`F/rights/git-config.ts`): *pinned* (the replay passes an explicit option that
  overrides the key: `--diff-merges=separate` instead of `-m`, which followed `log.diffMerges` and listed nothing for a merge that
  `log -p --first-parent` printed under `combined`; `--no-renames`; `--ignore-submodules=none`; `--root`; `--no-ext-diff --no-textconv`),
  *state* (no option covers it, so the call is exact-only when the repository shows the state: a gitlink, a replaced object, or a `log` of one
  pathspec), *queue* (the key only changes how the files of the listing print or hides some of them), or *program* (the key names a program the
  call runs: the class of T18, closed by the config guard and the worker's pins, not by this proof). Three states make a content reader
  exact-only whatever any configuration says. A gitlink (mode 160000, either side) in the replay's listing, which is read with `--raw -z`:
  `diff.submodule=diff` prints the files of a populated submodule, a tracked `.env` included, under the one path `sub`, which no name judges.
  A repository that holds a `refs/replace/` ref: which of the original and the replacement is printed depends on `core.useReplaceRefs`. And a
  `log` with exactly one pathspec: `log.follow` makes it follow the file under its earlier names and copies, and the replay cannot track the
  same names (a merge listed with `-m` can send follow another way than the real call goes), so such a `log` is replayed with no pathspec and
  no count limit and is wide only when no commit of the whole walk lists a secret file, as a `log` with no pathspec is; with two or more
  pathspecs (which git never follows) the pathspec keeps the walk to the commits that touch them. `alias.*` is not reachable: git never lets an
  alias shadow a built-in command, and the git rule admits no global flag (`-c`, `-C`, `--git-dir`). `F/tests/rights-git-config-oracle.test.ts`
  gives the replay one configuration and the real call another (`git -c`), per key, with real git.
  `blame` prints the lines of the file named, which are not a secret by name. PowerShell: `Get-ChildItem`, `Get-Content`, `Select-String`, `Get-Location`, `Test-Path`, `Write-Output`
  with their aliases, and `git` and `rg` as above. Each program and git subcommand lists its flags and the kind of each value (a number, a word,
  a pattern, a path); a flag not on the list (`--output`, `--ext-diff`, `--textconv`, `--no-index`, `-O`, `--pre`, `--hidden`, `-u`, `-L`,
  `-Stream`), a PowerShell parameter written in any form but its full name, or a value of the wrong kind makes the call exact. No program that
  writes, builds, installs, runs code or reaches the network is on the list (`npm test`, `cargo build`, `go test` and `dotnet build` fetch
  dependencies and run build scripts): such a call is granted exact, and its exact grant still covers the same call repeated.
- *Reading the line.* A command line is a program and its arguments. A line with `;`, `&`, `|`, a backtick, `$`, a parenthesis, a brace, `<`,
  `>`, `@`, `#`, a line break, a typographic quote or dash or a non-breaking space anywhere (inside quotes too) is never wide, nor is a line
  whose program is not a plain name (a path, `NAME=value`, a `.cmd` or `.ps1`), whose git subcommand cannot be read (`git -C x status`), or whose
  input holds a field the code does not read (`dangerouslyDisableSandbox`). Quotes group a word. In Bash a backslash outside quotes is an escape
  (a Windows path must be quoted), and an unquoted glob or a `~` the shell would expand makes the word unknown; in PowerShell a quote must
  enclose a whole word, a quoted `-Name` is not a parameter, and a wildcard or a comma in a path is expanded by PowerShell, so it is never wide.
- *The path bound.* Every path a file tool names, and every path argument of an allowed program, must be inside the task's worktree: relative
  with no `..`, or absolute under the worktree root with the same drive and the same case. Never wide: a UNC or device path (`\\server`,
  `\\?\`), a drive-relative path (`C:x`), a path from the root of the current drive, a home path (`~`), a stream (`a.txt:s`), a short 8.3 name
  (`PROGRA~1`), a name Windows trims (a trailing dot or space). Inside the worktree a secret is never wide (Git internals `.git`, `.env*`,
  `.envrc`, credentials, `secrets*`, `auth.json`, keys and certificates, `.npmrc`, `.netrc`, a state file), in any case; nor, for a write,
  configuration that runs code or steers a later run (the protected paths of `F/lib/protected-paths.ts`, and `.github`, `.husky`, `.vscode`,
  `.idea`, `.devcontainer`, `.gitattributes`, `.gitmodules`, the pre-commit and lefthook files). A glob (Glob's `pattern`, Grep's `glob`)
  stays below its folder and never aims at a dotfile. The worktree root is the run's (`task_runs.workspace_id` -> `workspaces.worktree_path`) and
  is passed to the check as `PathBound`; where the worktree is on the machine that checks, links and junctions are resolved, so a link inside
  it that points out of it (or at a secret in it) is not wide. Where it is not (the registry and the worker are different machines), the
  text is all the check has, and the permission hook on the worker resolves the real path again before the tool runs: a file tool or a shell
  word whose real path is a secret (or, for a write, configuration) while its own name is not (a link `notes.txt` -> `.env`, `docs` ->
  `.github`) is refused there, by the same name list (`F/lib/secret-names.ts`). The API reads the
  root from the row of the calling run, never from the call, and passes the same bound to both sides: the check of a call (`grantCovers`)
  and the reading of a request (`readCall`, the widths a grant of it may have). A grant lives for the task's participant, the bound is the
  worktree of the run that calls, so a grant given in one attempt covers paths of the next attempt's own worktree. A session, a run whose
  workspace is not recorded yet, and a run whose workspace is cleaned have no worktree: a relative path counts as inside it (the agent's
  working folder is its worktree) and an absolute path is exact-only.
- *What stays outside the rule.* A wide grant cannot change what these programs read: Git starts a program from its configuration (an
  external diff, a textconv filter, fsmonitor) only from configuration a wide grant never writes (`.git` and everything outside the worktree
  are exact-only; `.gitattributes` is a configuration path); `rg` and the Grep tool search the worktree's content, which holds what the
  repository and the agent's own calls put there.

The width the engineer chose is never widened: if the call is not on the allowlist the code stores `exact` and the grant is still given for
that call. The same rule runs again at every check (`grantCovers`): a `command` or `tool` grant never covers a call that is not on the
allowlist or not inside the bound, whatever it was granted for, so a wide grant stored before a rule change, or for a call the rule no longer
allows, covers nothing it would not grant today. The check order is unchanged: refusals, roles and records come first, the width is judged on the
raw call (below, "A secret in a call"), and the grants of a participant are found as before. The owner reads the width in `GET /rights/grants` and ends a grant with `POST /rights/grants/{id}/revoke`,
which ends every call it covered. A grant row from before the width existed is `exact`, and so is the owner's own grant after a `call_owner`:
it stands on the owner's act for that request.

**A secret in a call.** A tool call can hold a secret the agent typed (a token in a command line). A decision about a call is made on what
will actually run: the raw call as the API receives it from the permission hook, held in memory and never stored. The check (refusals, roles,
records, the tool lists, the width of a grant and the danger rule) reads the raw call; so does the request path, which reads from it, when it
receives it, the owner's list and the width each wider scope may have (`right_requests.call_reading`, `F/rights/call-reading.ts`), and the
later answer of the chief engineer or of the code uses that reading, never the stored row. An exact grant is matched by the keyed digest of
the raw call (`call_digest`, HMAC-SHA256 of its canonical JSON under a key derived from the API's secret `af_api`, `F/rights/call-key.ts`):
the request carries it, the grant copies it, and the check compares the digest of the incoming call with it. A bare hash is never stored (a
hash of a weak password could be guessed). Two calls that differ only in the secret are therefore two calls: the second asks again, and the
request hash includes the digest, so a refusal of one is not a refusal of the other. A grant or a request stored before the digest existed
matches no call exactly and is granted `exact` only: it asks again. A new `af_api` password is a new key, and every exact grant asks once
again.

Masking is for storage and display only, and it hides the secret token and nothing else (the rights mask, one function in
`F/rights/redact.ts`): it replaces only a span of token characters (letters, digits and `- _ . / + = : @ ~`), never a shell metacharacter, a
space, a quote, a brace or a line break, and a check in the function refuses any other replacement. So the request, the grant, the audit
rows, the answers of the API and the chief engineer's prompt show every command, separator and redirection of the call:
`echo password=x&&rm -rf ~` is shown as `echo password=[redacted]&&rm -rf ~`. A credential value is masked up to its first metacharacter, a
password in a URL only when it is all token characters, and a private key block only in its key material (between its header and footer, or
on the header's own line when the footer is missing). A secret that matches no pattern, or the part of one after a metacharacter, is stored
as typed (T12).

*One statement, to which other documents point.* The prompt when the registry is unreachable is the fail-open of an
ordinary session and is kept on purpose (G1). A Factory run (`claude -p`) has no prompt to fall back to: with the registry
unreachable its hook answers "deny", and the run's request waits or ends BLOCKED. The owner's press on a native prompt of
Claude Code or Codex is the owner's own act on that one call; it is never recorded as a grant, a record or an answer to a
request, and it gives nothing to the next call. Deny rules and the tool's own safety checks stay above it. The prompt
itself is never shown or answered in the client and its text never reaches the API: the hub reports only that the
session waits for a permission answer, and the client shows that state with "answer in Telegram or at the terminal"
(api.md, client.md). Text that merely looks like a prompt is ordinary text. The chief engineer exists from phase 4,
when runs exist; until then, with no record, the prompt appears as today.

*The snapshot rule* (one statement, to which the adapters, api.md, security.md and database.md point). A Codex sandbox
has no per-call hook: its profile is a snapshot taken at the start of the run and cannot be changed in a running
process. A profile for such a run holds only role rights and grants that are not single-use and not narrower than the
sandbox can express; a `once` record and any right narrower than the sandbox never enter it. Such an action is done by
the worker or the control component as a step of its own, checked and consumed at that moment, or needs a new attempt.
A grant of the chief engineer is always a call (`{ tool_input }`), narrower than any sandbox mode, so no grant ever
enters a Codex profile, and a Codex agent cannot file a right request during its run either: a stated limit of the
provider, not a mechanism of the factory (agent-adapters.md, What an adapter cannot do).
Each run stores the rights its profile was built from (`task_runs.profile_rights`). When a grant ends, a permission
record is revoked, a regulation version is replaced, a role assignment ends, or the agent is suspended, the control
component stops by process identity every live run whose stored profile contains that right, in the same transaction as
the ending (the outbox `stop_run`); the task goes on with a new attempt and a fresh profile. A run whose profile does not
contain the right goes on.

## Blocks and questions

**The rule (G18, decided 1 Dec).** A Factory task that is BLOCKED, and an agent's question (BLOCKED `agent_question`), are
answered by the chief engineer immediately, so the task never waits for the owner. The owner is shown every such decision
and can override any of them. What is dangerous is the owner's alone: an operation of security.md "Dangerous operations"
(merge into main, a release, a token, a safety limit, people in the working zone of a robot, a budget raise, and the rest of
that list) always goes to the owner with two presses and never to the engineer, whatever the engineer or the model says.
The physical decisions follow the same list: a routine one (assign, release, admit, qualify, bookkeeping, re-enrol) is the
engineer's, people in the zone, a release from quarantine, a safety limit and an unattended start are the owner's.

**How.** The routing is code, never a prompt (rights/blocks.ts): a block enters BLOCKED with the engineer as its handler
unless the kind or the cause is on the owner's list (quarantine, a dangerous operation the workflow names, a cost, an owner's
own credential, a usage limit that stops every agent). The engineer's step is the Control Worker's loop step `AnswerBlock` (temporal.md "Activities"):
the code checks the routing, the model (through the AgentAdapter, as for a right request) answers with a choice of the
kind or, for `scope` and `agent_question`, with text, and the code checks the answer again: an answer that does a dangerous
operation, raises a budget, or carries a secret is replaced by a `code` call to the owner, and an answer outside the kind's
choices counts as no answer. The effect is the engineer's `resolve_block` decision, applied by the workflow like the
owner's. With the engineer unavailable (limit, outage, suspended) the block waits and nobody is told (G13), as before. An engineer
whose adapter cannot run at all (its environment checks fail, a path or the model is not accepted) is not away but broken, and
only the owner can fix it: one `infrastructure_unavailable` notice tells the owner (G19, decided 1 Dec), and the first start that works resolves it.

**Free text is classified by code (security.md T52).** For `scope` and `agent_question`, the kinds with no fixed choices, the
engineer's text goes to the agent, so the text itself is what is decided. The code reads every string of the answer as words
(split on anything that is not a letter or digit, so `force-push`, `Rewrite History` and `raise the budget` read alike) and hands
the block to the owner when a word or phrase names an operation of the dangerous list (`publish`, `merge`, `release`, `delete`,
`push`, `deploy` and every action of the list, with up to three words between its parts). The `operation` field the model may
fill is only one more way to the owner; an empty one never lets a text through. The block's reason is written by the agent and
is read the same way: a block that asks for a dangerous operation is the owner's whatever the engineer answers, and so is an
answer on the API path (`422 owner_only`). A false alarm costs the owner one press; a miss would let the agent be told it may
publish. The classification is by the kind (from the table of choices) and the words, never by what the model says the text means.

**The record.** Each answer is one immutable row of the ledger `block_answers` (database.md "Block answers"): the kind,
the choice or the answer text, the reason, the basis (the regulation clauses it cites that exist, the code rule that decided,
the block's reason and the revision), who answered (the engineer's run, or the code) and the run. Like a grant (G16) it is
not written into the registry and is never a precedent; the owner's old answer to a poll stays what it was. One notice
`engineer_decision` goes to the owner per decision (`notifications`, the same outbox as the other notices).

**The override.** The owner supersedes any answer of the engineer with `POST /tasks/{id}/block-answers/{answer_id}/override`
(owner only; api.md): a new immutable row of `step_kind` `owner` that names the row it supersedes; the old row stays and is
shown as superseded. An answer is superseded once, and only an answer of the engineer is (a `call_owner` is already the
owner's). The override also reaches the task as the owner's `add_feedback` (a note in every live state, temporal.md matrix), so
the next run and the next review see it. Work already done on the old answer follows the spec's rework model and is not
stopped or undone by the override itself: where the task waits for approval the owner decides with `request_changes`, and a
run that must stop and start again is the owner's `revise_requirements` (stop, then ASSIGNED). Whether an override should stop
a running agent by itself is not in the spec; this document does not decide it and the override does not stop a run (modules.md,
conflict 35).

## Finishing a stage

The goal of the factory is a working product, not hypothetical absolute perfection. A stage (a phase of
[modules.md](modules.md), or a stage of a task plan) is finished by this rule, which binds the chief engineer and every
agent that accepts work:

1. The mandatory checks and the readiness criteria are fixed before the stage starts. For a phase they are its
   `Criterion` and its `Proving check` in modules.md.
2. Passing the mandatory checks is the ground for finishing the stage.
3. A further test is allowed only for a concrete defect, a material risk or a mandatory requirement not yet verified.
4. Minor remarks, optimisations and better test coverage become separate tasks and do not block the stage.
5. A repeat review checks that the named defects are fixed and that nothing regressed. It is not an audit of the whole
   system.
6. The readiness criteria are not widened during acceptance without grounds.
7. Cyclic testing, endless reviews and unjustified dragging of a stage are detected by the chief engineer's assistant
   (personnel.md).
8. Checks of security, data integrity and recovery are never skipped to save time.
9. When the criteria are met, the chief engineer finishes the stage and moves to the next.

## Regulation and its changes

A version is an ordered set of clauses with a number, status and the owner's confirmation; one is active. A change
applies at once, also to sessions and runs at work (G10): every inquiry, gate and review uses the active version, and a
rule that left it is no longer found. Rules live and end with the version: activating one makes its rules active and
the rules it leaves out `superseded`, revoking one revokes its rules, all in one transaction. A session or run stores
the version it started with and the last one delivered to it, so a result tells which versions stood behind it.

How a change reaches work in progress: in Claude a hook before a prompt and before a tool call compares the number and
gives the difference when it changed. A Codex run and a model without hooks cannot be told in the middle: they learn it
with their next inquiry, and the review of their result uses the active version. A change of the regulation does not
stop a run, except a run whose sandbox profile holds a right that the change withdraws (see Rights, a right in a
running process); other runs go on. A requirements change stops a run as before (D14).

A change is a draft version: proposed by the owner or an agent, checked for conflicts with guards, clauses and active owner
decisions, shown as a difference, made active by two presses of the owner (a dangerous operation, D23), audited. The rules
on changing the regulation are guards in code, not clauses, so a version cannot relax them. An agent's right ends at the
proposal.

Delivery: when the registry is on, a session start hook gives the version number and the clauses of the session's scope;
the clauses' size is limited by a setting and a draft over it is refused activation. Rig's rule files stay where they are;
a clause that repeats one names it (call).

## Search

Filters first (project or global, active, category, scope), then two rankings merged: full text (Russian and English
configurations) and the cosine distance of `pgvector` vectors. Trigrams are not part of this ranking: they run only in
degraded mode, as a typo fallback. The answer carries id, kind, authority, scope,
the matched fields and the ranking that found it. Similar text is not applicability: the verdict of the agent decides, and
it is stored.

The model runs in a container of the server contour on the CPU, pinned by checksum, with no outward network. A vector
stores the model version; a new model re-embeds in the background and switches when complete. Without it the search uses
the full-text rankings plus the trigram typo fallback and says `degraded`. The model and thresholds are chosen by a measurement on invented paraphrases in
Russian and English: the criterion is the right record among the first results, and no hit for an unrelated question.

Search reads `registry.textThreshold`, `registry.trigramThreshold`, `registry.vectorThreshold`,
`registry.embeddingModel` and `registry.searchLimit` from global settings on each call. The defaults are respectively
0.025, 0.1846, 0.47, `5617a9f61b028005a4858fdac845db406aefb181` and 5; see
`docs/reports/registry-search-measurement.md` (the limit is the report's top-five criterion). The two full-text
scores are combined by their maximum. Vector, full text and trigram scores have different scales: results are ordered
by vector first, then full text, then trigram (degraded mode only, the typo fallback), with descending score within each ranking. A record
appears once, under its highest-priority ranking. Search excludes single-use records before ranking. Matched fields
are collected from the text and trigram matches; vector similarity alone does not identify a field.

## Access

- `registry` role: search, open an inquiry, give a verdict, propose a draft. Bound to one session or run. It is the only
  token an agent may hold (security.md T5).
- The hub's relay role records presses. Activation, revocation and regulation changes are the owner's.
- Client: the command `raf factory registry find | verdict | propose`, the same for Claude and Codex. Whether the Codex
  sandbox lets a command reach the loopback API is to be checked in phase 2; if not, the launcher does the search.
- A process of the same Windows user could present a forged press (T8, D13). The result is a wrong project record; a forged
  button press of the owner could make a `permission` record. This is D13 at a higher price: closed only by a separate
  Windows user for agents. Dangerous operations still need the second press, and every activation sends the owner a notice.

## Checks

| Id | Pass | Fails when |
|---|---|---|
| `registry-first` | a question without an inquiry, with an open verdict, with a verdict `applies`, or with other words than the inquiry is refused and shows the record; with the other verdicts it passes; an infrastructure BLOCKED reaches the chief engineer first, without the gate, and the owner only when the engineer calls or the block needs the owner; no poll reaches Telegram before the gate answered | the gate is removed or runs beside the hub hook |
| `registry-fail-open` | API down or slow at the gate or at the poll registration: the question reaches the owner within the timeout | a question hangs or is refused |
| `registry-capture` | a pressed option of a registered poll becomes one active project record, word for word; typed text, a terminal answer, a sensitive question labelled harmless, global scope, a replayed press, or a press naming another or an unregistered poll does not become active | any of them becomes active |
| `registry-scope` | a record of another project, repository or target, and a `once` record, is never offered as an answer | it is |
| `registry-authority` | a precedent or project decision never outranks a rule; an exception only its own record; an equal conflict returns both | an order is broken |
| `permission-by-record` | an exact match gives the right in Factory and in a Claude session; another target, argument, project, an unreadable call, a consumed `once`, a `decision` record or a similar text gives none; a deny rule wins; the check down shows the prompt in an ordinary session, denies in a Factory `claude -p` run, and never allows; the owner's press on a native prompt is no grant; no answer of the chief engineer waits and shows no prompt | a right without an exact match, or a refusal turned into a pass |
| `permission-second-press` | with a record and with a grant every dangerous operation still asks for the second press | one runs without it |
| `role-rights` | a run can do what its role names and nothing else; a role is given only by the chief engineer, and its contents change only with the regulation | a right outside the role, record and grant |
| `chief-engineer` | a grant without a clause, wider than the width the engineer chose, a dangerous call granted wider than exact, a grant on the owner's list, for its own run, or after a refusal of the same request is not given; a `command` or `tool` grant covers the same kind of call without a new request, and never a dangerous or compound one; a request text with instructions changes nothing; an empty regulation grants nothing; an ordinary session asks the chief engineer before the owner, its run belonging to the standing task and its request row naming it; `call_owner`, from the chief engineer or from the code (a request on the owner's list), is not final: the owner's answer is its own `right_answers` row, and no request or answer row is edited; a grant of the chief engineer or of the code without a clause is refused, an owner's grant needs the recorded act (`owner_act_ref`) and no clause; while it is away requests wait, no routine message or prompt reaches the owner (a critical event of the code list still does), and after its return each is answered once | such a grant is given, an answer overwrites a row, or a run has no request that names its task |
| `grant-ends` | after the task, the session, a revocation or a critical suspension the right is gone, in every place it can live (role gate, grant, `permission` record, token, live session, Codex sandbox); the next attempt of the same participant keeps it only after the task or revocation, never after a restore; the search never finds a grant | it outlives them, a restore revives a grant, or it is found |
| `rights-suspended` | an agent with an open suspension is refused at step 1 with the reason `suspended`, before role, record and grant, the chief engineer included; only the chief engineer, or the owner for the chief engineer's own suspension, restores, never the agent itself; the suspension writes one stop order for every live run of the agent (all its configurations) in its own transaction, and no new run of the agent starts until the restore | an action passes, a suspended agent restores itself, a run of the agent survives, or a new run starts |
| `rights-snapshot` | a Codex profile holds no `once` record and no right narrower than the sandbox; the run stores the rights its profile was built from; the end of a grant, the revocation of a record, a regulation version replacing a right, the end of a role assignment and a suspension each stop (by identity, in the same transaction) exactly the live runs whose stored profile holds that right, and no other; the task continues with a fresh profile on a new attempt | a profile holds a single-use or narrower right, a run with a withdrawn right goes on, or a run without it is stopped |
| `registry-history` | supersede and revoke keep the old row and its link; the old record stays active until the new one is activated; rules left out of a version are not found, also by a session at work; a pressed answer to `outdated` supersedes the named record; update or delete of content raises | content changes, a link is missing, no record is active in between, or a left-out rule is found |
| `regulation-change` | an agent token, one press, a conflict with a guard or an oversized version never activates; after an activation a session at work gets the difference before its next tool call, and its next inquiry uses the new version | a version becomes active, or a session at work goes on by the old one |
| `registry-search` | measured set: the right record among the first results, none for unrelated questions; works without the model as `degraded` | a threshold is missed |
| `registry-import` | drafts only, source named, a second run adds nothing | an active record or a duplicate appears |
