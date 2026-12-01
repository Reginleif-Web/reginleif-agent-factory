import type { RuntimePorts } from "./ports.js";

import { joinPath } from "./file-system.js";
import type { FactoryLayout } from "./factory-release.js";

// A machine is the server when `<factory root>/server.json` exists (deployment.md "Server processes on this machine"). The server parts
// of Rig are optional: without the file a machine starts only the worker and nothing here runs. The file holds facts of the machine and
// no secret: where the secret files are (the processes read their own password file from there) and the AF_* settings of the API and the
// Control Worker that differ from their defaults. A password, a token or a key in it is refused, so it can never be written there by habit.
//
//   { "secretsDir": "C:/Users/me/.raf/factory-secrets", "env": { "AF_PG_PORT": "55432", "AF_API_PORT": "8787" } }
export type ServerConfig = { secretsDir: string; env: Record<string, string> };

export type ServerConfigState =
	| { kind: "absent" }
	| { kind: "invalid"; problem: string }
	| { kind: "ok"; config: ServerConfig };

// The secret files of the two server processes, by the names deploy/setup-secrets.ts gives them (`af_api`, `af_control`).
export const SERVER_SECRET_FILES: readonly string[] = ["af_api", "af_control"];

const ABSOLUTE_PATH = /^([A-Za-z]:[\\/]|[\\/])/u;
const SETTING_NAME = /^AF_[A-Z0-9_]+$/u;
// Names that carry a secret or that Rig itself sets: `AF_SECRETS_DIR` has its own field, and the factory root is an argument.
const SECRET_NAME = /PASSWORD|SECRET|TOKEN|KEY|PASSFILE|CERT/u;
const RESERVED_NAMES = new Set(["AF_FACTORY_ROOT"]);
const KNOWN_FIELDS = new Set(["secretsDir", "env"]);

const parseObject = (text: string): Record<string, unknown> | null => {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
	} catch {
		return null;
	}
};

// Every problem is one token `<field>:<rule>` (data, not prose), so a report names the field without a translation.
export const parseServerConfig = (text: string): ServerConfigState => {
	const value = parseObject(text);
	if (value === null) return { kind: "invalid", problem: "json" };
	const unknown = Object.keys(value).find((key) => !KNOWN_FIELDS.has(key));
	if (unknown !== undefined) return { kind: "invalid", problem: `${unknown}:unknown` };
	const secretsDir = value.secretsDir;
	if (typeof secretsDir !== "string" || !ABSOLUTE_PATH.test(secretsDir)) return { kind: "invalid", problem: "secretsDir:absolute-path" };
	const rawEnv = value.env ?? {};
	if (typeof rawEnv !== "object" || rawEnv === null || Array.isArray(rawEnv)) return { kind: "invalid", problem: "env:object" };
	const env: Record<string, string> = {};
	for (const [name, setting] of Object.entries(rawEnv)) {
		if (!SETTING_NAME.test(name) || RESERVED_NAMES.has(name)) return { kind: "invalid", problem: `env.${name}:name` };
		if (SECRET_NAME.test(name)) return { kind: "invalid", problem: `env.${name}:secret` };
		if (typeof setting !== "string" || setting === "" || /[\r\n\0]/u.test(setting)) return { kind: "invalid", problem: `env.${name}:value` };
		env[name] = setting;
	}
	return { kind: "ok", config: { secretsDir, env } };
};

export const readServerConfig = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<ServerConfigState> => {
	if ((await runtime.fs.stat(layout.server)) === null) return { kind: "absent" };
	let text: string;
	try { text = await runtime.fs.readText(layout.server); }
	catch { return { kind: "invalid", problem: "unreadable" }; }
	return parseServerConfig(text);
};

// The names of the secret files that are not in the secrets directory. Only their presence is looked at, never their content.
export const missingSecrets = async (runtime: RuntimePorts, config: ServerConfig): Promise<string[]> => {
	const missing: string[] = [];
	for (const name of SERVER_SECRET_FILES) if ((await runtime.fs.stat(joinPath(config.secretsDir, name))) === null) missing.push(name);
	return missing;
};
