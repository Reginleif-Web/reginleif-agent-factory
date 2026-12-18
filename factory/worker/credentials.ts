// Secrets of the executor: the API token, the Temporal client certificate and key, the Git credentials (security.md,
// "Secrets and rotation"). They live in the Windows credential store and are read by name when they are needed; they are
// never put into the environment of any process, never written to a file of the worker, never logged. Everything that needs a
// secret takes a `CredentialStore`, so a test hands it a memory store with canary values and then looks for them in every sink.
import { execFileHidden as execFile } from "../process-hygiene/hidden-process.ts";

import { errorTail } from "../lib/process-output.ts";
import { secretValuesOfEnv } from "../lib/secret-scan.ts";

export interface CredentialStore {
	/** The secret named `name`, or null when there is none. Throws when the store cannot be read (never read as "none"). */
	read(name: string): Promise<string | null>;
}

export interface WritableCredentialStore extends CredentialStore {
	write(name: string, secret: string): Promise<void>;
}

/**
 * A store that can also drop a secret it holds: only for a secret that is handed over once (the owner token that `install --server` made
 * while no person was there to read it). `discard` answers true when this call dropped it and false when there was none, so of two
 * readers racing for the same secret only the one whose `discard` answered true may show it.
 */
export interface ErasableCredentialStore extends WritableCredentialStore {
	discard(name: string): Promise<boolean>;
}

/** Names of the secrets the executor itself uses. Git credentials are `git:<host>`. */
export const CREDENTIAL_OWNER_TOKEN = "owner-token-pending";
export const CREDENTIAL_API_TOKEN = "worker-token";
export const CREDENTIAL_CERTIFICATE = "worker-certificate";
export const CREDENTIAL_KEY = "worker-key";
/**
 * The OpenAI API key (security.md "The model API key"). Read by name by the `api-call` program for every call it makes, so a rotated key
 * is used by the next call without a restart; never in the environment of any process, a database, a log, an event or an artifact.
 */
export const CREDENTIAL_OPENAI_KEY = "openai-key";
export const gitCredentialName = (host: string): string => `git:${host.toLowerCase()}`;

/**
 * The Git credential `git:<host>` of a remote address: `{"username": ..., "secret": ...}`. Null when the address has no host (a
 * local path, an scp-style address) or the store holds none: the remote needs no credential the worker has.
 */
export async function readGitCredential(store: CredentialStore, remoteUrl: string): Promise<{ readonly username: string; readonly secret: string } | null> {
	let host: string;
	try {
		host = new URL(remoteUrl).host;
	} catch {
		return null;
	}
	const stored = await store.read(gitCredentialName(host));
	if (stored === null) return null;
	const parsed: unknown = JSON.parse(stored);
	const username = (parsed as { username?: unknown } | null)?.username;
	const secret = (parsed as { secret?: unknown } | null)?.secret;
	if (typeof username !== "string" || typeof secret !== "string") throw new Error(`the Git credential for ${host} is not {username, secret}`);
	return { username, secret };
}

/** A credential holds at most 2560 bytes (CRED_MAX_CREDENTIAL_BLOB_SIZE); a certificate and an ECDSA key are far below it. */
export const MAX_SECRET_BYTES = 2560;

export function memoryCredentials(entries: Readonly<Record<string, string>> = {}): ErasableCredentialStore {
	const map = new Map(Object.entries(entries));
	return {
		read: async (name) => map.get(name) ?? null,
		write: async (name, secret) => {
			map.set(name, secret);
		},
		discard: async (name) => map.delete(name),
	};
}

/** Runs the PowerShell program of the store: one action, the secret (base64) on stdin when it writes. */
export type ScriptRunner = (args: readonly string[], stdin: string | null) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;

export const powershellRunner = (scriptPath: string, powershell = "powershell.exe"): ScriptRunner => (args, stdin) =>
	new Promise((resolve, reject) => {
		const child = execFile(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...args], { windowsHide: true, timeout: 30_000 }, (error, stdout, stderr) => {
			if (error === null) return resolve({ code: 0, stdout, stderr });
			const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
			if (typeof code === "number") return resolve({ code, stdout, stderr });
			reject(error);
		});
		child.stdin?.end(stdin ?? "");
	});

/** The Windows credential store: generic credentials `<prefix>/<name>` of the current user. */
export function windowsCredentials(options: { readonly prefix: string; readonly run: ScriptRunner }): ErasableCredentialStore {
	const target = (name: string): string => {
		if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(name)) throw new Error("a credential name is a plain name");
		return `${options.prefix}/${name}`;
	};
	return {
		read: async (name) => {
			const result = await options.run(["read", target(name)], null);
			if (result.code === 3) return null;
			// The error text of the store may name the target, never the secret; stdout is not echoed.
			if (result.code !== 0) throw new Error(`the credential store cannot be read (exit ${result.code}): ${errorTail(result.stderr)}`);
			return Buffer.from(result.stdout.trim(), "base64").toString("utf8");
		},
		write: async (name, secret) => {
			const bytes = Buffer.from(secret, "utf8");
			if (bytes.length > MAX_SECRET_BYTES) throw new Error(`a credential holds at most ${MAX_SECRET_BYTES} bytes`);
			const result = await options.run(["write", target(name)], bytes.toString("base64"));
			if (result.code !== 0) throw new Error(`the credential store cannot be written (exit ${result.code}): ${errorTail(result.stderr)}`);
		},
		// Exit 3 is "there is no such credential" (the same code `read` uses): another reader dropped it first.
		discard: async (name) => {
			const result = await options.run(["discard", target(name)], null);
			if (result.code === 3) return false;
			if (result.code !== 0) throw new Error(`the credential store cannot be changed (exit ${result.code}): ${errorTail(result.stderr)}`);
			return true;
		},
	};
}

/**
 * Every secret value the worker holds, for the redaction of what it uploads (security.md T12): the secrets of the executor itself, the
 * Git credential of each remote it knows, and the secret-named variables of its environment. A Git credential contributes its secret
 * and its raw stored text.
 */
export async function knownSecretValues(store: CredentialStore, remoteUrls: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<string[]> {
	const out: string[] = [];
	for (const name of [CREDENTIAL_OWNER_TOKEN, CREDENTIAL_API_TOKEN, CREDENTIAL_CERTIFICATE, CREDENTIAL_KEY, CREDENTIAL_OPENAI_KEY]) {
		const value = await store.read(name);
		if (value !== null) out.push(value);
	}
	for (const url of remoteUrls) {
		let host: string;
		try { host = new URL(url).host; } catch { continue; }
		const stored = await store.read(gitCredentialName(host));
		if (stored === null) continue;
		out.push(stored);
		try {
			const secret = (JSON.parse(stored) as { secret?: unknown } | null)?.secret;
			if (typeof secret === "string") out.push(secret);
		} catch { /* the raw text is already in the list */ }
	}
	out.push(...secretValuesOfEnv(env));
	return out;
}

/** The text of an error with every secret value cut out, for the places where an error text is logged or returned. */
export const redact = (text: string, secrets: readonly string[]): string => {
	let out = text;
	for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join("[redacted]");
	return out;
};
