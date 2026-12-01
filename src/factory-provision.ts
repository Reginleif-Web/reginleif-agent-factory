import type { RuntimePorts } from "./ports.js";
import type { ApiResult, JsonValue } from "./output.js";

import { joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, FACTORY_JOIN, FACTORY_MACHINE, FACTORY_NOT_INSTALLED, FACTORY_PROVISION } from "./output.js";
import { readPointer, releaseDirOf } from "./factory-release.js";
import type { FactoryLayout } from "./factory-release.js";
import { readServerConfig } from "./factory-server.js";
import type { ServerConfig } from "./factory-server.js";

// Who creates the first owner and the machine rows, and how a new machine proves it belongs (owner's decision of 1 Dec; deployment.md
// "Setting up the server and joining machines"). Rig only starts the release's own scripts and shows what they answer; every secret is
// handled by them (factory/deploy/provision.ts, factory/deploy/join.ts):
//   `install --server [--owner-name <name>] [--telegram-user-id <id>]`  the first owner with its owner token (printed once) and this
//        machine as the first worker (its token goes to the credential store, never to this command's output)
//   `install --join <code>`   registers this machine with the one-time code of `machine add`; the worker token goes to the credential store
//   `machine add <name>`      on the server: a worker row for a machine that is not there yet, and the code it joins with (printed once)
// The join code reaches the script on its standard input, never as an argument of the child process; no secret is put in an environment.
export type ProvisionRequest =
	| { kind: "none" }
	| { kind: "owner"; ownerName: string | null; telegramUserId: string | null }
	| { kind: "join"; code: string };

// The flags of the provisioning steps and the combinations they allow, or null for one that makes no sense: an owner flag without `--server`,
// `--join` with the server's flags or `--rollback`, a Telegram id that is not a number.
export const readProvisionRequest = (args: readonly string[]): ProvisionRequest | null => {
	const values = (flag: string): string[] => args.flatMap((argument, index) => (argument === flag && args[index + 1] !== undefined ? [args[index + 1]!] : []));
	const [owners, telegrams, joins] = [values("--owner-name"), values("--telegram-user-id"), values("--join")];
	const server = args.includes("--server");
	const serverFlags = server || args.includes("--no-server") || args.includes("--rollback") || values("--secrets-dir").length > 0 || values("--env").length > 0;
	if (joins.length > 0) {
		if (serverFlags || owners.length > 0 || telegrams.length > 0) return null;
		return { kind: "join", code: joins[0]! };
	}
	if (owners.length > 0 || telegrams.length > 0) {
		if (!server) return null;
		if (telegrams[0] !== undefined && !/^\d{1,18}$/u.test(telegrams[0])) return null;
		return { kind: "owner", ownerName: owners[0] ?? null, telegramUserId: telegrams[0] ?? null };
	}
	return server ? { kind: "owner", ownerName: null, telegramUserId: null } : { kind: "none" };
};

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

/** `install --server`: the first owner and this machine's worker. A database that is not up yet is "pending", not a failure: run it again. */
export const provisionServer = async (runtime: RuntimePorts, layout: FactoryLayout, request: { ownerName: string | null; telegramUserId: string | null }): Promise<ApiResult<Record<string, JsonValue>>> => {
	const messages = messagesFor(runtime.language).factory;
	const ready = await releaseOf(runtime, layout);
	if (!ready.ok) return ready;
	if (ready.value.config === null) return apiFail(FACTORY_PROVISION, messages.machineNotServer());
	// Without a name the account name of whoever runs the command is the default, and a server that already has an owner keeps it
	// (the script only creates an owner for a name it does not find, and for a default name only when there is none).
	const fallback = request.ownerName === null ? (runtime.environment.get("USERNAME") ?? runtime.environment.get("USER") ?? "") : "";
	if (request.ownerName === null && fallback === "") return apiFail(FACTORY_PROVISION, messages.ownerNameMissing());
	const args = ["server", "--factory-root", layout.root, request.ownerName === null ? "--default-owner-name" : "--owner-name", request.ownerName ?? fallback,
		...(request.telegramUserId === null ? [] : ["--telegram-user-id", request.telegramUserId])];
	const ran = await runtime.process.run("node", [joinPath(ready.value.dir, "factory", "deploy", "provision.ts"), ...args], { environment: serverEnvironment(ready.value.config), timeoutMs: SCRIPT_TIMEOUT_MS });
	if (!ran.ok) return apiFail(FACTORY_PROVISION, messages.provisionFailed(scrub(ran.error)));
	const { exitCode, stdout, stderr } = ran.value;
	if (exitCode === 3) return apiOk({ status: "pending", reason: scrub(stderr) });
	const parsed = exitCode === 0 ? lastObject(stdout) : null;
	if (parsed === null) return apiFail(FACTORY_PROVISION, messages.provisionFailed(scrub(stderr) || String(exitCode)));
	return apiOk({ status: "done", ...parsed });
};

/** `install --join <code>`. */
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
