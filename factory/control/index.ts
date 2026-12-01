import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createRepo } from "../db/repo/index.ts";

export interface ControlConnectionOptions {
	readonly secretsDir?: string;
	readonly port?: number;
	/** The database name (AF_PG_DATABASE of the API); letters, digits and underscores only. */
	readonly database?: string;
}

/** The password of the role af_control, read from its file in the secrets directory (never from an environment variable). */
export const controlPassword = async (secretsDir: string): Promise<string> => {
	const password = (await readFile(join(secretsDir, "af_control"), "utf8")).replace(/[\r\n]+$/, "");
	if (!/^[A-Za-z0-9_-]+$/.test(password)) throw new Error("invalid af_control secret");
	return password;
};

export const controlDatabaseUrl = async ({ secretsDir = process.env.AF_SECRETS_DIR, port = Number(process.env.AF_PG_PORT ?? "55432"), database = "agent_factory" }: ControlConnectionOptions = {}): Promise<string> => {
	if (!secretsDir) throw new Error("AF_SECRETS_DIR is required");
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("AF_PG_PORT must be an integer from 1 to 65535");
	if (!/^[A-Za-z0-9_]+$/.test(database)) throw new Error("the database name may hold letters, digits and underscores only");
	return `postgres://af_control:${encodeURIComponent(await controlPassword(secretsDir))}@127.0.0.1:${port}/${database}`;
};

export const connectControl = async (options: ControlConnectionOptions = {}) => {
	const client = postgres(await controlDatabaseUrl(options));
	const db = drizzle(client);
	return { client, db, repo: createRepo(db), close: () => client.end() };
};

// The activities live in ./activities; these re-exports keep existing callers working.
export { LoadSettings } from "./activities/load-settings.ts";
export { PersistTaskEvent, type PersistTaskEventInput } from "./activities/persist-task-event.ts";
