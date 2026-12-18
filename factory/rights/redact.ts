import { looksRandom, maskSecrets, RANDOM_RUN, REDACTED, SECRET_PATTERNS } from '../lib/secret-scan.ts';
import type { Right } from './check.ts';

// The masking of a rights call (security.md T12, governance.md "A secret in a call"). A tool call of the permission hook carries the tool's
// whole input, and a command line can hold a token or a password. What the factory keeps and shows of the call (the request, the grant copied
// from it, the audit rows the database writes for them, the answers of the API, the prompt of the chief engineer) is the masked form.
//
// Masking is for storage and display only. No decision reads it: the check, the danger rule, the owner's list and the exact match work on the
// raw call as the API received it, in memory (rights/check.ts, rights/call-reading.ts, rights/call-key.ts). So that a person or the chief
// engineer judging the masked form still sees the whole call, the mask replaces the secret token itself and nothing else: a span of token
// characters (below), never a shell metacharacter, a space, a quote, a brace or a line break. `echo password=x&&rm${IFS}-rf${IFS}~` is shown
// as `echo password=[redacted]&&rm${IFS}-rf${IFS}~`, every command and separator in place. Every replacement is checked against that rule as it is made,
// so a pattern that would hide more throws instead of masking.
//
// The general mask of lib/secret-scan.ts (`maskSecrets`, for logs and text artifacts) stays as it is: it masks a whole match, and no decision
// reads its output either.

/** The characters of a secret token: letters, digits and `- _ . / + = : @ ~`. Nothing a shell reads as syntax. */
export const TOKEN_CHARACTERS = 'A-Za-z0-9\\-_./+=:@~';
const TOKEN_SPAN = new RegExp(`^[${TOKEN_CHARACTERS}]+$`, 'u');

export class RedactionError extends Error {}

// The one place a span is replaced. Anything that is not a token span is a defect of a pattern below, never masked silently.
const mask = (span: string): string => {
  if (!TOKEN_SPAN.test(span)) throw new RedactionError('the rights mask may replace a token span only');
  return REDACTED;
};

const global = (pattern: RegExp): RegExp => new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);

// The three general patterns whose match is wider than its secret get a rights form that captures the secret alone:
//  - credential_assignment: the value after `password=` (and the like). The secret is the token run the value starts with; it is masked when the
//    value, up to a space, a quote, `,` or `;`, is 8 characters or more, as the general pattern asks. What follows a metacharacter is not the
//    secret: in `password=x&&rm` only `x` is.
//  - url_with_password: the password between `user:` and `@`, when it is a token run; a field that holds anything else is not a password.
//  - private_key_block: the key material between the header and the footer, never the header, the footer or what lies between them that is
//    not key material. A block without its footer masks the key material of the header's own line only.
const CREDENTIAL = /(\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\b["']?\s*[:=]\s*["']?)([A-Za-z0-9\-_./+=:@~]+)(?=([^\s"',;]*))/giu;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[A-Za-z0-9\-_.+=~]+:)([A-Za-z0-9\-_.+=~]{3,})(?=@)/giu;
const KEY_HEADER = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/gu;
const KEY_FOOTER = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/gu;
// Key material is base64, whose alphabet holds `/`, so a path between the markers (`C:/Windows/System32/x`) would be cut into runs and its
// segments masked. A PATH is therefore read first, and kept: it starts a word with a drive, `~/`, `./`, `../` or `/`, and every segment of it is
// a short name (up to 32 characters of name characters) ending at a word boundary. A line of key material is 64 characters or more in one run, so
// no segment of it is short enough to end the path at a boundary; a run that is not wholly a path stays material.
const PATH_SEGMENT = '[A-Za-z0-9._~-]{1,32}';
const PATH_RUN = `(?<![A-Za-z0-9+/=])(?:[A-Za-z]:[\\\\/]|~[\\\\/]|\\.{1,2}[\\\\/]|[\\\\/])${PATH_SEGMENT}(?:[\\\\/]${PATH_SEGMENT})*(?![A-Za-z0-9+/=_.~-])`;
const MATERIAL_RUN = new RegExp(`(${PATH_RUN})|[A-Za-z0-9+/]+={0,2}`, 'gu');
const OWN_FORM: ReadonlySet<string> = new Set(['credential_assignment', 'url_with_password', 'private_key_block']);
const MIN_CREDENTIAL = 8; // the general pattern's own length of a credential value

// Key material is base64: a padded run, a run that mixes upper case and digits, or a long run of mixed case. A command word (`reboot`, `curl`,
// `/usr/bin/env`) is none of these, so it stays readable inside a block. A short unpadded run of key material can stay; it is a few
// characters of one key.
const isMaterial = (run: string): boolean =>
  run.endsWith('=') || (run.length >= 4 && /[A-Z]/u.test(run) && /[0-9]/u.test(run)) || (run.length >= 16 && /[A-Z]/u.test(run) && /[a-z]/u.test(run));

const maskKeyBlocks = (text: string): string => {
  let out = '';
  let at = 0;
  for (const header of text.matchAll(KEY_HEADER)) {
    if (header.index < at) continue;
    const start = header.index + header[0].length;
    KEY_FOOTER.lastIndex = start;
    const footer = KEY_FOOTER.exec(text);
    const lineEnd = text.slice(start).search(/[\r\n]/u);
    const end = footer ? footer.index : lineEnd === -1 ? text.length : start + lineEnd;
    out += text.slice(at, start) + text.slice(start, end).replace(MATERIAL_RUN, (run, pathRun: string | undefined) => (pathRun === undefined && isMaterial(run) ? mask(run) : run));
    at = end;
  }
  return out + text.slice(at);
};

/** The rights mask of one text: every secret token replaced by `[redacted]`, every other character kept. Idempotent. */
export const maskTokens = (text: string): string => {
  let out = maskKeyBlocks(text);
  for (const { name, pattern } of SECRET_PATTERNS) {
    if (OWN_FORM.has(name)) continue;
    out = out.replace(global(pattern), match => mask(match));
  }
  out = out.replace(CREDENTIAL, (match, prefix: string, value: string, rest: string) => (value.length + rest.length >= MIN_CREDENTIAL ? prefix + mask(value) : match));
  out = out.replace(URL_PASSWORD, (_match, prefix: string, password: string) => prefix + mask(password));
  return out.replace(RANDOM_RUN, run => (looksRandom(run) ? mask(run) : run));
};

// The same over a value of a json column: every string and every object key; the shape, numbers, booleans and nulls stay. Keys that become
// equal once masked are kept apart (`[redacted]`, `[redacted]#2`, ...) in the order of their original names, so no value is lost.
const maskDeep = (value: unknown): unknown => {
  if (typeof value === 'string') return maskTokens(value);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
    const out = new Map<string, unknown>();
    for (const key of Object.keys(value).sort()) {
      const masked = maskTokens(key);
      let name = masked;
      for (let n = 2; out.has(name); n++) name = `${masked}#${n}`;
      out.set(name, maskDeep((value as Record<string, unknown>)[key]));
    }
    return Object.fromEntries(out);
  }
  return value;
};

/** Any value in its rights-masked form (a call, a stored right, a request row's column). A new value; the input is not changed. */
export const maskTokensIn = <T>(value: T): T => maskDeep(value) as T;

/** The stored and shown form of a call. Never an input of a decision. */
export const redactRight = (right: Right): Right => maskTokensIn(right);

/** Free text of a request (`reason`, `tried`): the general patterns, the whole match replaced. Free text is shown, never matched or judged. */
export const redactText = (text: string): string => maskSecrets(text).text;
