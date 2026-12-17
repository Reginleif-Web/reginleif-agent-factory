// The server-side steps of setting up a factory (owner's decision of 1 Dec; deployment.md "Setting up the server and joining machines"):
//   node factory/deploy/provision.ts server --factory-root <root> (--owner-name <name> | --default-owner-name <name>) [--telegram-user-id <id>]
//        the first owner and its owner token, and this machine's worker row and worker token. `raf factory install --server` runs it.
//        With `--keep-owner-token` (the supervisor finishing a pending setup, with no person to read the answer) the owner token is not printed:
//        it goes to the credential store as `owner-token-pending`, and the marker `<root>/owner-token.pending` is written first.
//   node factory/deploy/provision.ts owner-exists
//        whether the server has an owner: {"exists": true|false}. `raf factory install --server` asks it before it asks for a name.
//   node factory/deploy/provision.ts owner-token-take --factory-root <root>
//        the owner token kept by `--keep-owner-token`, once: it is dropped from the store, and printed as {"token": "..."} only when this
//        call is the one that dropped it. `raf factory status` runs it. Exit 5 when none is kept.
//   node factory/deploy/provision.ts machine-add --name <name>
//        a worker row for a machine that is not there yet and its one-time join code. `raf factory machine add <name>` runs it.
//   node factory/deploy/provision.ts owner-token-preview
//        what the reissue would revoke, changing nothing: {"owner": {"name"}, "count": n, "created": [ISO times]}, no secret.
//   node factory/deploy/provision.ts owner-token --confirm-owner-name <owner name>
//        revokes the owner's live tokens and issues a new owner token: {"owner": {...}, "token": "...", "revoked": n}, shown once.
//        The name is the second press (owner's decision of 1 Dec): refused with `confirmation_mismatch` unless it is the owner's exact name,
//        and nothing is revoked. `raf factory owner token` runs both, after it has asked the person at a terminal.
//   node factory/deploy/provision.ts supervisor-gave-up | supervisor-recovered
//        the supervisor's give-up and its recovery, for the owner's notice: the first opens one `infrastructure_unavailable` notice (nothing
//        when it is already open), the second resolves it. {"raised": bool} / {"resolved": bool}. The supervisor (src/factory-supervisor.ts) runs them.
// It runs on the server with the API's own database account (`af_api`, read from the secrets directory like the API process does): nothing
// can authenticate through the HTTP API before the first owner exists. Settings come from the environment (AF_SECRETS_DIR, AF_PG_PORT, ...)
// as for the API; no password is read from an environment variable.
//
// Secrets: the owner token and the join code are written to standard output once, as the one JSON line, for the command that ran this to
// show; nothing else prints them, and nothing is logged. The server machine's own worker token goes to the credential store the worker reads
// (worker/credentials.ts) and nowhere else: not to standard output, not to a file, not to the environment. The one exception is the owner
// token of `--keep-owner-token`: it goes to that store too, under its own name, until `owner-token-take` hands it over once.
// Exit status: 0 done; 2 a wrong command line; 3 the database cannot be reached or is not set up yet (nothing was written; run it again once
// the stack is up and migrated); 4 refused (the reason is a code on standard error); 5 `owner-token-take` found no token; 1 anything else.
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { loadApiConfig } from "../api/main.ts";
import { addMachine, ProvisioningRefused, previewOwnerTokenReissue, provisionServer, reissueOwnerToken, type MachineAdded, type ServerSetup } from "../api/provisioning.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { workerCertificateId } from "../worker/certificate-id.ts";
import { CREDENTIAL_API_TOKEN, CREDENTIAL_CERTIFICATE, CREDENTIAL_OWNER_TOKEN, powershellRunner, windowsCredentials, type ErasableCredentialStore } from "../worker/credentials.ts";
import { parseCliArgs, reportCliFailure, UsageError } from "./cli-args.ts";
import { ownerTokenFlagOf } from "./process-contract.ts";

/** The one open `infrastructure_unavailable` notice of a supervisor that gave up on a process of the factory (operations.md, "Autostart and the supervisor"). */
export const SUPERVISOR_NOTICE_KEY = "infrastructure_unavailable:factory-supervisor";
export const EXIT_DATABASE = 3;
export const EXIT_REFUSED = 4;
export const EXIT_NO_TOKEN = 5;
const USAGE = "usage: node factory/deploy/provision.ts server --factory-root <root> (--owner-name <name> | --default-owner-name <name>) [--telegram-user-id <id>] [--keep-owner-token] | owner-exists | owner-token-take --factory-root <root> | machine-add --name <name> | owner-token-preview | owner-token --confirm-owner-name <owner name> | supervisor-gave-up | supervisor-recovered";
const DEFAULT_WORKER_NAME = "server";
const DEFAULT_CREDENTIAL_PREFIX = "AgentFactory";

export interface ProvisionDeps {
	readonly env: Readonly<Record<string, string | undefined>>;
	/** The repository over the API's database account, and how to close it. Throws when the database cannot be reached. */
	readonly openRepo: (env: Readonly<Record<string, string | undefined>>) => Promise<{ repo: Repo; close: () => Promise<void> }>;
	/** The credential store of this machine's worker, from the `credentials` block of its `worker.json` (or the defaults). */
	readonly credentials: (settings: { prefix: string; scriptPath: string | null }) => ErasableCredentialStore;
	readonly readText: (path: string) => Promise<string | null>;
	/** Writes a file that holds no secret (the owner-token marker). */
	readonly writeText: (path: string, text: string) => Promise<void>;
	readonly platform: string;
	readonly now: () => Date;
	readonly out: (line: string) => void;
	/** Standard error: reasons and problems, never a secret. */
	readonly err: (text: string) => void;
}

export class DatabaseUnavailable extends Error {}

/** What of `<root>/worker.json` this step needs; the file is the machine's own and is checked in full by the worker, not here. */
export const readMachineFacts = async (deps: ProvisionDeps, factoryRoot: string): Promise<{ name: string; platform: string; credentials: { prefix: string; scriptPath: string | null } }> => {
	const text = await deps.readText(`${factoryRoot.replace(/[\\/]+$/u, "")}/worker.json`);
	const facts = { name: DEFAULT_WORKER_NAME, platform: deps.platform === "win32" ? "windows" : deps.platform, credentials: { prefix: DEFAULT_CREDENTIAL_PREFIX, scriptPath: null as string | null } };
	if (text === null) return facts;
	let parsed: unknown;
	try { parsed = JSON.parse(text); }
	catch { throw new UsageError("worker.json is not valid JSON"); }
	const object = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});
	const file = object(parsed);
	const credentials = object(file.credentials);
	return {
		name: typeof file.name === "string" && file.name !== "" ? file.name : facts.name,
		platform: typeof file.platform === "string" && file.platform !== "" ? file.platform : facts.platform,
		credentials: {
			prefix: typeof credentials.prefix === "string" && credentials.prefix !== "" ? credentials.prefix : facts.credentials.prefix,
			scriptPath: typeof credentials.scriptPath === "string" && credentials.scriptPath !== "" ? credentials.scriptPath : null,
		},
	};
};

// With `kept` the owner token is in the credential store, not in this line: `tokenKept` says so, `token` is null.
const serverLine = (setup: ServerSetup, tokenStored: boolean, certificateId: string | null, kept: boolean): string => JSON.stringify({
	owner: { id: setup.owner.id, name: setup.owner.name, created: setup.owner.created, token: kept ? null : setup.owner.token?.secret ?? null, tokenKept: kept && setup.owner.token !== null },
	worker: { id: setup.worker.id, name: setup.worker.name, created: setup.worker.created, tokenStored, certificateId },
});

const machineLine = (added: MachineAdded): string => JSON.stringify({ workerId: added.workerId, name: added.name, created: added.created, code: added.code, expiresAt: added.expiresAt.toISOString() });

export const runProvision = async (argv: readonly string[], deps: ProvisionDeps): Promise<number> => {
	const [command, ...rest] = argv;
	let opened: Awaited<ReturnType<ProvisionDeps["openRepo"]>> | undefined;
	try {
		if (command === "server") {
			const { values, present } = parseCliArgs(rest, { flags: { "--factory-root": "value", "--owner-name": "value", "--default-owner-name": "value", "--telegram-user-id": "value", "--keep-owner-token": "boolean" }, required: ["--factory-root"] });
			const keep = present.has("--keep-owner-token");
			// `--owner-name` is the owner's name as given; `--default-owner-name` is a guess (the account name) that is used only when the server has no owner yet.
			if ((values["--owner-name"] === undefined) === (values["--default-owner-name"] === undefined)) throw new UsageError("give exactly one of --owner-name and --default-owner-name");
			const ownerName = (values["--owner-name"] ?? values["--default-owner-name"])!;
			const telegram = values["--telegram-user-id"];
			if (telegram !== undefined && !/^\d{1,18}$/u.test(telegram)) throw new UsageError("--telegram-user-id needs a whole number");
			const facts = await readMachineFacts(deps, values["--factory-root"]!);
			const store = deps.credentials(facts.credentials);
			const hasToken = (await store.read(CREDENTIAL_API_TOKEN)) !== null;
			const pem = await store.read(CREDENTIAL_CERTIFICATE);
			const certificateId = pem === null ? null : workerCertificateId(pem);
			opened = await open(deps);
			const setup = await provisionServer(opened.repo, {
				ownerName, ownerNameGiven: values["--owner-name"] !== undefined, telegramUserId: telegram === undefined ? undefined : BigInt(telegram),
				workerName: facts.name, platform: facts.platform, certificateId, issueWorkerToken: !hasToken,
				// The marker first: a marker with no token behind it is dropped by `owner-token-take`, a token with no marker would never be looked for.
				keepOwnerToken: keep ? async (secret) => {
					await deps.writeText(ownerTokenFlagOf(values["--factory-root"]!), "1\n");
					await store.write(CREDENTIAL_OWNER_TOKEN, secret);
				} : undefined,
			});
			if (setup.worker.token !== null) {
				try { await store.write(CREDENTIAL_API_TOKEN, setup.worker.token.secret); }
				catch (error) {
					// The row and its token exist; the secret could not be kept. The text names the store's own failure, never the secret.
					deps.err(`the worker token could not be written to the credential store (run the command again to issue another): ${error instanceof Error ? error.message : String(error)}\n`);
					return 1;
				}
			}
			deps.out(serverLine(setup, setup.worker.token !== null || hasToken, certificateId, keep));
			return 0;
		}
		if (command === "owner-exists") {
			parseCliArgs(rest, { flags: {} });
			opened = await open(deps);
			deps.out(JSON.stringify({ exists: (await opened.repo.owners.firstActive()) !== undefined }));
			return 0;
		}
		if (command === "owner-token-take") {
			const { values } = parseCliArgs(rest, { flags: { "--factory-root": "value" }, required: ["--factory-root"] });
			const store = deps.credentials((await readMachineFacts(deps, values["--factory-root"]!)).credentials);
			const token = await store.read(CREDENTIAL_OWNER_TOKEN);
			// Dropped before it is printed, and only the call whose drop succeeded prints: two statuses at once show it once, and a store
			// that cannot drop it shows nothing (the token stays for the next look).
			if (token === null || !(await store.discard(CREDENTIAL_OWNER_TOKEN))) { deps.err("no owner token is kept\n"); return EXIT_NO_TOKEN; }
			deps.out(JSON.stringify({ token }));
			return 0;
		}
		if (command === "machine-add") {
			const { values } = parseCliArgs(rest, { flags: { "--name": "value" }, required: ["--name"] });
			opened = await open(deps);
			deps.out(machineLine(await addMachine(opened.repo, { name: values["--name"]!, now: deps.now() })));
			return 0;
		}
		if (command === "owner-token-preview") {
			parseCliArgs(rest, { flags: {} });
			opened = await open(deps);
			const preview = await previewOwnerTokenReissue(opened.repo);
			deps.out(JSON.stringify({ owner: { name: preview.ownerName }, count: preview.liveTokens.length, created: preview.liveTokens.map((date) => date.toISOString()) }));
			return 0;
		}
		if (command === "owner-token") {
			// The second press of this operation (owner's decision of 1 Dec): the owner's name, typed. It is checked in the transaction that
			// revokes; a missing or wrong name changes nothing. There is no flag that skips it.
			const { values } = parseCliArgs(rest, { flags: { "--confirm-owner-name": "value" }, required: ["--confirm-owner-name"] });
			opened = await open(deps);
			const issued = await reissueOwnerToken(opened.repo, values["--confirm-owner-name"]!);
			deps.out(JSON.stringify({ owner: { id: issued.ownerId, name: issued.ownerName }, token: issued.token.secret, revoked: issued.revokedTokenIds.length }));
			return 0;
		}
		if (command === "supervisor-gave-up" || command === "supervisor-recovered") {
			parseCliArgs(rest, { flags: {} });
			opened = await open(deps);
			const { notifications } = opened.repo;
			// One open notice for the whole outage: asked again while it is open, it adds nothing; recovered with none open, it changes nothing.
			if (command === "supervisor-recovered") deps.out(JSON.stringify({ resolved: await notifications.resolveOpen(SUPERVISOR_NOTICE_KEY) }));
			else if (await notifications.hasOpen(SUPERVISOR_NOTICE_KEY)) deps.out(JSON.stringify({ raised: false }));
			else {
				const now = deps.now();
				await notifications.create({ id: randomUUID(), eventType: "infrastructure_unavailable", dedupKey: SUPERVISOR_NOTICE_KEY, taskId: null, workerId: null, state: "open", occurrences: 1, firstRaisedAt: now, lastRaisedAt: now });
				deps.out(JSON.stringify({ raised: true }));
			}
			return 0;
		}
		throw new UsageError(`unknown command: ${command ?? "(none)"}`);
	} catch (error) {
		if (error instanceof UsageError) { deps.err(`${error.message}\n${USAGE}\n`); return 2; }
		if (error instanceof DatabaseUnavailable) { deps.err(`${error.message}\n`); return EXIT_DATABASE; }
		if (error instanceof ProvisioningRefused) { deps.err(`refused: ${error.code}\n`); return EXIT_REFUSED; }
		deps.err(`provisioning failed: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	} finally {
		await opened?.close().catch(() => undefined);
	}
};

const open = async (deps: ProvisionDeps): Promise<{ repo: Repo; close: () => Promise<void> }> => {
	try { return await deps.openRepo(deps.env); }
	catch (error) { throw new DatabaseUnavailable(`the database is not reachable or not set up: ${error instanceof Error ? error.message : String(error)}`); }
};

/** The real wiring: the API's account over the loopback port, the Windows credential store. */
const realDeps = (): ProvisionDeps => ({
	env: process.env,
	openRepo: async (env) => {
		const config = await loadApiConfig(env);
		const sql = postgres(config.databaseUrl, { max: 1 });
		try {
			await sql`SELECT 1`;
			// The columns of migration 0015 must be there: a server whose migrations did not run yet is "not set up", not a failure to repeat blindly.
			await sql`SELECT join_code_hash FROM workers LIMIT 0`;
		} catch (error) {
			await sql.end({ timeout: 1 }).catch(() => undefined);
			throw error;
		}
		return { repo: createRepo(drizzle(sql)), close: () => sql.end({ timeout: 5 }) };
	},
	credentials: ({ prefix, scriptPath }) => windowsCredentials({ prefix, run: powershellRunner(scriptPath ?? fileURLToPath(new URL("../worker/credential-store.ps1", import.meta.url))) }),
	readText: async (path) => { try { return await readFile(path, "utf8"); } catch { return null; } },
	writeText: (path, text) => writeFile(path, text, "utf8"),
	platform: process.platform,
	now: () => new Date(),
	out: (line) => { process.stdout.write(`${line}\n`); },
	err: (text) => { process.stderr.write(text); },
});

if (import.meta.main) {
	try { process.exitCode = await runProvision(process.argv.slice(2), realDeps()); }
	catch (error) { reportCliFailure(error, "provisioning failed", USAGE); }
}
