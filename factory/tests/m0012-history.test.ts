import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import type { Sql } from "postgres";
import { migrate } from "../db/migrate.ts";
import { ERASE_REASONS, HISTORY_KINDS, INITIATOR_KINDS, SOURCE_KINDS, SOURCE_TYPES } from "../history/kinds.ts";
import { connectBench, databaseBench, jsonb } from "./database-bench.ts";

const bench = databaseBench(import.meta.url);

type Tx = Sql;
// A source row and the history row the database must write for it in the same transaction (history.md H5).
interface SourceCase {
	name: string;
	kind: string;
	type: string;
	// Writes the source row in the open transaction and returns its id.
	fire: (tx: Tx) => Promise<string>;
	// Writes a source row of the same table that is not "of note": no history row.
	quiet: (tx: Tx) => Promise<string>;
}

const grantRows = async (tx: Tx): Promise<{ grant: string; request: string }> => {
	const owner = randomUUID(), task = randomUUID(), request = randomUUID(), confirmation = randomUUID(), answer = randomUUID();
	await tx`INSERT INTO owners (id) VALUES (${owner})`;
	await tx`INSERT INTO tasks (id, depth) VALUES (${task}, 0)`;
	await tx`INSERT INTO right_requests (id, task_id, handling_task_id, participant, action, target, conditions, request_hash) VALUES (${request}, ${task}, ${task}, 'participant', 'read', 'example', '{}'::jsonb, 'hash')`;
	await tx`INSERT INTO right_answers (id, request_id, step, step_kind, answer) VALUES (${randomUUID()}, ${request}, 1, 'code', 'call_owner')`;
	await tx`INSERT INTO confirmations (id, actor_id, target_id, request_hash, expires_at) VALUES (${confirmation}, ${owner}, ${request}, 'hash', now() + interval '1 hour')`;
	await tx`INSERT INTO right_answers (id, request_id, step, step_kind, answer, owner_act_ref) VALUES (${answer}, ${request}, 2, 'owner', 'grant', ${confirmation})`;
	const [grant] = await tx<{ id: string }[]>`SELECT id FROM right_grants WHERE answer_id = ${answer}`;
	return { grant: grant!.id, request };
};

const sourceCases: SourceCase[] = [
	{
		name: "a registry decision becoming active",
		kind: "registry_decision",
		type: "registry_records",
		fire: async (tx) => {
			const id = randomUUID();
			await tx`INSERT INTO registry_records (id, kind, status) VALUES (${id}, 'decision', 'draft')`;
			await tx`UPDATE registry_records SET status = 'active' WHERE id = ${id}`;
			return id;
		},
		quiet: async (tx) => {
			// A decision that stays a draft is not yet a decision of the registry: nothing to reference.
			const id = randomUUID();
			await tx`INSERT INTO registry_records (id, kind, status) VALUES (${id}, 'decision', 'draft')`;
			return id;
		},
	},
	{
		name: "a registry record superseded",
		kind: "registry_supersession",
		type: "registry_records",
		fire: async (tx) => {
			const id = randomUUID();
			await tx`INSERT INTO registry_records (id, kind, status) VALUES (${id}, 'decision', 'draft')`;
			await tx`UPDATE registry_records SET status = 'active' WHERE id = ${id}`;
			await tx`UPDATE registry_records SET status = 'superseded' WHERE id = ${id}`;
			return id;
		},
		quiet: async (tx) => {
			const id = randomUUID();
			await tx`INSERT INTO registry_records (id, kind, status) VALUES (${id}, 'decision', 'draft')`;
			await tx`UPDATE registry_records SET status = 'rejected' WHERE id = ${id}`;
			return id;
		},
	},
	{
		name: "a regulation version revoked",
		kind: "regulation_change",
		type: "regulation_versions",
		fire: async (tx) => {
			const id = randomUUID();
			await tx`INSERT INTO regulation_versions (id, status) VALUES (${id}, 'draft')`;
			await tx`UPDATE regulation_versions SET status = 'revoked' WHERE id = ${id}`;
			return id;
		},
		quiet: async (tx) => {
			const id = randomUUID();
			await tx`INSERT INTO regulation_versions (id, status) VALUES (${id}, 'draft')`;
			return id;
		},
	},
	{
		name: "an audit event of note",
		kind: "audit_event_of_note",
		type: "audit_log",
		fire: async (tx) => {
			const id = randomUUID();
			await tx`INSERT INTO audit_log (id, action, outcome) VALUES (${id}, 'policy.loosen', 'ok')`;
			return id;
		},
		quiet: async (tx) => {
			const id = randomUUID();
			// Routine audit rows, a denied attempt and an audit row of a table that is its own source are not of note.
			await tx`INSERT INTO audit_log (id, action, outcome) VALUES (${id}, 'policy.loosen', 'denied'), (${randomUUID()}, 'registry.status', 'ok'), (${randomUUID()}, 'right.grant', 'ok'), (${randomUUID()}, 'agent.list', 'ok')`;
			return id;
		},
	},
	{
		name: "a task history event of note",
		kind: "task_event_of_note",
		type: "task_events",
		fire: async (tx) => {
			const id = randomUUID(), task = randomUUID();
			await tx`INSERT INTO tasks (id, depth) VALUES (${task}, 0)`;
			await tx`INSERT INTO task_events (id, task_id, event_type, actor_type, dedupe_key) VALUES (${id}, ${task}, 'decision_recorded', 'system', ${randomUUID()})`;
			return id;
		},
		quiet: async (tx) => {
			const id = randomUUID(), task = randomUUID();
			await tx`INSERT INTO tasks (id, depth) VALUES (${task}, 0)`;
			await tx`INSERT INTO task_events (id, task_id, event_type, actor_type, dedupe_key) VALUES (${id}, ${task}, 'note', 'system', ${randomUUID()})`;
			return id;
		},
	},
	{
		name: "a right grant",
		kind: "right_grant",
		type: "right_grants",
		fire: async (tx) => (await grantRows(tx)).grant,
		quiet: async (tx) => {
			// A grant whose rights request has no answer cannot exist, so the quiet row is a suspension-free no-op: nothing is written.
			const id = randomUUID();
			await tx`SELECT 1`;
			return id;
		},
	},
	{
		name: "a right revocation",
		kind: "right_revocation",
		type: "right_grants",
		fire: async (tx) => {
			const { grant } = await grantRows(tx);
			await tx`UPDATE right_grants SET ended_at = now(), ended_by = 'revocation' WHERE id = ${grant}`;
			return grant;
		},
		quiet: async (tx) => {
			const { grant } = await grantRows(tx);
			await tx`UPDATE right_grants SET ended_at = now(), ended_by = 'session_end' WHERE id = ${grant}`;
			return grant;
		},
	},
	{
		name: "a rights suspension",
		kind: "right_suspension",
		type: "rights_suspensions",
		fire: async (tx) => {
			const agent = randomUUID(), id = randomUUID();
			await tx`INSERT INTO agents (id) VALUES (${agent})`;
			await tx`INSERT INTO rights_suspensions (id, agent_id, event_key) VALUES (${id}, ${agent}, ${randomUUID()})`;
			return id;
		},
		quiet: async (tx) => {
			const id = randomUUID();
			await tx`SELECT 1`;
			return id;
		},
	},
];

const rowsFor = (sql: Sql, kind: string, type: string, id: string) =>
	sql<{ id: string; initiator_kind: string; rationale: string | null }[]>`SELECT id, initiator_kind, rationale FROM history_events WHERE kind = ${kind} AND source_type = ${type} AND source_id = ${id}`;

const reference = async (sql: Sql, id: string, kind?: string): Promise<number> =>
	(await sql`SELECT id FROM history_events WHERE source_id = ${id} AND (${kind ?? null}::text IS NULL OR kind = ${kind ?? null})`).length;

it("applies migration 0012 after 0011", async () => {
	const db = await bench;
	const applied = await migrate({ url: db.migratorUrl });
	assert.equal((applied.at(-1) ?? "").slice(0, 4) >= "0012", true);
	assert.ok(applied.some((name) => name === "0012_history.sql"));
});

it("mirrors the kind lists of the code in the check constraints of the database", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		const definition = async (name: string): Promise<string[]> => {
			const [row] = await sql<{ def: string }[]>`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = ${name}`;
			assert.ok(row, `constraint ${name} exists`);
			return [...row.def.matchAll(/'([a-z_]+)'/g)].map((match) => match[1] as string).sort();
		};
		assert.deepEqual(await definition("history_events_kind"), [...HISTORY_KINDS].sort());
		assert.deepEqual(await definition("history_events_initiator_kind"), [...INITIATOR_KINDS].sort());
		assert.deepEqual(await definition("history_events_source_type"), [...SOURCE_TYPES].sort());
		assert.deepEqual(await definition("history_erase_list_reason"), [...ERASE_REASONS].sort());
		// the source-shape check lists exactly the source kinds
		const shape = await definition("history_events_source_shape");
		assert.deepEqual(shape, [...SOURCE_KINDS].sort());
		// every kind of the code is accepted by the database and an unknown kind is refused
		for (const kind of HISTORY_KINDS) {
			const source = (SOURCE_KINDS as readonly string[]).includes(kind);
			const linked = kind === "consequence" || kind === "correction";
			const [anchor] = await sql<{ id: string }[]>`SELECT id FROM history_events WHERE kind = 'selection_rule' LIMIT 1`;
			if (source) await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, source_type, source_id) VALUES (${randomUUID()}, 'system', 'test', ${kind}, 'audit_log', ${randomUUID()})`;
			else await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale, related_event_ids) VALUES (${randomUUID()}, 'system', 'test', ${kind}, 'text', ${linked ? sql.array([anchor!.id]) : sql.array([])}::uuid[])`;
		}
		await assert.rejects(sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${randomUUID()}, 'system', 'test', 'invented', 'text')`, /history_events_kind/);
	} finally { await sql.end(); }
});

it("seeds the selection rule as a history event of its own", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		const rows = await sql<{ initiator_kind: string; rationale: string }[]>`SELECT initiator_kind, rationale FROM history_events WHERE kind = 'selection_rule' ORDER BY seq`;
		assert.ok(rows.length >= 1, "the selection rule is recorded in the history (H5)");
		assert.equal(rows[0]?.initiator_kind, "system");
		for (const text of ["registry", "regulation", "audit", "task", "right"]) assert.match(rows[0]?.rationale ?? "", new RegExp(text, "i"));
	} finally { await sql.end(); }
});

for (const source of sourceCases.filter((candidate) => candidate.name !== "a rights suspension" || true)) {
	it(`writes the reference to ${source.name} in the same transaction, without copying the source`, async () => {
		const db = await bench, sql = connectBench(db.migratorUrl);
		try {
			let id = "";
			await sql.begin(async (tx) => { id = await source.fire(tx as unknown as Tx); });
			const rows = await rowsFor(sql, source.kind, source.type, id);
			assert.equal(rows.length, 1, `one ${source.kind} row for the source`);
			assert.equal(rows[0]?.initiator_kind, "system");
			assert.equal(rows[0]?.rationale, null, "a source row is referenced, never copied (H2)");

			// a rolled-back source leaves no history row (H5: the same transaction)
			let rolledBack = "";
			await assert.rejects(sql.begin(async (tx) => {
				rolledBack = await source.fire(tx as unknown as Tx);
				assert.equal((await rowsFor(tx as unknown as Sql, source.kind, source.type, rolledBack)).length, 1, "visible inside the transaction");
				throw new Error("rollback");
			}), /rollback/);
			assert.equal(await reference(sql, rolledBack), 0, "no history row survives a rolled-back source");
		} finally { await sql.end(); }
	});
}

for (const source of sourceCases.filter((candidate) => !["a right grant", "a rights suspension"].includes(candidate.name))) {
	it(`writes no reference for a source row of the same table that is not of note: ${source.name}`, async () => {
		const db = await bench, sql = connectBench(db.migratorUrl);
		try {
			let id = "";
			await sql.begin(async (tx) => { id = await source.quiet(tx as unknown as Tx); });
			// the grant behind a revocation case has its own reference (kind right_grant); the quiet row has none of the kind under test
			assert.equal(await reference(sql, id, source.kind), 0);
		} finally { await sql.end(); }
	});
}

it("keeps a source reference that points at a row of one of the known tables only", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		await assert.rejects(sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, source_type, source_id) VALUES (${randomUUID()}, 'system', 'x', 'audit_event_of_note', 'tasks', ${randomUUID()})`, /history_events_source_type/);
		await assert.rejects(sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale, source_type, source_id) VALUES (${randomUUID()}, 'system', 'x', 'audit_event_of_note', 'copied text', 'audit_log', ${randomUUID()})`, /history_events_source_not_copied/);
		await assert.rejects(sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${randomUUID()}, 'system', 'x', 'audit_event_of_note', 'no source')`, /history_events_source_shape/);
		await assert.rejects(sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind) VALUES (${randomUUID()}, 'system', 'x', 'own_initiative')`, /history_events_own_rationale/);
	} finally { await sql.end(); }
});

it("links consequences, corrections and chronicle entries only to existing history events", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		const event = randomUUID(), missing = randomUUID();
		await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${event}, 'agent', 'a1', 'own_initiative', 'tried a new approach')`;
		await assert.rejects(sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${randomUUID()}, 'system', 'x', 'consequence', 'no link')`, /history_events_linked/);
		await assert.rejects(sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale, related_event_ids) VALUES (${randomUUID()}, 'system', 'x', 'consequence', 'dangling', ${sql.array([missing])}::uuid[])`, /existing history event/i);
		const selfLinked = randomUUID();
		await assert.rejects(sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale, related_event_ids) VALUES (${selfLinked}, 'system', 'x', 'correction', 'self', ${sql.array([selfLinked])}::uuid[])`, /existing history event/i);
		await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale, related_event_ids) VALUES (${randomUUID()}, 'system', 'x', 'consequence', 'it worked', ${sql.array([event])}::uuid[])`;
		await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale, related_event_ids) VALUES (${randomUUID()}, 'human', 'owner', 'correction', 'the earlier text was wrong', ${sql.array([event])}::uuid[])`;
		await sql`INSERT INTO chronicle_entries (id, author_kind, author_id, text, linked_event_ids) VALUES (${randomUUID()}, 'agent', 'a1', 'my view', ${sql.array([event])}::uuid[])`;
		await assert.rejects(sql`INSERT INTO chronicle_entries (id, author_kind, author_id, text, linked_event_ids) VALUES (${randomUUID()}, 'agent', 'a1', 'my view', ${sql.array([missing])}::uuid[])`, /existing history event/i);
		await assert.rejects(sql`INSERT INTO chronicle_entries (id, author_kind, author_id) VALUES (${randomUUID()}, 'agent', 'a1')`, /chronicle_entries_text/);
	} finally { await sql.end(); }
});

const tables = ["history_events", "chronicle_entries"] as const;
const insertRow = (sql: Sql, table: (typeof tables)[number]) => table === "history_events"
	? sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${randomUUID()}, 'agent', 'a1', 'own_initiative', 'text')`
	: sql`INSERT INTO chronicle_entries (id, author_kind, author_id, text) VALUES (${randomUUID()}, 'agent', 'a1', 'text')`;

it("refuses to change or delete a history row for every role (immutability)", async () => {
	const db = await bench;
	const column = { history_events: "rationale", chronicle_entries: "text" } as const;
	for (const [role, url] of [["api", db.apiUrl], ["control", db.controlUrl], ["backup", db.backupUrl], ["migrator", db.migratorUrl]] as const) {
		const sql = connectBench(url);
		try {
			for (const table of tables) {
				// the rows the writers insert; af_backup only reads
				if (role === "backup") await assert.rejects(insertRow(sql, table), /permission denied/i);
				else await insertRow(sql, table);
				await sql.unsafe(`SELECT * FROM ${table} LIMIT 1`);
				const refusal = role === "migrator" ? /immutable/i : /permission denied/i;
				await assert.rejects(sql.unsafe(`UPDATE ${table} SET ${column[table]} = 'changed'`), refusal, `${role} UPDATE ${table}`);
				await assert.rejects(sql.unsafe(`DELETE FROM ${table}`), refusal, `${role} DELETE ${table}`);
				await assert.rejects(sql.unsafe(`TRUNCATE ${table}`), role === "migrator" ? /immutable/i : /permission denied/i, `${role} TRUNCATE ${table}`);
				// a tombstone cannot be forged by a plain update either
				await assert.rejects(sql.unsafe(`UPDATE ${table} SET ${column[table]} = NULL, erased_at = now(), erased_by = 'x', erase_reason = 'secret'`), refusal, `${role} forged erasure of ${table}`);
			}
		} finally { await sql.end(); }
	}
	const sql = connectBench(db.migratorUrl);
	try {
		for (const table of tables) assert.ok((await sql.unsafe(`SELECT id FROM ${table} WHERE erased_at IS NOT NULL`)).length === 0, `nothing was changed in ${table}`);
		// the row-level triggers hold even for a statement that matches no row of a restricted role: every role keeps its
		// grants as database.md lists them, and af_reader holds no right until one is granted
		for (const table of [...tables, "history_erase_list"]) {
			for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
				const [row] = await sql<{ allowed: boolean }[]>`SELECT has_table_privilege('af_reader', ${table}, ${privilege}) AS allowed`;
				assert.equal(row?.allowed, false, `af_reader holds no ${privilege} right on ${table}`);
			}
			for (const role of ["af_api", "af_control", "af_backup"]) for (const privilege of ["UPDATE", "DELETE", "TRUNCATE"]) {
				const [row] = await sql<{ allowed: boolean }[]>`SELECT has_table_privilege(${role}, ${table}, ${privilege}) AS allowed`;
				assert.equal(row?.allowed, false, `${role} holds no ${privilege} right on ${table}`);
			}
		}
	} finally { await sql.end(); }
});

it("gives each role the grants of database.md and keeps the erasure list writable only by the erasure function", async () => {
	const db = await bench;
	const [list, backup] = [connectBench(db.apiUrl), connectBench(db.backupUrl)];
	try {
		await list`SELECT * FROM history_erase_list LIMIT 0`;
		await assert.rejects(list`INSERT INTO history_erase_list (id, target_table, target_id, reason, erased_by) VALUES (${randomUUID()}, 'history_events', ${randomUUID()}, 'secret', 'x')`, /permission denied/i);
		await backup`SELECT * FROM history_erase_list LIMIT 0`;
		await backup`SELECT last_value FROM history_events_seq_seq`;
		await backup`SELECT last_value FROM chronicle_entries_seq_seq`;
	} finally { await Promise.all([list.end(), backup.end()]); }
	const control = connectBench(db.controlUrl);
	try {
		await control`SELECT * FROM history_erase_list LIMIT 0`;
		await assert.rejects(control`SELECT af_history_erase('history_events', ${randomUUID()}, 'secret', 'owner')`, /permission denied/i);
		await assert.rejects(control`SELECT af_history_blank('history_events', ${randomUUID()}, 'secret', 'owner', now())`, /permission denied/i);
	} finally { await control.end(); }
	const api = connectBench(db.apiUrl);
	try {
		await assert.rejects(api`SELECT af_history_blank('history_events', ${randomUUID()}, 'secret', 'owner', now())`, /permission denied/i);
		await assert.rejects(api`SELECT af_0012_reference('registry_decision', 'registry_records', ${randomUUID()})`, /permission denied/i);
	} finally { await api.end(); }
});

const secretText = "the leaked value is hunter2-hunter2-hunter2";

it("erases only the text, leaves a tombstone and an erasure event, and refuses any other reason", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl), api = connectBench(db.apiUrl);
	try {
		const event = randomUUID(), entry = randomUUID(), consequence = randomUUID();
		await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${event}, 'agent', 'a1', 'own_initiative', ${secretText})`;
		await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale, related_event_ids) VALUES (${consequence}, 'system', 'x', 'consequence', 'linked', ${sql.array([event])}::uuid[])`;
		await sql`INSERT INTO chronicle_entries (id, author_kind, author_id, text, linked_event_ids) VALUES (${entry}, 'agent', 'a1', ${secretText}, ${sql.array([event])}::uuid[])`;
		const [before] = await sql`SELECT * FROM history_events WHERE id = ${event}`;

		for (const reason of ["secret_but_not", "other", "", "SECRET"]) await assert.rejects(api`SELECT af_history_erase('history_events', ${event}, ${reason}, 'owner')`, /reason/i);
		await assert.rejects(api`SELECT af_history_erase('registry_records', ${event}, 'secret', 'owner')`, /table/i);
		await assert.rejects(api`SELECT af_history_erase('history_events', ${randomUUID()}, 'secret', 'owner')`, /not found/i);
		assert.equal((await sql`SELECT rationale FROM history_events WHERE id = ${event}`)[0]?.rationale, secretText, "a refused erasure changes nothing");

		await api`SELECT af_history_erase('history_events', ${event}, 'secret', 'owner-1')`;
		const [after] = await sql`SELECT * FROM history_events WHERE id = ${event}`;
		assert.equal(after?.rationale, null);
		assert.equal(after?.erase_reason, "secret");
		assert.equal(after?.erased_by, "owner-1");
		assert.ok(after?.erased_at);
		for (const field of ["id", "seq", "occurred_at", "initiator_kind", "initiator_id", "kind", "related_event_ids", "source_type", "source_id"]) assert.deepEqual(after?.[field], before?.[field], `${field} survives the erase`);

		await api`SELECT af_history_erase('chronicle_entries', ${entry}, 'personal_data', 'owner-1')`;
		const [erasedEntry] = await sql`SELECT * FROM chronicle_entries WHERE id = ${entry}`;
		assert.equal(erasedEntry?.text, null);
		assert.equal(erasedEntry?.erase_reason, "personal_data");
		assert.deepEqual(erasedEntry?.linked_event_ids, [event]);

		// the erasure is itself a history event and carries no text of the erased row
		const events = await sql`SELECT * FROM history_events WHERE kind = 'erase' AND initiator_id = 'owner-1' ORDER BY seq`;
		assert.equal(events.length, 2);
		assert.equal(events[0]?.initiator_kind, "human");
		assert.equal(events[0]?.initiator_id, "owner-1");
		assert.deepEqual(events[0]?.related_event_ids, [event]);

		const erased = await sql`SELECT target_table, target_id, reason FROM history_erase_list WHERE erased_by = 'owner-1' ORDER BY target_table`;
		assert.deepEqual(erased.map((row) => `${row.target_table}:${row.target_id}:${row.reason}`), [`chronicle_entries:${entry}:personal_data`, `history_events:${event}:secret`]);

		// nothing else of the secret is readable anywhere in the history, the chronicle or the erasure list
		for (const table of ["history_events", "chronicle_entries", "history_erase_list"]) assert.doesNotMatch(JSON.stringify(await sql.unsafe(`SELECT * FROM ${table}`)), /hunter2/, `${table} keeps no trace of the erased text`);
		assert.equal((await sql`SELECT rationale FROM history_events WHERE id = ${consequence}`)[0]?.rationale, "linked", "other rows are untouched");

		// a second erasure of the same row is a no-op: no second event, no second list row
		await api`SELECT af_history_erase('history_events', ${event}, 'secret', 'owner-1')`;
		assert.equal((await sql`SELECT id FROM history_events WHERE kind = 'erase' AND initiator_id = 'owner-1'`).length, 2);
		assert.equal((await sql`SELECT id FROM history_erase_list WHERE erased_by = 'owner-1'`).length, 2);
		// and the erased row cannot be edited back
		await assert.rejects(sql`UPDATE history_events SET rationale = 'restored' WHERE id = ${event}`, /immutable/i);
	} finally { await Promise.all([sql.end(), api.end()]); }
});

it("re-applies an erasure list entry onto a row that was loaded with its text", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		const event = randomUUID();
		await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${event}, 'agent', 'a1', 'own_initiative', ${secretText})`;
		// what a restore does after loading a backup that predates the erasure (history.md "Emergency erase"): it blanks the text again
		await sql`SELECT af_history_blank('history_events', ${event}, 'secret', 'owner-2', now())`;
		await sql`SELECT af_history_blank('history_events', ${event}, 'secret', 'owner-2', now())`;
		const [row] = await sql`SELECT rationale, erased_by FROM history_events WHERE id = ${event}`;
		assert.equal(row?.rationale, null);
		assert.equal(row?.erased_by, "owner-2");
		assert.equal((await sql`SELECT id FROM history_erase_list WHERE target_id = ${event}`).length, 1);
		// a blank is not an event: only af_history_erase writes the erasure event
		assert.equal((await sql`SELECT id FROM history_events WHERE kind = 'erase' AND related_event_ids = ${sql.array([event])}::uuid[]`).length, 0);
		// a row id the backup never held is kept in the list and nothing else happens
		await sql`SELECT af_history_blank('history_events', ${randomUUID()}, 'personal_data', 'owner-2', now())`;
	} finally { await sql.end(); }
});

it("refuses to blank a source reference, which holds no text", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl), api = connectBench(db.apiUrl);
	try {
		const reference = randomUUID();
		await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, source_type, source_id) VALUES (${reference}, 'system', 'test', 'audit_event_of_note', 'audit_log', ${randomUUID()})`;
		await assert.rejects(api`SELECT af_history_erase('history_events', ${reference}, 'secret', 'owner')`, /no text/i);
		assert.equal((await sql`SELECT erased_at FROM history_events WHERE id = ${reference}`)[0]?.erased_at, null);
	} finally { await Promise.all([sql.end(), api.end()]); }
});

it("holds the size cap in the database once history.maxEntryBytes is set, for every writer", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl), api = connectBench(db.apiUrl), control = connectBench(db.controlUrl);
	try {
		await sql`INSERT INTO settings (key, value) VALUES ('history.maxEntryBytes', '20'::jsonb) ON CONFLICT (key) DO UPDATE SET value = '20'::jsonb`;
		try {
			for (const writer of [api, control]) {
				await writer`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${randomUUID()}, 'agent', 'a1', 'own_initiative', ${"x".repeat(20)})`;
				await assert.rejects(writer`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${randomUUID()}, 'agent', 'a1', 'own_initiative', ${"x".repeat(21)})`, /maxEntryBytes/);
				await writer`INSERT INTO chronicle_entries (id, author_kind, author_id, text) VALUES (${randomUUID()}, 'agent', 'a1', ${"x".repeat(20)})`;
				await assert.rejects(writer`INSERT INTO chronicle_entries (id, author_kind, author_id, text) VALUES (${randomUUID()}, 'agent', 'a1', ${"x".repeat(21)})`, /maxEntryBytes/);
				// the cap counts bytes, not characters: 11 two-byte characters are 22 bytes
				await assert.rejects(writer`INSERT INTO chronicle_entries (id, author_kind, author_id, text) VALUES (${randomUUID()}, 'agent', 'a1', ${"é".repeat(11)})`, /maxEntryBytes/);
			}
			// a cap far below the erasure event's own text must not make an emergency erasure impossible
			const leaked = randomUUID();
			await api`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${leaked}, 'agent', 'a1', 'own_initiative', 'leaked text')`;
			await api`SELECT af_history_erase('history_events', ${leaked}, 'secret', 'owner-cap')`;
			assert.equal((await sql`SELECT rationale FROM history_events WHERE id = ${leaked}`)[0]?.rationale, null);
			// the exemption is for the erasure event only, and is bounded: no way round the cap with that kind
			await assert.rejects(api`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${randomUUID()}, 'agent', 'a1', 'erase', ${"x".repeat(300)})`, /maxEntryBytes/);
		} finally { await sql`UPDATE settings SET value = '8192'::jsonb WHERE key = 'history.maxEntryBytes'`; }
	} finally { await Promise.all([sql.end(), api.end(), control.end()]); }
});

it("keeps the history and chronicle out of the registry search tables", async () => {
	const db = await bench, sql = connectBench(db.migratorUrl);
	try {
		const word = `zyxwvu${randomUUID().slice(0, 8)}`;
		await sql`INSERT INTO history_events (id, initiator_kind, initiator_id, kind, rationale) VALUES (${randomUUID()}, 'agent', 'a1', 'own_initiative', ${word})`;
		await sql`INSERT INTO chronicle_entries (id, author_kind, author_id, text) VALUES (${randomUUID()}, 'agent', 'a1', ${word})`;
		assert.equal((await sql`SELECT id FROM registry_records WHERE problem ILIKE ${`%${word}%`} OR decision ILIKE ${`%${word}%`}`).length, 0);
		void jsonb;
	} finally { await sql.end(); }
});
