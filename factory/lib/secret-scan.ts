// The secret scan of history.md rule (b): the one list of patterns that every writer of free text in the factory database
// uses: the history and the chronicle (history/service.ts), the registry and the audit (their repositories, through
// refuseSecrets). A hit refuses the write; the answer names the pattern, never the matched text, so a refusal cannot leak
// what it refused.
//
// Honest limit (security.md T12): a secret that matches no pattern is not found. The emergency erase (history.md) exists for
// the one that got through.

export type SecretPattern = { name: string; pattern: RegExp };

// Formats of well-known credentials. Each pattern is anchored on its fixed prefix or shape, so ordinary prose does not match.
// Exported for the masking of a rights call (rights/redact.ts), which replaces only the secret token of a match, never the text around it.
export const SECRET_PATTERNS: readonly SecretPattern[] = [
	{ name: "private_key_block", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
	{ name: "aws_access_key_id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
	{ name: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
	// OpenAI keys: `sk-proj-`, `sk-svcacct-`, `sk-admin-` (body of base64url characters) and the legacy `sk-` plus 48 alphanumerics. Listed
	// before the general provider pattern so a hit names the provider; the general one still catches any other `sk-` key.
	{ name: "openai_api_key", pattern: /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{48}\b)/ },
	{ name: "provider_api_key", pattern: /\bsk-[A-Za-z0-9_-]{20,}/ },
	{ name: "slack_token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
	{ name: "telegram_bot_token", pattern: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
	{ name: "json_web_token", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
	// The factory's own bearer tokens: `afk_<prefix>_<secret>` (api/handlers/shared.ts secretToken, device sessions).
	{ name: "factory_token", pattern: /\bafk_[A-Za-z0-9]+_[A-Za-z0-9_-]{20,}/ },
	{ name: "url_with_password", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@/i },
	{ name: "credential_assignment", pattern: /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\b["']?\s*[:=]\s*["']?[^\s"',;]{8,}/i },
];

// A random-looking run of 32 or more token characters that mixes upper case, lower case and digits and whose characters are
// spread widely enough to be random. The factory's generated secrets (43 characters of base64url) are of this shape;
// a hex digest (one case, 16 symbols) and an ordinary identifier are not. The thresholds are a call: 32 characters is the
// shortest secret the factory itself makes (a 128-bit random value in base64url is 22; its 32-byte secrets are 43), and
// 3.5 bits per character separates random text from words, measured on the samples in tests/secret-scan-unit.test.ts.
export const RANDOM_RUN = /[A-Za-z0-9_-]{32,}/g;
const RANDOM_MIN_ENTROPY = 3.5;

const entropy = (value: string): number => {
	const counts = new Map<string, number>();
	for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
	let bits = 0;
	for (const count of counts.values()) {
		const share = count / value.length;
		bits -= share * Math.log2(share);
	}
	return bits;
};

export const looksRandom = (run: string): boolean => /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run) && entropy(run) >= RANDOM_MIN_ENTROPY;

export const SECRET_PATTERN_NAMES: readonly string[] = [...SECRET_PATTERNS.map((entry) => entry.name), "random_token"];

// The name of the first pattern that matches, or null. Never returns the matched text.
export const findSecret = (text: string): string | null => {
	for (const { name, pattern } of SECRET_PATTERNS) if (pattern.test(text)) return name;
	for (const match of text.matchAll(RANDOM_RUN)) if (looksRandom(match[0])) return "random_token";
	return null;
};

export const REDACTED = "[redacted]";

// The private key block is masked whole (header, body and footer), not only its header line.
const PRIVATE_KEY_BLOCK = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const globalOf = (pattern: RegExp): RegExp => new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);

// Masks every match of the pattern list (security.md T12: a secret in a text artifact is masked, the artifact is kept). Returns the masked
// text and the names of the patterns that matched, never the matched text. Idempotent: the mask itself matches no pattern, so a second
// pass over its own output changes nothing.
export const maskSecrets = (text: string): { text: string; patterns: string[] } => {
	const patterns: string[] = [];
	let out = text;
	for (const { name, pattern } of SECRET_PATTERNS) {
		const global = name === "private_key_block" ? PRIVATE_KEY_BLOCK : globalOf(pattern);
		global.lastIndex = 0;
		const masked = out.replace(global, REDACTED);
		if (masked !== out) { patterns.push(name); out = masked; }
	}
	const randomMasked = out.replace(RANDOM_RUN, (run) => (looksRandom(run) ? REDACTED : run));
	if (randomMasked !== out) { patterns.push("random_token"); out = randomMasked; }
	return { text: out, patterns };
};

// Known secret values (a token, a credential, an environment secret) cut out of a text. Values under 4 characters are not secrets
// worth masking (they would mask ordinary text). Longest first, so a value that contains another is masked whole.
export const maskKnownValues = (text: string, secrets: readonly string[]): string => {
	let out = text;
	for (const secret of [...secrets].sort((a, b) => b.length - a.length)) if (secret.length >= 4) out = out.split(secret).join(REDACTED);
	return out;
};

// The values of the environment variables whose names say they are secrets and whose values are long enough to be one.
const SECRET_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|CERT)/i;
export const secretValuesOfEnv = (env: Readonly<Record<string, string | undefined>>): string[] =>
	Object.entries(env).filter(([name, value]) => SECRET_ENV_NAME.test(name) && typeof value === "string" && value.length >= 8).map(([, value]) => value as string);

// Masks a text artifact: known values, then the patterns. `patterns` names what the pattern scan masked (known values have no name).
export const maskArtifactText = (text: string, secrets: readonly string[]): { text: string; patterns: string[] } => {
	const masked = maskSecrets(maskKnownValues(text, secrets));
	return masked;
};

// The same scan over a value of a text or json column: every string in it, object keys included (a key is free text too).
// Numbers, booleans, null and dates hold no secret text.
export const findSecretIn = (value: unknown): string | null => {
	if (typeof value === "string") return findSecret(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findSecretIn(item);
			if (found) return found;
		}
		return null;
	}
	if (typeof value === "object" && value !== null && !(value instanceof Date)) {
		for (const [key, item] of Object.entries(value)) {
			const found = findSecret(key) ?? findSecretIn(item);
			if (found) return found;
		}
	}
	return null;
};

// The same masking over a value of a text or json column: every string in it and every object key (a key is free text too) goes
// through `maskSecrets`; the shape of the value, its numbers, booleans and nulls stay. A new value is returned; the input is not
// changed. Idempotent as `maskSecrets` is, so the masked form of a masked form is itself: that is what lets a stored value and an
// incoming one be compared after the same call. Keys that become equal after masking are kept apart (`[redacted]`, `[redacted]#2`, ...)
// in the order of their original names, so no value is lost and the result does not depend on the order the keys came in.
export const maskSecretsIn = <T>(value: T): T => maskDeep(value) as T;

const maskDeep = (value: unknown): unknown => {
	if (typeof value === "string") return maskSecrets(value).text;
	if (Array.isArray(value)) return value.map(maskDeep);
	if (typeof value === "object" && value !== null && !(value instanceof Date)) {
		// A Map and Object.fromEntries: a key named `__proto__` stays an own property, as in the parsed JSON.
		const out = new Map<string, unknown>();
		for (const key of Object.keys(value).sort()) {
			const masked = maskSecrets(key).text;
			let name = masked;
			for (let n = 2; out.has(name); n++) name = `${masked}#${n}`;
			out.set(name, maskDeep((value as Record<string, unknown>)[key]));
		}
		return Object.fromEntries(out);
	}
	return value;
};

// history.md rule (b): "The same scan and the same list of patterns serve the registry and the audit." The write layer of those
// two (db/repo/registry.ts, db/repo/audit.ts) calls this before it writes: a hit refuses the write whole, and the error names
// the pattern, never the text. The API answers it with 422 `secret_detected`, as it does for the history.
export class SecretRefusedError extends Error {
	readonly pattern: string;
	constructor(pattern: string) {
		super(`The text matches the secret pattern ${pattern}`);
		this.name = "SecretRefusedError";
		this.pattern = pattern;
	}
}

// The listed fields of `input` are the free text of the write; a field that is not in the object is not scanned.
export const refuseSecrets = (input: object, fields: readonly string[]): void => {
	for (const field of fields) {
		const found = findSecretIn((input as Record<string, unknown>)[field]);
		if (found) throw new SecretRefusedError(found);
	}
};
