// What each database account tries in the recovery test, and how two servers are compared by it.
//
// Principle: a probe that writes must never be visible to anyone else. The accounts are probed side by side, so a write
// that is committed before the probe takes it back (INSERT, then DELETE as two autocommitted statements) lets a
// concurrent `SELECT count(*)` of another account see the extra row. Every writing probe therefore runs in one
// transaction that is rolled back: the right is exercised, nothing is ever committed.
import { tryPsql } from "../deploy/lib.ts";

export const ROLES = ["af_migrator", "af_api", "af_control", "af_backup", "af_reader"] as const;
export type ProbeRole = (typeof ROLES)[number];

// The statements run in one transaction that is always rolled back (an error ends the session, which rolls back too).
export const rolledBack = (...statements: string[]): string => ["BEGIN;", ...statements, "ROLLBACK;"].join(" ");

// The answer of each statement is "ok:<output>" or "denied", so two servers can be compared.
export const PROBES: Record<ProbeRole, string[]> = {
	af_migrator: ["SELECT count(*) FROM parent;", rolledBack("CREATE TABLE probe_m (id int);", "DROP TABLE probe_m;"), "SELECT count(*) FROM pg_extension WHERE extname = 'vector';"],
	af_api: ["SELECT count(*) FROM parent;", rolledBack("INSERT INTO parent VALUES (900, 'api');", "DELETE FROM parent WHERE id = 900;"), "SELECT count(*) FROM child;", rolledBack("CREATE TABLE probe_a (id int);")],
	af_control: ["SELECT count(*) FROM child;", "SELECT count(*) FROM parent;", rolledBack("UPDATE child SET parent_id = parent_id WHERE id = 1;")],
	af_backup: ["SELECT count(*) FROM parent;", "SELECT count(*) FROM items;", rolledBack("INSERT INTO parent VALUES (901, 'x');")],
	// The SET comes first: inside an already open transaction it would not change that transaction's read-only mode.
	af_reader: ["SELECT count(*) FROM parent;", "SELECT count(*) FROM child;", `SET default_transaction_read_only = off; ${rolledBack("INSERT INTO parent VALUES (902, 'x');")}`],
};

export const behaviour = async (container: string): Promise<Record<string, string[]>> => {
	// Each account's statements stay in order; different accounts run side by side (see the principle above).
	const perRole = await Promise.all(
		ROLES.map(async (role) => {
			const answers: string[] = [];
			for (const sql of PROBES[role]) {
				const answer = await tryPsql(container, role, sql);
				answers.push(answer.code === 0 ? `ok:${answer.stdout.trim()}` : "denied");
			}
			return [role, answers] as const;
		}),
	);
	return Object.fromEntries(perRole);
};

// The statements of a probe, one by one (the probes hold no ';' inside a string or a name).
export const statementsOf = (sql: string): string[] => sql.split(";").map((part) => part.trim()).filter(Boolean).map((part) => `${part};`);
