import type { RuntimePorts } from "./ports.js";
import type { ApiResult, JsonValue } from "./output.js";

import { atomicWrite } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, FACTORY_IO, FACTORY_SERVER } from "./output.js";
import type { FactoryLayout } from "./factory-release.js";
import { parseServerConfig, readServerConfig } from "./factory-server.js";
import { errorText } from "./result.js";

// `raf factory install --server` marks this machine as the server: it writes `<factory root>/server.json` (factory-server.ts) itself, so
// nobody writes it by hand. The file is checked by the same parser the start uses, so what is written is what the start accepts.
//   --server                       the mark; its secrets folder from `--secrets-dir <absolute path>`, its settings from `--env AF_X=value` (any number)
//   --server on a machine that is already a server keeps the secrets folder and the settings it does not name, and replaces the ones it names
//   --no-server                    removes the mark (running server processes are stopped by `raf factory stop`, which finds them by their identity files)
export type ServerRequest =
	| { kind: "none" }
	| { kind: "remove" }
	| { kind: "set"; secretsDir: string | null; env: Record<string, string> | null };

// Reads the install arguments the server mark cares about; null for a combination that makes no sense: both marks, a secrets folder or a
// setting without `--server`, a malformed `--env`, or any of them with `--rollback`. Argument shapes were checked by the caller.
export const readServerRequest = (args: readonly string[]): ServerRequest | null => {
	const server = args.includes("--server");
	const noServer = args.includes("--no-server");
	const values = (flag: string): string[] => args.flatMap((argument, index) => (argument === flag && args[index + 1] !== undefined ? [args[index + 1]!] : []));
	const secretsDirs = values("--secrets-dir");
	const settings = values("--env");
	if (args.includes("--rollback") && (server || noServer || secretsDirs.length > 0 || settings.length > 0)) return null;
	if (server && noServer) return null;
	if (!server && (secretsDirs.length > 0 || settings.length > 0)) return null;
	if (noServer) return { kind: "remove" };
	if (!server) return { kind: "none" };
	const env: Record<string, string> = {};
	for (const setting of settings) {
		const equals = setting.indexOf("=");
		if (equals <= 0) return null;
		env[setting.slice(0, equals)] = setting.slice(equals + 1);
	}
	return { kind: "set", secretsDir: secretsDirs[0] ?? null, env: settings.length > 0 ? env : null };
};

export type ServerMarkPlan =
	| { kind: "none" }
	| { kind: "remove" }
	| { kind: "write"; text: string };

// What the install would do about the mark, decided and validated before anything is installed.
export const planServerMark = async (runtime: RuntimePorts, layout: FactoryLayout, request: ServerRequest): Promise<ApiResult<ServerMarkPlan>> => {
	if (request.kind !== "set") return apiOk(request);
	const existing = await readServerConfig(runtime, layout);
	const kept = existing.kind === "ok" ? existing.config : null;
	const secretsDir = request.secretsDir ?? kept?.secretsDir;
	const env = request.env ?? kept?.env ?? {};
	// A missing secrets folder is left out of the text, so the validator names it (`secretsDir:absolute-path`).
	const parsed = parseServerConfig(JSON.stringify({ secretsDir, env }));
	if (parsed.kind !== "ok") return apiFail(FACTORY_SERVER, messagesFor(runtime.language).factory.serverConfigInvalid(parsed.kind === "invalid" ? parsed.problem : "absent"));
	return apiOk({ kind: "write", text: `${JSON.stringify(Object.keys(env).length > 0 ? { secretsDir, env } : { secretsDir })}\n` });
};

// Carries the plan out and says what happened: `server` is `written`, `unchanged` (the file already said so), or `removed` (or `absent`).
export const commitServerMark = async (runtime: RuntimePorts, layout: FactoryLayout, plan: ServerMarkPlan): Promise<ApiResult<Record<string, JsonValue>>> => {
	const messages = messagesFor(runtime.language);
	if (plan.kind === "none") return apiOk({});
	if (plan.kind === "remove") {
		if ((await runtime.fs.stat(layout.server)) === null) return apiOk({ role: "worker", server: "absent" });
		try { await runtime.fs.remove(layout.server); }
		catch (error) { return apiFail(FACTORY_IO, messages.factory.io(errorText(error))); }
		return apiOk({ role: "worker", server: "removed" });
	}
	let current: string | null = null;
	try { current = await runtime.fs.readText(layout.server); }
	catch { current = null; }
	if (current === plan.text) return apiOk({ role: "server", server: "unchanged" });
	const written = await atomicWrite(runtime.fs, layout.server, plan.text, messages);
	if (!written.ok) return apiFail(FACTORY_IO, messages.factory.io(written.error));
	return apiOk({ role: "server", server: "written" });
};
