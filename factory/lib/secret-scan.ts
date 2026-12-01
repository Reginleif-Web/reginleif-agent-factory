// The secret scan of history.md rule (b): the one list of patterns that every writer of free text in the factory database
// uses (the history and the chronicle now; the registry and the audit are named by the same sentence of history.md and
// take this function when their own write paths are touched). A hit refuses the write; the answer names the pattern, never
// the matched text, so a refusal cannot leak what it refused.
//
// Honest limit (security.md T12): a secret that matches no pattern is not found. The emergency erase (history.md) exists for
// the one that got through.

export type SecretPattern = { name: string; pattern: RegExp };

// Formats of well-known credentials. Each pattern is anchored on its fixed prefix or shape, so ordinary prose does not match.
const KNOWN: readonly SecretPattern[] = [
	{ name: "private_key_block", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
	{ name: "aws_access_key_id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
	{ name: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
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
const RANDOM_RUN = /[A-Za-z0-9_-]{32,}/g;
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

const looksRandom = (run: string): boolean => /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run) && entropy(run) >= RANDOM_MIN_ENTROPY;

export const SECRET_PATTERN_NAMES: readonly string[] = [...KNOWN.map((entry) => entry.name), "random_token"];

// The name of the first pattern that matches, or null. Never returns the matched text.
export const findSecret = (text: string): string | null => {
	for (const { name, pattern } of KNOWN) if (pattern.test(text)) return name;
	for (const match of text.matchAll(RANDOM_RUN)) if (looksRandom(match[0])) return "random_token";
	return null;
};
