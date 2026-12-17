# Mutation checks of the Git gateway and the environment allowlists

Scope: `factory/worker/git-gate.ts`, `factory/worker/git/hardening.ts`, the agent environment allowlist `factory/runner/env.ts` and its use by
the check runner `factory/worker/check-runner.ts`. This is a record of one run of the check, not a spec.

## Method

One guard at a time, the source was changed by one small mutation (a check disabled, a value weakened, a name or a form removed), the tests
that cover the guard were run, the verdict was recorded and the file was restored (a script restored it in a `finally`, and the work tree
was compared with Git afterwards). A mutation is CAUGHT when at least one test fails, SURVIVED when none does.

- Hardening mutations were first run against the named tests of `tests/worker-git.test.ts` that exercise the guard, and against the whole
  file when none failed. Gate mutations ran against `tests/worker-git-gate.test.ts`, environment mutations against
  `tests/runner-env.test.ts` and `tests/worker-activities.test.ts`, lock mutations against `tests/worker-git-race.test.ts` and
  `tests/worker-git-parallel.test.ts`, rollback mutations against `tests/worker-git-rollback.test.ts`.
- Runs went in separate copies of the repository (own installed dependencies), so no mutation was visible to another run.
- Not every mutation was run against the old tests: some were run only against the new tests, because the gaps already found in their
  family made the old result predictable ("not run" in the Before column).
- The classifier did not deny these runs.

## Result

About 120 mutations over about 60 guards. See the counts line under the table. Every gap except one was closed with a test that fails on
the broken guard and passes on the real one (the After column names the test). Six survivors are equivalent or redundant mutants: the code
has a second check for the same case, so removing one changes no behaviour; for the pair `A19`/`A21` both checks removed together are
caught (`A19+21`).

New test files (all under `factory/tests/`):

- `worker-git-guards-gaps.test.ts`: every refused and allowed form of `assertAllowedGit`, the fixed settings and the askpass names of
  `hardenedEnv`, the network subcommand refusals of `runGit` and `runRemoteGit`, the NUL check of both.
- `worker-git-credential-reset.test.ts`: the credential helper is emptied through the environment.
- `worker-git-config-keys.test.ts`: a table of allowed and refused keys for `configKeyAllowed`.
- `worker-git-repo-guards.test.ts`: a redirected `.git` to a clean repository, a registered root that is not top-level, a folder that is no
  repository, a NUL in a path, the shell repository config written back.
- `worker-git-rollback-guards.test.ts`: the worktrees root, its parent and a sibling, and another drive (the last case only on Windows, the
  only platform where it can arise; it is skipped elsewhere for that reason).
- `worker-git-validators.test.ts`: tables for the key, branch, remote and revision validators.
- `worker-git-gate-unit.test.ts`: calls on one worktree are serialized, and every Git call of the activities takes the guarded path.

## Open

- `C22`: `GIT_NO_REPLACE_OBJECTS` in the remote call is observable only by a push from a repository that holds replace refs. No test was
  written; it is a defence in depth next to the sealed shell repository (backlog).
- The environment constants of the proxy and adapters under `factory/adapters` are other allowlists and were not part of this run.

## Table

Ids: `E` environment of a Git child, `A` forbidden Git operations, `N` network subcommands and NUL, `L` lock modes, `C` config guard,
`B` rollback, `P` path validation, `V01` to `V10` input validators, `G` gate, `V11` and up the agent environment allowlist.
In the After column the same mutation was re-run against the new test.

Counts: caught before=51 gaps=49 closed=62 equivalent/redundant=6 notRun=19

| Id | Guard | Mutation | Before | Failing test before | After the new tests | Note |
|---|---|---|---|---|---|---|
| E01 | hardenedEnv: only PASSTHROUGH_ENV names reach a Git child | start from the whole base environment | CAUGHT | the environment is an allowlist: worker secrets never pass, the credential only  |  |  |
| E02 | hardenedEnv: inherited credential.helper is reset | no reset entry | SURVIVED |  | CAUGHT by: with no credential the only environment config entry empties credentia (tests/worker-git-credential-reset.test.ts) |  |
| E03 | hardenedEnv: no system git config | GIT_CONFIG_NOSYSTEM 1 -> 0 | CAUGHT | createWorktree refuses an escaping key and cleanup refuses paths outside the wor |  |  |
| E04 | hardenedEnv: no global git config | GIT_CONFIG_GLOBAL removed | CAUGHT | createWorktree refuses an escaping key and cleanup refuses paths outside the wor |  |  |
| E05 | hardenedEnv: no system attributes | GIT_ATTR_NOSYSTEM removed | SURVIVED |  | CAUGHT by: every fixed setting has its value, whatever the base environment names (tests/worker-git-guards-gaps.test.ts) |  |
| E06 | hardenedEnv: no terminal prompt | GIT_TERMINAL_PROMPT 0 -> 1 | CAUGHT | the environment is an allowlist: worker secrets never pass, the credential only  |  |  |
| E07 | hardenedEnv: no askpass program | GIT_ASKPASS removed | SURVIVED |  | CAUGHT by: GIT_ASKPASS and SSH_ASKPASS are empty whatever the base environment na (tests/worker-git-guards-gaps.test.ts) |  |
| E08 | hardenedEnv: no ssh askpass program | SSH_ASKPASS removed | SURVIVED |  | CAUGHT by: GIT_ASKPASS and SSH_ASKPASS are empty whatever the base environment na (tests/worker-git-guards-gaps.test.ts) |  |
| E09 | hardenedEnv: no pager | GIT_PAGER removed | SURVIVED |  | CAUGHT by: every fixed setting has its value, whatever the base environment names (tests/worker-git-guards-gaps.test.ts) |  |
| E10 | hardenedEnv: no editor | GIT_EDITOR removed | SURVIVED |  | CAUGHT by: every fixed setting has its value, whatever the base environment names (tests/worker-git-guards-gaps.test.ts) |  |
| E11 | hardenedEnv: no optional locks | GIT_OPTIONAL_LOCKS removed | SURVIVED |  | CAUGHT by: every fixed setting has its value, whatever the base environment names (tests/worker-git-guards-gaps.test.ts) |  |
| E12 | hardenedEnv: ssh never asks | GIT_SSH_COMMAND removed | SURVIVED |  | CAUGHT by: every fixed setting has its value, whatever the base environment names (tests/worker-git-guards-gaps.test.ts) |  |
| E13 | hardenedEnv: fixed locale | LC_ALL removed | SURVIVED |  | CAUGHT by: every fixed setting has its value, whatever the base environment names (tests/worker-git-guards-gaps.test.ts) |  |
| E14 | hardenedEnv: credential reaches the child only when given | credential names set from a missing credential too | CAUGHT | the environment is an allowlist: worker secrets never pass, the credential only  |  |  |
| A01 | assertAllowedGit: reset --hard | --hard no longer refused | CAUGHT | reset --hard, branch delete and every force push form are refused before Git run |  |  |
| A02 | assertAllowedGit: reset --merge | --merge no longer refused | not run |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A03 | assertAllowedGit: reset --keep | --keep no longer refused | SURVIVED |  | CAUGHT by: reset --keep, like --hard and --merge, is refused (tests/worker-git-guards-gaps.test.ts) |  |
| A04 | assertAllowedGit: branch -d/-D by letter group | short delete flags no longer refused | CAUGHT | reset --hard, branch delete and every force push form are refused before Git run |  |  |
| A05 | assertAllowedGit: branch --delete | --delete no longer refused for branch | CAUGHT | reset --hard, branch delete and every force push form are refused before Git run |  |  |
| A06 | assertAllowedGit: branch -M (forced rename) | -M no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A07 | assertAllowedGit: branch --force | branch --force no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A08 | assertAllowedGit: update-ref -d | update-ref -d no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A09 | assertAllowedGit: clean | clean no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A10 | assertAllowedGit: push --force | --force no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A11 | assertAllowedGit: push --force-with-lease | --force-with-lease no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A12 | assertAllowedGit: push --force-with-lease=<ref> | --force-with-lease= form no longer refused | not run |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A13 | assertAllowedGit: push --force-if-includes | --force-if-includes no longer refused | not run |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A14 | assertAllowedGit: push --mirror | --mirror no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A15 | assertAllowedGit: push --delete | push --delete no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A16 | assertAllowedGit: push --prune | --prune no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A17 | assertAllowedGit: push -f (short flag group) | -f no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A18 | assertAllowedGit: refspec starting with + | +refspec no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A19 | assertAllowedGit: refspec ':ref' (delete) by startsWith | startsWith(':') removed (the regex alternative sta | SURVIVED |  | still survives | redundant pair with A21: either check alone keeps the refusal; both removed together are caught (A19+21) |
| A20 | assertAllowedGit: refspec 'src:+dst' | ':+' no longer refused | SURVIVED |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A21 | assertAllowedGit: refspec ':ref' by regex (second form of the same che | /^:/ alternative removed (startsWith(':') stays) | SURVIVED |  | still survives | redundant pair with A19 (see there) |
| A22 | assertAllowedGit: worktree remove --force | --force no longer refused | CAUGHT | 'runGit' still refuses a forced worktree removal and a branch delete; only the r |  |  |
| A23 | assertAllowedGit: worktree remove -f | -f no longer refused | not run |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A24 | assertAllowedGit: worktree remove -ff | -ff no longer refused | not run |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A25 | assertAllowedGit: worktree remove (whole line) | check removed | CAUGHT | 'runGit' still refuses a forced worktree removal and a branch delete; only the r |  |  |
| A26 | assertAllowedGit: reset (whole line) | check removed | not run |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A27 | assertAllowedGit: branch (whole line) | check removed | not run |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| A28 | assertAllowedGit: push (whole block) | check removed | not run |  | CAUGHT by: every form that discards work, deletes a ref or forces a push is refus (tests/worker-git-guards-gaps.test.ts) |  |
| N01 | runGit refuses network subcommands | check disabled | SURVIVED |  | CAUGHT by: runGit refuses every network subcommand before it looks at the reposit (tests/worker-git-guards-gaps.test.ts) |  |
| N02 | runRemoteGit allows only push and ls-remote | check disabled | SURVIVED |  | CAUGHT by: runRemoteGit runs only push and ls-remote (tests/worker-git-guards-gaps.test.ts) |  |
| N03 | runGit: NUL in an argument | check disabled | SURVIVED |  | CAUGHT by: runGit (tests/worker-git-guards-gaps.test.ts) |  |
| N04 | runRemoteGit: NUL in an argument | check disabled | SURVIVED |  | CAUGHT by: runRemoteGit (tests/worker-git-guards-gaps.test.ts) |  |
| L01 | gitAccess: unknown subcommands take the exclusive lock | default shared | CAUGHT | runGit takes the lock itself: a Git write waits for a Git read in progress and a |  |  |
| L02 | gitAccess: no subcommand is exclusive | undefined subcommand shared | CAUGHT | every call that may write the config, refs or worktree registry is exclusive, un |  |  |
| L03 | gitAccess: config without a getter flag is exclusive | config always shared | CAUGHT | 12 worktrees created at the same time all succeed, each with its identity and ba |  |  |
| L04 | gitAccess: worktree add/remove is exclusive | worktree always shared | CAUGHT | every write of shared state in the preparations takes the exclusive lock of the  |  |  |
| L05 | gitAccess: symbolic-ref with a second name or -d is exclusive | symbolic-ref always shared | CAUGHT | every call that may write the config, refs or worktree registry is exclusive, un |  |  |
| C01 | configKeyAllowed: unknown keys refused | everything allowed | CAUGHT | filter.clean written by the agent makes the operation refuse before any program  |  |  |
| C02 | configKeyAllowed: plain keys on an allowlist | any plain key allowed | CAUGHT | diff.external written by the agent makes the operation refuse before any program |  |  |
| C03 | configKeyAllowed: empty subsection refused | check removed | SURVIVED |  | CAUGHT by: refuses an empty branch subsection (tests/worker-git-config-keys.test.ts) |  |
| C04 | configKeyAllowed: factoryworktree.owner shape | any value allowed | SURVIVED |  | CAUGHT by: refuses a factory worktree key that is not owner (tests/worker-git-config-keys.test.ts) |  |
| C05 | configKeyAllowed: remote must be a configured one | unknown remote allowed | SURVIVED |  | CAUGHT by: refuses a remote the worker does not know (tests/worker-git-config-keys.test.ts) |  |
| C06 | configKeyAllowed: remote url equals the configured one | any url allowed | CAUGHT | remote.origin.url written by the agent makes the operation refuse before any pro |  |  |
| C07 | configKeyAllowed: remote fetch refspec is the standard one | any refspec allowed | SURVIVED |  | CAUGHT by: refuses a remote fetch refspec other than the standard one (tests/worker-git-config-keys.test.ts) |  |
| C08 | configKeyAllowed: other remote.* keys (pushurl, proxy, ...) refused | other remote keys allowed | not run |  | CAUGHT by: refuses a remote pushurl (tests/worker-git-config-keys.test.ts) |  |
| C09 | configKeyAllowed: branch.factorybase is a full hash | any value allowed | not run |  | CAUGHT by: refuses a branch base that is not a full hash (tests/worker-git-config-keys.test.ts) |  |
| C10 | configKeyAllowed: branch.factoryworktree shape | any value allowed | not run |  | CAUGHT by: refuses a branch worktree identity of the wrong shape (tests/worker-git-config-keys.test.ts) |  |
| C11 | configKeyAllowed: branch.remote is a configured remote | any value allowed | not run |  | CAUGHT by: refuses a branch remote the worker does not know (tests/worker-git-config-keys.test.ts) |  |
| C12 | configKeyAllowed: branch.merge is a heads ref | any value allowed | not run |  | CAUGHT by: refuses a branch merge that is not a heads ref (tests/worker-git-config-keys.test.ts) |  |
| C13 | configKeyAllowed: other branch.* keys refused | other branch keys allowed | not run |  | CAUGHT by: refuses another branch key (tests/worker-git-config-keys.test.ts) |  |
| C14 | configKeyAllowed: other sections refused | other sections allowed | not run |  | CAUGHT by: refuses a section with a subsection that is a program driver (tests/worker-git-config-keys.test.ts) |  |
| C15 | assertConfigSafe: redirected .git refused | check disabled | SURVIVED |  | CAUGHT by: a .git pointer redirected to another repository is refused even when t (tests/worker-git-repo-guards.test.ts) |  |
| C16 | assertConfigSafe: a disallowed key refused | check disabled | CAUGHT | filter.clean written by the agent makes the operation refuse before any program  |  |  |
| C17 | assertConfigSafe: only file entries are checked (command line is the w | command-line entries checked too | CAUGHT | filter.clean written by the agent makes the operation refuse before any program  |  |  |
| C18 | assertConfigSafe: repoRoot must be the top-level directory | check disabled | SURVIVED |  | CAUGHT by: a registered repoRoot that is not a top-level repository is refused (r (tests/worker-git-repo-guards.test.ts) |  |
| C19 | assertConfigSafe: no repository at the cwd is RepoMissing | check disabled | SURVIVED |  | CAUGHT by: a call in a folder that is no Git repository is RepoMissing, not anoth (tests/worker-git-repo-guards.test.ts) |  |
| C20 | runRemoteGit: repoRoot must be the top-level directory | check disabled | SURVIVED |  | CAUGHT by: a registered repoRoot that is not a top-level repository is refused (r (tests/worker-git-repo-guards.test.ts) |  |
| C21 | sealedShell: config and HEAD rewritten when they differ | no rewrite | CAUGHT | the keys the factory itself writes, and a normal upstream setup, pass |  |  |
| C22 | runRemoteGit: the repository's objects only as alternates, no replace  | GIT_NO_REPLACE_OBJECTS removed | SURVIVED |  | still survives | OPEN GAP: GIT_NO_REPLACE_OBJECTS only matters for a push of a repository that holds replace refs; no test of it was written (backlog) |
| B01 | rollback: remove-worktree never the root itself | rel === '' allowed | CAUGHT | a rollback removes only a worktree inside the worktrees root, and deletes a bran |  |  |
| B02 | rollback: remove-worktree never a path outside the root (..) | '..' allowed | SURVIVED |  | CAUGHT by: the root itself, its parent and a sibling are refused (tests/worker-git-rollback-guards.test.ts) |  |
| B03 | rollback: remove-worktree never a path under ../ | ../x allowed | CAUGHT | a rollback removes only a worktree inside the worktrees root, and deletes a bran |  |  |
| B04 | rollback: remove-worktree never an absolute relative path (other drive | isAbsolute removed | SURVIVED |  | CAUGHT by: a path on another drive is refused (tests/worker-git-rollback-guards.test.ts) |  |
| B05 | rollback: delete-branch only at a full commit id | FULL_HASH test removed | CAUGHT | a rollback removes only a worktree inside the worktrees root, and deletes a bran |  |  |
| B06 | rollback: delete-branch never at the all-zero id | all-zero test removed | CAUGHT | a rollback removes only a worktree inside the worktrees root, and deletes a bran |  |  |
| P01 | resolveInside: empty path | empty/non-string check removed | CAUGHT | dot-dot and absolute paths outside the root are refused, inside ones resolve |  |  |
| P02 | resolveInside: NUL in the path | NUL check removed | SURVIVED |  | CAUGHT by: a path with a NUL byte is a PathEscape of the validator, not an error  (tests/worker-git-repo-guards.test.ts) |  |
| P03 | resolveInside: lexical escape | check disabled | SURVIVED |  | still survives | redundant with P05: an escaping path is also refused by the final real-path check |
| P04 | resolveInside: dangling link | check disabled | CAUGHT | a link (junction on Windows) pointing out of the root is refused, also as a midd |  |  |
| P05 | resolveInside: link resolving outside | check disabled | CAUGHT | a link (junction on Windows) pointing out of the root is refused, also as a midd |  |  |
| V01 | validateKey: pattern | KEY_RE not tested | CAUGHT | createWorktree refuses an escaping key and cleanup refuses paths outside the wor |  |  |
| V02 | validateKey: '..' in a key | check removed | not run |  | CAUGHT by: refuses "a..b" (tests/worker-git-validators.test.ts) |  |
| V03 | validateBranch: pattern (never starts with - + : /) | BRANCH_RE not tested | CAUGHT | remote must be a configured name, never a URL |  |  |
| V04 | validateBranch: '..' | check removed | not run |  | CAUGHT by: refuses "a..b" (tests/worker-git-validators.test.ts) |  |
| V05 | validateBranch: '.lock' endings | check removed | not run |  | still survives | redundant with the per-component .lock check next to it |
| V06 | validateBranch: HEAD | check removed | SURVIVED |  | CAUGHT by: refuses "HEAD" (tests/worker-git-validators.test.ts) |  |
| V07 | validateRemoteName: a name, never a URL | check disabled | SURVIVED |  | CAUGHT by: refuses "" (tests/worker-git-validators.test.ts) |  |
| V08 | validateRev: leading '-' | check removed | SURVIVED |  | CAUGHT by: refuses "-x" (tests/worker-git-validators.test.ts) |  |
| V09 | validateRev: special characters | check removed | SURVIVED |  | CAUGHT by: refuses "a b" (tests/worker-git-validators.test.ts) |  |
| V10 | validateRev: '..' | check removed | not run |  | CAUGHT by: refuses "a..b" (tests/worker-git-validators.test.ts) |  |
| G01 | gate: a live run refuses the call | attach no longer refuses | CAUGHT | a run that is alive refuses every Git call and Git is not called |  |  |
| G02 | gate: an unreadable run refuses the call | unclear no longer refuses | CAUGHT | a process table that cannot be read refuses the call |  |  |
| G03 | gate: a unit not verified dead refuses the call | check disabled | CAUGHT | a kill that does not take refuses the call: dead is verified, never assumed |  |  |
| G04 | gate: the unit of an ended run is killed before Git | endUnit not called | CAUGHT | a finished run whose unit is still there is killed first, then Git runs |  |  |
| G05 | gate: every run of the worktree is verified | verification loop removed | CAUGHT | a run that is alive refuses every Git call and Git is not called |  |  |
| G06 | gate: calls on one worktree are serialized | work runs at once | SURVIVED |  | CAUGHT by: a second call starts only after the first has ended, and a different w (tests/worker-git-gate-unit.test.ts) |  |
| G07 | gate: a failed call does not block the next one | next runs only after success | SURVIVED |  | still survives | equivalent mutant: the tail the next call waits on never rejects, so the second argument is redundant |
| G08 | gated Git: a worktree the worker did not prepare is refused | check disabled | CAUGHT | a worktree the worker did not prepare is refused |  |  |
| G09 | gated Git: prepare goes through the gate | guarded -> exclusive | SURVIVED |  | CAUGHT by: prepare, baseline, changes, commitLeftovers, publish and cleanup each  (tests/worker-git-gate-unit.test.ts) |  |
| G10 | gated Git: baseline goes through the gate | guarded -> exclusive | CAUGHT | a run that is alive refuses every Git call and Git is not called |  |  |
| G11 | gated Git: changes goes through the gate | guarded -> exclusive | CAUGHT | a run that is alive refuses every Git call and Git is not called |  |  |
| G12 | gated Git: commitLeftovers goes through the gate | guarded -> exclusive | SURVIVED |  | CAUGHT by: prepare, baseline, changes, commitLeftovers, publish and cleanup each  (tests/worker-git-gate-unit.test.ts) |  |
| G13 | gated Git: publish goes through the gate | guarded -> exclusive | CAUGHT | a run that is alive refuses every Git call and Git is not called |  |  |
| G14 | gated Git: cleanup goes through the gate | guarded -> exclusive | CAUGHT | a run that is alive refuses every Git call and Git is not called |  |  |
| V11 | agent env: only the allowlist and envAllow names are copied | every base variable copied | CAUGHT | only allowlisted names are copied; a canary secret and unknown names are absent |  |  |
| V12 | agent env: denied names are dropped from envAllow | filter removed | CAUGHT | the denied families never reach the agent: not from the base, not from envAllow, |  |  |
| V13 | agent env: denied names are dropped from literals | check removed | CAUGHT | the denied families never reach the agent: not from the base, not from envAllow, |  |  |
| V14 | agent env: CLAUDE prefix denied | prefix removed | CAUGHT | the denied families never reach the agent: not from the base, not from envAllow, |  |  |
| V15 | agent env: ANTHROPIC_ prefix denied | prefix removed | CAUGHT | the denied families never reach the agent: not from the base, not from envAllow, |  |  |
| V16 | agent env: TELEGRAM_HUB_ prefix denied | prefix removed | CAUGHT | the denied families never reach the agent: not from the base, not from envAllow, |  |  |
| V17 | agent env: denied prefixes match in any case | no upper-casing | CAUGHT | the denied families never reach the agent: not from the base, not from envAllow, |  |  |
| V18 | agent env: names match case-insensitively on Windows | key() keeps the case | CAUGHT | on Windows names match case-insensitively and a literal replaces the differently |  |  |
| V19 | agent env: a literal replaces a copied variable of any case | replacement removed | CAUGHT | on Windows names match case-insensitively and a literal replaces the differently |  |  |
| V20 | agent env: the base allowlist holds no secret-bearing name | AWS_SECRET_ACCESS_KEY added to the base list | CAUGHT | only allowlisted names are copied; a canary secret and unknown names are absent |  |  |
| V21a | check runner (before the new test): the check gets the agent allowlist | whole base environment passed | CAUGHT | the agent and the check see the allowlisted names only | n/a | caught by worker-activities.test.ts, so no new test was needed |
