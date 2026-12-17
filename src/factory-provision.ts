import type { RuntimePorts } from "./ports.js";
import type { ApiResult, JsonValue, ProgressEvent } from "./output.js";

import { atomicWrite, joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, FACTORY_IO, FACTORY_JOIN, FACTORY_MACHINE, FACTORY_NOT_INSTALLED, FACTORY_OWNER, FACTORY_PROVISION, PROGRESS_CODE_SECRET_IN_ARGUMENTS } from "./output.js";
import { readPointer, releaseDirOf } from "./factory-release.js";
import type { FactoryLayout } from "./factory-release.js";
import { readServerConfig } from "./factory-server.js";
import type { ServerConfig } from "./factory-server.js";

// Who creates the first owner and the machine rows, and how a new machine proves it belongs (owner's decision of 1 Dec; deployment.md
// "Setting up the server and joining machines"). Rig only starts the release's own scripts and shows what they answer; every secret is
// handled by them (factory/deploy/provision.ts, factory/deploy/join.ts):
//   `install --server [--owner-name <name>] [--telegram-user-id <id>]`  the first owner with its owner token (printed once) and this
//        machine as the first worker (its token goes to the credential store, never to this command's output). Without a name the owner is
//        asked on a terminal (the account name is the offered default), or gets the account name with no terminal; a server that already
//        has an owner keeps it and is asked nothing. A database that is not up is `pending`: the setup is written to `setup-pending.json`
//        and the supervisor finishes it (completePendingSetup), with the owner token kept in the credential store for `status` to show once.
//   `install --join [<code>]`   registers this machine with the one-time code of `machine add`; the worker token goes to the credential
//        store. The code is a secret and is not an argument: it is typed hidden on a terminal, or read from standard input. A code that is
//        given as an argument still works, with a warning that it stays in the shell history.
//   `owner token`             on the server: revokes the owner's live tokens and issues a new owner token (printed once), for an owner who lost it
//   `machine add <name>`      on the server: a worker row for a machine that is not there yet, and the code it joins with (printed once)
// The join code reaches the script on its standard input, never as an argument of the child process; no secret is put in an environment.
export type ProvisionRequest =
	| { kind: "none" }
	| { kind: "owner"; ownerName: string | null; telegramUserId: string | null }
	// `code` null: `--join` was given without a value, so the code is asked for (joinCodeFrom).
	| { kind: "join"; code: string | null };

// The flags of the provisioning steps and the combinations they allow, or null for one that makes no sense: an owner flag without `--server`,
// `--join` with the server's flags or `--rollback`, a Telegram id that is not a number.
export const readProvisionRequest = (args: readonly string[]): ProvisionRequest | null => {
	const values = (flag: string): string[] => args.flatMap((argument, index) => (argument === flag && args[index + 1] !== undefined ? [args[index + 1]!] : []));
	const [owners, telegrams] = [values("--owner-name"), values("--telegram-user-id")];
	const joinAt = args.indexOf("--join");
	const server = args.includes("--server");
	const serverFlags = server || args.includes("--no-server") || args.includes("--rollback") || values("--secrets-dir").length > 0 || values("--env").length > 0;
	if (joinAt >= 0) {
		if (serverFlags || owners.length > 0 || telegrams.length > 0) return null;
		const next = args[joinAt + 1];
		return { kind: "join", code: next === undefined || next.startsWith("--") ? null : next };
	}
	if (owners.length > 0 || telegrams.length > 0) {
		if (!server) return null;
		if (telegrams[0] !== undefined && !/^\d{1,18}$/u.test(telegrams[0])) return null;
		return { kind: "owner", ownerName: owners[0] ?? null, telegramUserId: telegrams[0] ?? null };
	}
	return server ? { kind: "owner", ownerName: null, telegramUserId: null } : { kind: "none" };
};

// The same rule as the database's (factory/api/provisioning.ts `NAME`): checked here so a name that would be refused is never written to
// the pending setup, where only the supervisor would find out.
const OWNER_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/u;
const NAME_ATTEMPTS = 3;

// Whatever a script says on standard error is shown to the person; a token or a code in it (it should hold none) is cut out first.
const scrub = (text: string): string => text.replace(/\baf[kj]_[A-Za-z0-9_-]+/gu, "[secret]").trim().slice(0, 600);

// The one JSON line a script prints on success; null when there is none.
const lastObject = (stdout: string): Record<string, JsonValue> | null => {
	for (const line of stdout.split(/\r?\n/u).reverse()) {
		if (!line.trim().startsWith("{")) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, JsonValue>;
		} catch { /* not the line */ }
	}
	return null;
};

const SCRIPT_TIMEOUT_MS = 120_000;
const EXIT_DATABASE = 3;
const EXIT_NO_TOKEN = 5;

type Ready = { dir: string; config: ServerConfig | null };
const releaseOf = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<ApiResult<Ready & { server: boolean }>> => {
	const pointer = await readPointer(runtime, layout);
	if (pointer === null) return apiFail(FACTORY_NOT_INSTALLED, messagesFor(runtime.language).factory.notInstalled());
	const server = await readServerConfig(runtime, layout);
	return apiOk({ dir: releaseDirOf(layout, pointer.commit), config: server.kind === "ok" ? server.config : null, server: server.kind === "ok" });
};

// The environment the server's own processes get (`AF_SECRETS_DIR` and the settings of server.json): the script reads its database password
// from the secrets folder, as the API does; no password is given.
const serverEnvironment = (config: ServerConfig): Record<string, string> => ({ ...config.env, AF_SECRETS_DIR: config.secretsDir });

const dropFile = async (runtime: RuntimePorts, path: string): Promise<void> => {
	try { await runtime.fs.remove(path); }
	catch { /* already gone */ }
};

// ---- the join code: a secret that is never an argument ---------------------------------------------------------------------

/**
 * The join code of `install --join [<code>]`: the value when one was given (with a warning, it is in the shell history and the process
 * list now), else typed hidden on a terminal, else the first line of standard input. Resolved before anything is installed.
 */
export const joinCodeFrom = async (runtime: RuntimePorts, given: string | null, writeProgress: (event: ProgressEvent) => void): Promise<ApiResult<string>> => {
	const messages = messagesFor(runtime.language).factory;
	if (given !== null) {
		writeProgress({ code: PROGRESS_CODE_SECRET_IN_ARGUMENTS, data: { flag: "--join", message: messages.secretInArguments("--join") } });
		return apiOk(given);
	}
	if (runtime.terminal.interactive()) {
		const typed = await runtime.terminal.ask(messages.joinCodePrompt(), { hidden: true });
		if (typed === null) return apiFail(FACTORY_JOIN, messages.joinCodeCancelled());
		const code = typed.trim();
		return code === "" ? apiFail(FACTORY_JOIN, messages.joinCodeMissing()) : apiOk(code);
	}
	const line = (await runtime.stdin.read()).split(/\r?\n/u).map((text) => text.trim()).find((text) => text !== "") ?? "";
	return line === "" ? apiFail(FACTORY_JOIN, messages.joinCodeMissing()) : apiOk(line);
};

// ---- install --server ------------------------------------------------------------------------------------------------------

// What the server setup runs with. `ownerNameGiven` false: the name is a guess (the account name, or what the person typed when asked) and
// is used only when the server has no owner; a server that has one keeps it.
type ServerSetupRequest = { ownerName: string; ownerNameGiven: boolean; telegramUserId: string | null };

const setupArguments = (layout: FactoryLayout, setup: ServerSetupRequest): string[] => [
	"server", "--factory-root", layout.root, setup.ownerNameGiven ? "--owner-name" : "--default-owner-name", setup.ownerName,
	...(setup.telegramUserId === null ? [] : ["--telegram-user-id", setup.telegramUserId]),
];

const accountName = (runtime: RuntimePorts): string => runtime.environment.get("USERNAME") ?? runtime.environment.get("USER") ?? "";

// Whether the server has an owner: true or false, or null when the database cannot say (not up yet, not set up, or anything else).
const serverHasOwner = async (runtime: RuntimePorts, ready: Ready & { config: ServerConfig }): Promise<{ exists: boolean | null; down: string | null }> => {
	const ran = await runtime.process.run("node", [joinPath(ready.dir, "factory", "deploy", "provision.ts"), "owner-exists"], { environment: serverEnvironment(ready.config), timeoutMs: SCRIPT_TIMEOUT_MS });
	if (!ran.ok) return { exists: null, down: null };
	if (ran.value.exitCode === EXIT_DATABASE) return { exists: null, down: scrub(ran.value.stderr) };
	const parsed = ran.value.exitCode === 0 ? lastObject(ran.value.stdout) : null;
	return { exists: typeof parsed?.exists === "boolean" ? parsed.exists : null, down: null };
};

// The owner's name when none was given and the server has no owner yet: asked on a terminal (the account name is the default, an empty line
// takes it), the account name itself with no terminal. null: the person gave up.
const chooseOwnerName = async (runtime: RuntimePorts): Promise<ApiResult<string>> => {
	const messages = messagesFor(runtime.language).factory;
	const account = accountName(runtime);
	if (!runtime.terminal.interactive()) {
		if (account === "") return apiFail(FACTORY_PROVISION, messages.ownerNameMissing());
		return OWNER_NAME.test(account) ? apiOk(account) : apiFail(FACTORY_PROVISION, messages.ownerNameInvalid(account));
	}
	for (let attempt = 0; attempt < NAME_ATTEMPTS; attempt += 1) {
		const answer = await runtime.terminal.ask(attempt === 0 ? messages.ownerNamePrompt() : messages.ownerNameRetryPrompt(), account === "" ? {} : { defaultValue: account });
		if (answer === null) return apiFail(FACTORY_PROVISION, messages.ownerNameCancelled());
		if (OWNER_NAME.test(answer.trim())) return apiOk(answer.trim());
	}
	return apiFail(FACTORY_PROVISION, messages.ownerNameMissing());
};

/** `install --server`: the first owner and this machine's worker. A database that is not up yet is "pending": the supervisor finishes it. */
export const provisionServer = async (runtime: RuntimePorts, layout: FactoryLayout, request: { ownerName: string | null; telegramUserId: string | null }): Promise<ApiResult<Record<string, JsonValue>>> => {
	const messages = messagesFor(runtime.language).factory;
	const ready = await releaseOf(runtime, layout);
	if (!ready.ok) return ready;
	const config = ready.value.config;
	if (config === null) return apiFail(FACTORY_PROVISION, messages.machineNotServer());

	let setup: ServerSetupRequest;
	if (request.ownerName !== null) {
		if (!OWNER_NAME.test(request.ownerName)) return apiFail(FACTORY_PROVISION, messages.ownerNameInvalid(request.ownerName));
		setup = { ownerName: request.ownerName, ownerNameGiven: true, telegramUserId: request.telegramUserId };
	} else {
		const owner = await serverHasOwner(runtime, { ...ready.value, config });
		if (owner.exists === true) {
			// Kept: the name is only the script's required argument, the existing owner is found first (an empty account name gets a placeholder).
			setup = { ownerName: accountName(runtime) || "owner", ownerNameGiven: false, telegramUserId: request.telegramUserId };
		} else {
			const name = await chooseOwnerName(runtime);
			if (!name.ok) return name;
			setup = { ownerName: name.value, ownerNameGiven: false, telegramUserId: request.telegramUserId };
			if (owner.down !== null) return await markPending(runtime, layout, setup, owner.down);
		}
	}

	const ran = await runtime.process.run("node", [joinPath(ready.value.dir, "factory", "deploy", "provision.ts"), ...setupArguments(layout, setup)], { environment: serverEnvironment(config), timeoutMs: SCRIPT_TIMEOUT_MS });
	if (!ran.ok) return apiFail(FACTORY_PROVISION, messages.provisionFailed(scrub(ran.error)));
	const { exitCode, stdout, stderr } = ran.value;
	if (exitCode === EXIT_DATABASE) return await markPending(runtime, layout, setup, scrub(stderr));
	const parsed = exitCode === 0 ? lastObject(stdout) : null;
	if (parsed === null) return apiFail(FACTORY_PROVISION, messages.provisionFailed(scrub(stderr) || String(exitCode)));
	// Done here, so a setup an earlier run left pending is not run a second time by the supervisor.
	await dropFile(runtime, layout.setupPending);
	return apiOk({ status: "done", ...parsed });
};

// ---- the pending setup, finished by the supervisor ---------------------------------------------------------------------------

type PendingSetup = ServerSetupRequest & { writtenAt: string };

const markPending = async (runtime: RuntimePorts, layout: FactoryLayout, setup: ServerSetupRequest, reason: string): Promise<ApiResult<Record<string, JsonValue>>> => {
	const text = `${JSON.stringify({ ...setup, writtenAt: runtime.clock.nowText() })}\n`;
	const written = await atomicWrite(runtime.fs, layout.setupPending, text, messagesFor(runtime.language));
	if (!written.ok) return apiFail(FACTORY_IO, messagesFor(runtime.language).factory.io(written.error));
	return apiOk({ status: "pending", reason, completion: "supervisor" });
};

export type PendingSetupState = { kind: "absent" } | { kind: "invalid"; problem: string } | { kind: "ok"; setup: PendingSetup };

/** The setup `install --server` left for the supervisor, or why the file is not one. A new `writtenAt` is a new request. */
export const readPendingSetup = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<PendingSetupState> => {
	if ((await runtime.fs.stat(layout.setupPending)) === null) return { kind: "absent" };
	let value: unknown;
	try { value = JSON.parse(await runtime.fs.readText(layout.setupPending)); }
	catch { return { kind: "invalid", problem: "json" }; }
	if (typeof value !== "object" || value === null || Array.isArray(value)) return { kind: "invalid", problem: "json" };
	const { ownerName, ownerNameGiven, telegramUserId, writtenAt } = value as Record<string, unknown>;
	if (typeof ownerName !== "string" || !OWNER_NAME.test(ownerName)) return { kind: "invalid", problem: "ownerName" };
	if (typeof ownerNameGiven !== "boolean") return { kind: "invalid", problem: "ownerNameGiven" };
	if (telegramUserId !== null && (typeof telegramUserId !== "string" || !/^\d{1,18}$/u.test(telegramUserId))) return { kind: "invalid", problem: "telegramUserId" };
	if (typeof writtenAt !== "string") return { kind: "invalid", problem: "writtenAt" };
	return { kind: "ok", setup: { ownerName, ownerNameGiven, telegramUserId: telegramUserId ?? null, writtenAt } };
};

export type SetupAttempt =
	| { kind: "done" }
	// The database is not up or not set up yet: try again later.
	| { kind: "not-ready"; reason: string }
	// Refused or broken: trying again would change nothing.
	| { kind: "failed"; reason: string };

/**
 * One try at the pending setup, for the supervisor. The owner token is not printed: the script keeps it in the credential store and
 * writes the marker `status` looks for, so nothing secret reaches this process, a log or a file of Rig. The worker token goes to the store
 * as always. Done removes the pending file.
 */
export const completePendingSetup = async (runtime: RuntimePorts, layout: FactoryLayout, setup: ServerSetupRequest): Promise<SetupAttempt> => {
	const ready = await releaseOf(runtime, layout);
	if (!ready.ok) return { kind: "failed", reason: ready.error.message };
	if (ready.value.config === null) return { kind: "failed", reason: messagesFor(runtime.language).factory.machineNotServer() };
	const ran = await runtime.process.run("node", [joinPath(ready.value.dir, "factory", "deploy", "provision.ts"), ...setupArguments(layout, setup), "--keep-owner-token"], { environment: serverEnvironment(ready.value.config), timeoutMs: SCRIPT_TIMEOUT_MS });
	if (!ran.ok) return { kind: "failed", reason: scrub(ran.error) };
	if (ran.value.exitCode === EXIT_DATABASE) return { kind: "not-ready", reason: scrub(ran.value.stderr) };
	if (ran.value.exitCode !== 0) return { kind: "failed", reason: scrub(ran.value.stderr) || String(ran.value.exitCode) };
	await dropFile(runtime, layout.setupPending);
	return { kind: "done" };
};

// ---- the owner's notice of a supervisor that gave up ------------------------------------------------------------------------

export type SupervisorNoticeKind = "gave-up" | "recovered";

/**
 * Tells the factory's own notice table that the supervisor gave up on a process, or that it no longer has: the script opens one
 * `infrastructure_unavailable` notice (the owner's existing notice path; the client delivers it) or resolves it. Server only: only the server
 * reaches the database. `not-ready`: the database does not answer yet, ask again later.
 */
export const setSupervisorNotice = async (runtime: RuntimePorts, layout: FactoryLayout, kind: SupervisorNoticeKind): Promise<SetupAttempt> => {
	const ready = await releaseOf(runtime, layout);
	if (!ready.ok) return { kind: "failed", reason: ready.error.message };
	if (ready.value.config === null) return { kind: "failed", reason: messagesFor(runtime.language).factory.machineNotServer() };
	const ran = await runtime.process.run("node", [joinPath(ready.value.dir, "factory", "deploy", "provision.ts"), kind === "gave-up" ? "supervisor-gave-up" : "supervisor-recovered"], { environment: serverEnvironment(ready.value.config), timeoutMs: SCRIPT_TIMEOUT_MS });
	if (!ran.ok) return { kind: "failed", reason: scrub(ran.error) };
	if (ran.value.exitCode === EXIT_DATABASE) return { kind: "not-ready", reason: scrub(ran.value.stderr) };
	if (ran.value.exitCode !== 0) return { kind: "failed", reason: scrub(ran.value.stderr) || String(ran.value.exitCode) };
	return { kind: "done" };
};

// ---- the owner token, shown once by `status` ------------------------------------------------------------------------------

export type OwnerTokenOutcome = { kind: "none" } | { kind: "shown"; token: string } | { kind: "error"; reason: string };

/**
 * The owner token the supervisor kept for a person who was not there. The marker says one waits; the script hands it over once (it drops it
 * from the credential store before it prints), and only then is the marker removed. A token that cannot be handed over stays for the next look.
 */
export const takeOwnerToken = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<OwnerTokenOutcome> => {
	if ((await runtime.fs.stat(layout.ownerTokenFlag)) === null) return { kind: "none" };
	const ready = await releaseOf(runtime, layout);
	if (!ready.ok) return { kind: "error", reason: ready.error.message };
	const ran = await runtime.process.run("node", [joinPath(ready.value.dir, "factory", "deploy", "provision.ts"), "owner-token-take", "--factory-root", layout.root], { timeoutMs: SCRIPT_TIMEOUT_MS });
	if (!ran.ok) return { kind: "error", reason: scrub(ran.error) };
	if (ran.value.exitCode === EXIT_NO_TOKEN) {
		// The marker without a token: shown already, or the store never got it.
		await dropFile(runtime, layout.ownerTokenFlag);
		return { kind: "none" };
	}
	const parsed = ran.value.exitCode === 0 ? lastObject(ran.value.stdout) : null;
	if (parsed === null || typeof parsed.token !== "string") return { kind: "error", reason: scrub(ran.value.stderr) || String(ran.value.exitCode) };
	await dropFile(runtime, layout.ownerTokenFlag);
	return { kind: "shown", token: parsed.token };
};

// ---- install --join, machine add ---------------------------------------------------------------------------------------------

/** `install --join`, with the code already resolved (joinCodeFrom). */
export const joinServer = async (runtime: RuntimePorts, layout: FactoryLayout, code: string): Promise<ApiResult<Record<string, JsonValue>>> => {
	const messages = messagesFor(runtime.language).factory;
	const ready = await releaseOf(runtime, layout);
	if (!ready.ok) return ready;
	const ran = await runtime.process.run("node", [joinPath(ready.value.dir, "factory", "deploy", "join.ts"), "--factory-root", layout.root], { input: `${code}\n`, timeoutMs: SCRIPT_TIMEOUT_MS });
	if (!ran.ok) return apiFail(FACTORY_JOIN, messages.joinFailed(scrub(ran.error).split(code).join("[secret]")));
	const { exitCode, stdout, stderr } = ran.value;
	const parsed = exitCode === 0 ? lastObject(stdout) : null;
	if (parsed === null) return apiFail(FACTORY_JOIN, messages.joinFailed(scrub(stderr).split(code).join("[secret]") || String(exitCode)));
	return apiOk(parsed);
};

/**
 * `owner token`: on the server only (the server mark; the script then proves it by the server's own database account, as `machine add`).
 * It first shows which tokens it will revoke (count and creation dates) and asks for the owner's name, typed (a wrong name or no terminal
 * changes nothing; no flag skips this). It then revokes the owner's live tokens and issues a new one, shown once in the answer's `token`, like the install's. No secret is put in an
 * argument or an environment, and the answer is the only place the secret goes; what the script says on standard error is scrubbed.
 */
export const reissueOwnerToken = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<ApiResult<Record<string, JsonValue>>> => {
	const messages = messagesFor(runtime.language).factory;
	const ready = await releaseOf(runtime, layout);
	if (!ready.ok) return ready;
	if (ready.value.config === null) return apiFail(FACTORY_OWNER, messages.machineNotServer());
	// The second press (owner's decision of 1 Dec): the owner's name, typed on the server. No terminal: refused before any script runs.
	// No flag skips it. The script checks the name again in the transaction that revokes.
	if (!runtime.terminal.interactive()) return apiFail(FACTORY_OWNER, messages.ownerTokenNoTerminal());
	const script = joinPath(ready.value.dir, "factory", "deploy", "provision.ts");
	const environment = serverEnvironment(ready.value.config);
	const previewRun = await runtime.process.run("node", [script, "owner-token-preview"], { environment, timeoutMs: SCRIPT_TIMEOUT_MS });
	if (!previewRun.ok) return apiFail(FACTORY_OWNER, messages.ownerTokenFailed(scrub(previewRun.error)));
	const preview = previewRun.value.exitCode === 0 ? lastObject(previewRun.value.stdout) : null;
	const owner = preview?.owner;
	const ownerName = typeof owner === "object" && owner !== null && !Array.isArray(owner) && typeof owner.name === "string" ? owner.name : null;
	if (preview === null || ownerName === null || typeof preview.count !== "number" || !Array.isArray(preview.created)) {
		return apiFail(FACTORY_OWNER, messages.ownerTokenFailed(scrub(previewRun.value.stderr) || String(previewRun.value.exitCode)));
	}
	const typed = await runtime.terminal.ask(`${messages.ownerTokenWillRevoke(ownerName, preview.count, preview.created.map(String))}\n${messages.ownerTokenConfirmPrompt()}`);
	if (typed === null) return apiFail(FACTORY_OWNER, messages.ownerTokenCancelled());
	if (typed.trim() !== ownerName) return apiFail(FACTORY_OWNER, messages.ownerTokenNameMismatch());
	const ran = await runtime.process.run("node", [script, "owner-token", "--confirm-owner-name", ownerName], { environment, timeoutMs: SCRIPT_TIMEOUT_MS });
	if (!ran.ok) return apiFail(FACTORY_OWNER, messages.ownerTokenFailed(scrub(ran.error)));
	const { exitCode, stdout, stderr } = ran.value;
	const parsed = exitCode === 0 ? lastObject(stdout) : null;
	if (parsed === null || typeof parsed.token !== "string") return apiFail(FACTORY_OWNER, messages.ownerTokenFailed(scrub(stderr) || String(exitCode)));
	return apiOk(parsed);
};

/** `machine add <name>`: on the server only. */
export const addMachine = async (runtime: RuntimePorts, layout: FactoryLayout, name: string): Promise<ApiResult<Record<string, JsonValue>>> => {
	const messages = messagesFor(runtime.language).factory;
	const ready = await releaseOf(runtime, layout);
	if (!ready.ok) return ready;
	if (ready.value.config === null) return apiFail(FACTORY_MACHINE, messages.machineNotServer());
	const ran = await runtime.process.run("node", [joinPath(ready.value.dir, "factory", "deploy", "provision.ts"), "machine-add", "--name", name], { environment: serverEnvironment(ready.value.config), timeoutMs: SCRIPT_TIMEOUT_MS });
	if (!ran.ok) return apiFail(FACTORY_MACHINE, messages.machineAddFailed(scrub(ran.error)));
	const { exitCode, stdout, stderr } = ran.value;
	const parsed = exitCode === 0 ? lastObject(stdout) : null;
	if (parsed === null) return apiFail(FACTORY_MACHINE, messages.machineAddFailed(scrub(stderr) || String(exitCode)));
	return apiOk(parsed);
};
