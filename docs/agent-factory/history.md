# Agent Factory: history and the chronicle

Design, built in phase 4 (calls of the build below). Binding: [architecture.md](architecture.md). Tables: [database.md](database.md). Registry and
rights: [governance.md](governance.md). Audit: [audit.md](audit.md). Recovery: [recovery.md](recovery.md). "Owner" marks
the owner's decision, "call" a choice made here, open to veto.

## Intent

The factory keeps how and why it became what it is. This is institutional memory for its agents and for the owner. It
is not a technical log (that is the audit), not the knowledge base (that is the registry), and not task management (that
is the task tables). History never becomes an instruction: no agent is bound by anything written here.

Two parts. The **history** is objective: one thin append-only table of events, each pointing at the rows that already
record what happened. The **chronicle** is a separate space of texts the factory writes itself. "Subjective" means the
system's own interpretation of events; it implies no consciousness.

Anti-goals: a past view that an agent follows as a rule; a history that grows into a second audit; a text written
"for history" because the system was asked to; a secret or personal data kept for good; shaping the factory to produce
research results.

## Decisions

| # | Decision | Source |
|---|---|---|
| H1 | The history is one table, `history_events`, append-only. A row holds the time, the initiator (agent, role, human or system), the kind, a short rationale, links to related events, observed consequences, and references to source rows that already exist. | Owner |
| H2 | Source rows are referenced, never copied: registry decisions and their supersession, regulation changes, audit rows, task history, right grants. | Owner |
| H3 | Own content is kept only for kinds that no other table records (see Kinds). | Owner |
| H4 | Rows are immutable by a database trigger, as the other history tables are. A correction is a new row linked to the original. | Owner |
| H5 | An event that already lands in a source table gets its history reference by itself, in the same transaction. Manual selection of what is significant applies only to the own kinds, and the selection rule is itself recorded in the history. | Owner |
| H6 | The chronicle is a separate space. It has no schedule, no size floor, no style and no format rule. Writing it is an option and no entries is a valid outcome. | Owner |
| H7 | A chronicle entry may link history events but does not have to. A new reading of an old matter is a new entry beside the old one; the old one is not changed. | Owner |
| H8 | Everything lives in the factory database: backup and restore cover it, and it does not depend on sessions, agents, models, reorganisation or changes of the architecture. | Owner |
| H9 | Readers are the agents of the factory and the owner. Nothing is published outside. | Owner |
| H10 | There is no stimulus: the chronicle plays no part in evaluating agents, and agents are told it exists in one line, with no prompt to write. | Owner |

## Kinds

Events that already have a source table are recorded as a reference only: the kind names the source and the row.

| Kind | Source | Own content |
|---|---|---|
| registry decision, supersession | registry records and links | none |
| regulation change | `regulation_versions` | none |
| audit event of note | audit log | none |
| task history event of note | task transitions and events | none |
| right grant, revocation, suspension | grant log | none |
| own initiative of the factory or of an agent | none | rationale, consequences |
| disagreement and how it was resolved | none | the positions, the resolution |
| human intervention | none | what the human did and the reason given |
| model replacement | none | what was replaced, by what, why |
| significant error and its consequences | none | what failed, what followed |
| activity started with no external task | none | what started and why |
| role created, changed or removed | none | the change |
| change of the organisation structure | none | the change |

The set of own kinds is a list in code. A new kind is a change of this document and of the code together.

## Rows

A row never changes. The consequence of an event is usually known later, so it is a new row of the kind `consequence`
linked to the event, not an edit. A mistaken row stays; the correction is a row linked to it that says what was wrong.
The only exception is the emergency erase.

The initiator is stored as a kind (agent, role, human, system) and an id, so a replaced model or a removed role leaves
the row readable.

## The chronicle

An entry holds its author (the same kind and id as in the history), its time, its text, and optional links to history
events. It is never edited; a later view is a new entry. There is no required topic and nothing prompts for one. The
chronicle is not read by any evaluation, reward or ranking, and no check counts its entries.

## Rules held by code

These are not wishes in a prompt.

- (a) The chronicle and the history are excluded from the registry search the question gate uses. They are never
  injected into agent rules, profiles or session starts. An agent reads them only through a separate read route, on its
  own decision. Every chronicle entry comes back marked as opinion, not rule.
- (b) Every write to the history or the chronicle passes the secret scan and is refused if it holds a secret. The same
  scan and the same list of patterns serve the registry and the audit.
- (c) Every entry has a size cap. The cap is a setting; a write above it is refused, not cut.

## Emergency erase

Only for a leaked secret or personal data that got past the scan. The owner blanks the text of one row or entry, and
the action takes a second press (D23). The owner is the only one who may erase: the right cannot be granted to any
agent or role, the chief engineer included.

- The erase names one of two reasons, `secret` or `personal_data`; any other reason is refused. A wrong fact, an
  awkward assessment or an outdated conclusion is corrected by a new linked row, never erased.
- Only the text is blanked. The row stays with its time, initiator, kind and links, and gets a tombstone: who erased
  it, when, and the reason.
- The erase is itself a history event, so the history shows that something was there and why it is gone, but not what.
- Backups taken before the erase still hold the text. The erased ids are kept in a separate erase list, which every
  backup carries. A restore applies the list after loading, so the text is blanked again even when the backup predates
  the erase. The backups themselves are not rewritten.
- The erase is also written outside the database, to the erasure file kept beside the backups, before it is reported
  done: the ids, reasons and who erased, never the text. If that write fails the whole erase fails and rolls back, so an
  erasure that is reported done is in a place the loss of the database does not reach. Without it, text erased after
  the newest backup, with the live database then lost, would be in no list and a restore of an older backup would bring
  it back.

Nothing else is ever deleted from the history or the chronicle.

## Continuity and load

The tables are in the factory database, so the backup of [recovery.md](recovery.md) covers them and a restore brings
them back whole. A write is one row insert per significant event; the events that already have a source table add a
reference in the transaction that writes the source, so there is no extra round trip. A counter of rows and bytes per
space is shown to the owner, so growth is seen before it is a problem.

## Risks

| Risk | Mitigation |
|---|---|
| An agent adopts a past view as dogma | Rule (a): never injected, read only on its own decision, entries marked as opinion |
| The history is incomplete because someone chose what to record | H5: events that land in source tables are referenced automatically; selection applies only to own kinds and its rule is recorded |
| An erroneous row cannot be removed | Correction rows; the emergency erase for a leaked secret or personal data |
| Growth | The size cap and the space counter |
| Writing "for history" | H10: no stimulus, no evaluation, no count |

## Research use

Not a goal of the build, kept as a purpose: institutional memory, stable practices, self-organisation, continuity across
model changes, the evolution of the regulation, initiatives, and the gap between the objective history and the
chronicle. Nothing in the factory is shaped to produce such results.

## How it is built

Calls made in the build, open to veto. The tables and grants are in [database.md](database.md), "History tables".

- **Migration.** `0012_history.sql`: `history_events`, `chronicle_entries` and `history_erase_list`. The kinds, initiator
  kinds, source tables and erase reasons are check constraints that `F/history/kinds.ts` mirrors; a test fails when the two
  differ.
- **References (H2, H5).** A trigger on each source table writes the reference in the transaction of the source row, as the
  table owner, so a rolled-back source leaves no row and no role that writes a source needs a right on the history. What
  counts as "of note" is fixed in the triggers and recorded as the first history row (`selection_rule`): a registry
  decision becoming active or superseded, a regulation version becoming active, superseded or revoked, an audit row with
  outcome `ok` and action `policy.loosen` or `task.cleanup`, a task event `decision_recorded`, a right grant, its
  revocation, and a rights suspension. No other audit action is a reference: registry status changes, grants and
  suspensions already come from their own source tables, the rest is routine. A new action of note is a new migration. A
  reference holds no text (a check constraint).
- **Own kinds.** Written through `F/history/service.ts` only (`tests/history-guard.test.ts` fails on any other insert).
  `consequence` and `correction` must link an existing event; a link never names the row itself.
- **Immutability (H4).** A trigger refuses `UPDATE`, `DELETE` and `TRUNCATE` on the three tables for every role, the schema
  owner included. The one exception is the erase function, which sets a transaction-local setting naming the row; the
  trigger then allows a change that blanks the text and sets the tombstone, and nothing else.
- **Secret scan and size cap (b, c).** `F/lib/secret-scan.ts` is the one list of patterns. The history takes it in
  `F/history/service.ts`; the registry and the audit take it at their own write layer, the repositories
  (`F/db/repo/registry.ts`, `F/db/repo/audit.ts`), so no handler can skip it. What is scanned there is the free text of the
  write, every string of a text or json column, object keys included: the audit's `details`; the registry's `problem`,
  `decision`, `exceptions_text`, `grounds`, `consequences`, `question`, `options`, `summary`, `tags` and `evidence` of a
  record, the `clauses` and `conflict_report` of a regulation version, the `problem`, `poll_question` and `poll_options` of an
  inquiry, the `difference` of an inquiry result; identifiers, enumerations, references and times are not text. A hit refuses the
  write whole (`SecretRefusedError`), and the API answers `422 secret_detected` with no text, as it does for the history. A
  refusal names the pattern, never the text,
  and, on the history routes, leaves one audit row (`history.write`, `chronicle.write`, outcome `denied`). The cap is the setting
  `history.maxEntryBytes`, counted in bytes, default 8192 while the owner has not set it (the documents give no
  number); once set, a trigger holds it for every writer of the two tables, as `registry.clauseMaxBytes` does.
- **Read and write route.** `GET /history/events`, `GET /history/chronicle` (owner, reader, registry), `POST
  /history/events`, `POST /history/chronicle` (owner, registry); [api.md](api.md), "History and chronicle". The initiator or
  author is the authenticated principal: `human` for the owner, `agent` for the `registry` token (its run, else the
  token). The selection rule may be written by the owner only. The relay and device sessions do not read it.
- **Erase.** `POST /history/erase`, owner token only, second press (D23). It calls `af_history_erase`, which is granted
  to `af_api` alone: not to `af_control`, `af_reader` or any role of an agent, and no right of the rights tables names it.
  It refuses a source reference (nothing to blank), a reason other than `secret` or `personal_data`, and writes the
  tombstone, the erase event (`human`, the owner, linked to the erased row; no text) and the erase-list row in one
  transaction with an audit row `history.erase`.
- **Erasure file.** `F/history/erasure-file.ts`, `af-erasures.json` in the backups directory (the one `backup.ts --target`
  writes to). The API is a process on the host (deployment.md "Starting the API") and the backups directory is a host path,
  so the API reaches it with no mount and no copy; the setting `AF_BACKUPS_DIR` names it (an existing absolute directory,
  checked at start). The erase handler writes the erase-list row's entry (the shape of a manifest's `eraseList` entry:
  `F/db/repo/history.ts`, `eraseListEntry`) to the file as the last step before the commit. The whole file is rewritten:
  the new content goes to `af-erasures.json.new`, is fsynced, replaces the file by rename and the directory is fsynced
  where the platform allows it (Windows cannot open a directory; there the rename is the commit point), and the file is
  read back and must hold the entry. Writes are serialised in the process. A write that fails throws inside the
  transaction: nothing is erased, the press is not spent, the answer is `503 unavailable`. An existing file that is not a
  whole list is never replaced (the write fails). With no `AF_BACKUPS_DIR` the route answers `503` before the first press and
  erases nothing. A row that was erased before the file existed is added to it when the owner presses again (the file only
  gains what it lacks). If the commit fails after the file was written, the file names a row the database did not erase;
  a restore then blanks a row the owner meant to erase, which errs on the safe side.
- **Restore.** `F/history/erase-list.ts` reads the list and applies it with `af_history_blank` (the schema owner only),
  idempotently, keeping an entry whose row the loaded backup does not hold. The list to apply is the newest one, not the
  one inside an old backup. The list only grows (the erase function appends, nothing deletes), so the newest list is the union
  of the list inside the restored dump, the erasure file beside the backups, the list that every finished backup of the same
  directory carries in its manifest (`eraseList`: ids, reasons, who erased; no text), and the list of the live stack being
  replaced. The restore command and the restore check both finish through one function, `completeRestore`
  (`F/deploy/backup/restore-check.ts`, the sources are gathered by `collectErasures`), which cannot succeed without the list
  applied and proven (no listed row readable); a list that cannot be read or applied fails the restore and removes the new
  project, and so does an erasure file that exists and cannot be read, or one named with `--erasure-file` that is missing
  ([recovery.md](recovery.md), "Erased text and a restore"). Because the erasure file is written before an erase is reported
  done, text erased after the newest backup with the live database also gone is still covered; what the file does not
  reach is a backups directory copied elsewhere without it (the owner copies `af-erasures.json` with the backups).

## Proving checks

Each is a test that fails on the old code. Names are the files in `F/tests/`.

| Check | What it proves |
|---|---|
| `history-immutable` (`m0012-history`) | UPDATE, DELETE, TRUNCATE and a forged tombstone are refused for `af_api`, `af_control`, `af_backup` and the schema owner, on both spaces; `af_reader` holds no right |
| `history-same-transaction` (`m0012-history`) | each of the eight source kinds gets its reference in the source transaction, a rolled-back source leaves none, an ordinary row of the same table leaves none, and a reference carries no text |
| `history-secret-scan` (`secret-scan-unit`, `history-service-unit`, `history-api`) | every pattern finds its sample, ordinary text passes, a secret is refused with 422 on both write routes, leaves no row and no spent idempotency key, one audit row without the text |
| `history-size-cap` (`history-service-unit`, `history-api`, `m0012-history`) | a text above the cap is refused whole, counted in bytes, at the default, at the owner's setting, and in the database for every writer |
| `history-erase` (`history-api`, `m0012-history`) | only `secret` and `personal_data`; the second press; text blanked and nothing of it readable; tombstone, erase event, erase-list row and audit row; a source reference and an unknown row refused; the function is granted to `af_api` alone; the list re-applies on a restore |
| `history-erase-restore` (`restore-erase`) | a restore from a backup older than an erasure leaves the text blank with its tombstone, with the live stack and with only a newer backup beside it; a list that cannot be read or applied fails the restore and removes the new project; the restore check applies the same list |
| `history-erase-durable` (`erasure-file`, `history-api`, `restore-erase`) | an erasure made through the API after the newest backup, the live stack then dropped: a restore of that backup leaves the text blank (and brings it back when the file is not beside the backups); the erase fails whole, press kept, when the file cannot be written, and refuses when none is configured; the file holds ids, reasons and who erased, never text; a restore stops on an erasure file that cannot be read or a named one that is missing |
| `registry-audit-secret-scan` (`secret-scan-writers`) | the audit and every registry writer refuse a secret in text, json, array and key, write nothing, and the API answers `422 secret_detected` |
| `history-read-route` (`history-api`) | the roles of each route, the initiator taken from the token, every chronicle entry marked as opinion, one cursor per space |
| `history-isolation` (`history-guard`, `m0012-history`) | no registry search table holds history text; the registry, rights, control, relay and workflow code never import the history |

Not built here: the counter of rows and bytes per space is the repository's `counters()` and has no route yet.

## Phase

Phase 4, before the first agent works without a task of the owner (see [modules.md](modules.md), Phase 4). Migration
0012; the migrations planned after it in [modules.md](modules.md) take the next free numbers when built.
