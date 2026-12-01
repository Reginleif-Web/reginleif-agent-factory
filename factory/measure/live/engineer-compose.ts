// The real composition of the engineer port (runs C1 to C4): connects to a DISPOSABLE measurement database, writes the fixture rows
// (engineer-fixtures.ts) with the model of `--engineer-model`, and builds the wiring the Control Worker uses (control/engineer-wiring.ts
// `loadEngineerWiring`, the Claude adapter over this machine's worker.json). Needs two connection strings in the environment, as the
// migrator role (fixtures) and as af_control (the activities), of the database of a measurement stack: `AF_LIVE_ADMIN_URL`,
// `AF_LIVE_CONTROL_URL`. Nothing here is reachable from a test with the real adapter: tests pass `connect` and `wiringPorts`.
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { createRepo } from "../../db/repo/index.ts";
import { loadEngineerWiring, type EngineerWiringPorts } from "../../control/engineer-wiring.ts";
import type { LiveClock } from "./clock.ts";
import { createEngineerFixtures } from "./engineer-fixtures.ts";
import { createEngineerPort } from "./engineer-port.ts";
import type { EngineerPort } from "./types.ts";

export const ADMIN_URL_ENV = "AF_LIVE_ADMIN_URL";
export const CONTROL_URL_ENV = "AF_LIVE_CONTROL_URL";

/** The time limit of one engineer run (`chiefEngineer.maxSeconds`); the runner stops the run when it passes. Chosen, not measured: as the 300 s of the short agent runs (runs.ts). */
export const ENGINEER_RUN_MAX_SECONDS = 300;

/** The default port of the working PostgreSQL of this machine (control/main.ts `AF_PG_PORT`): a live engineer run writes fixture rows and must never reach it. */
export const WORKING_DATABASE_PORT = "55432";

export interface EngineerComposeOptions {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly factoryRoot: string;
	/** The release folder: the runner and the permission hook of the engineer's runs are its files. */
	readonly releaseDir: string;
	readonly model: string;
	readonly clock: LiveClock;
	/** Tests only. */
	readonly wiringPorts?: EngineerWiringPorts;
	readonly connect?: (url: string) => postgres.Sql;
}

export interface ComposedEngineer {
	readonly port: EngineerPort;
	close(): Promise<void>;
}

/** Throws a message naming what is wrong; called before anything is connected, so a refusal spends nothing. */
export const checkEngineerEnv = (env: Readonly<Record<string, string | undefined>>): { readonly admin: string; readonly control: string } => {
	const admin = env[ADMIN_URL_ENV];
	const control = env[CONTROL_URL_ENV];
	if (!admin || !control) throw new Error(`the engineer runs need the database of a measurement stack: set ${ADMIN_URL_ENV} (migrator role) and ${CONTROL_URL_ENV} (af_control role), or leave them out with --without-engineer`);
	for (const [name, url] of [[ADMIN_URL_ENV, admin], [CONTROL_URL_ENV, control]] as const) {
		let parsed: URL;
		try { parsed = new URL(url); } catch { throw new Error(`${name} is not a connection URL`); }
		if (parsed.port === WORKING_DATABASE_PORT) throw new Error(`${name} points at port ${WORKING_DATABASE_PORT}, the working database: the engineer runs write fixture rows and use a disposable measurement stack only`);
	}
	return { admin, control };
};

export const composeEngineer = async (options: EngineerComposeOptions): Promise<ComposedEngineer> => {
	const urls = checkEngineerEnv(options.env);
	const connect = options.connect ?? ((url: string) => postgres(url, { max: 4 }));
	const admin = connect(urls.admin);
	const controlClient = connect(urls.control);
	try {
		const db = drizzle(controlClient);
		const repo = createRepo(db);
		const fixtures = createEngineerFixtures(admin);
		await fixtures.ensureWorld({ model: options.model, maxSeconds: ENGINEER_RUN_MAX_SECONDS });
		// The model is the one of --engineer-model: the fixtures wrote it into the setting the real wiring reads.
		const wiring = await loadEngineerWiring({ settings: repo.settings, factoryRoot: options.factoryRoot, releaseDir: options.releaseDir, ...(options.wiringPorts === undefined ? {} : { ports: options.wiringPorts }) });
		const port = createEngineerPort({ repo, db, wiring, fixtures, clock: options.clock });
		return { port, close: async () => { await Promise.allSettled([admin.end(), controlClient.end()]); } };
	} catch (error) {
		await Promise.allSettled([admin.end(), controlClient.end()]);
		throw error;
	}
};
