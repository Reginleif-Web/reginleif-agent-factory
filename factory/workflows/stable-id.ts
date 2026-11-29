// Identities the workflow hands out (event ids, run ids, review ids, notification ids), derived from a stable fact: the task id and
// the dedupe key of the event, or the task id, the run role and the run's number. A uuid drawn from the workflow's random stream is
// stable only while the history replays in the same order; after a lost workflow task the re-run can draw the same value for another
// object. A derived id repeats exactly for the same fact and differs for any other.
//
// Workflow-side module: pure (a uuid version 5, RFC 4122: SHA-1 of namespace + name), no clock, no randomness, no node imports, so it
// bundles with the workflow code. The tests compare it with `node:crypto`.

/** The fixed namespace of every id derived here. A constant of this system (a random uuid drawn once); changing it changes every id. */
export const STABLE_ID_NAMESPACE = "6f1d5b52-3a0e-4c53-9d0b-2c7a5e1f8a64";

const hexBytes = (uuid: string): number[] => {
	const hex = uuid.replace(/-/g, "");
	const out: number[] = [];
	for (let i = 0; i < 32; i += 2) out.push(Number.parseInt(hex.slice(i, i + 2), 16));
	return out;
};

const utf8 = (text: string): number[] => {
	const out: number[] = [];
	for (const char of text) {
		const code = char.codePointAt(0)!;
		if (code < 0x80) out.push(code);
		else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
		else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
		else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
	}
	return out;
};

const rotl = (value: number, bits: number): number => ((value << bits) | (value >>> (32 - bits))) >>> 0;

const sha1 = (message: readonly number[]): number[] => {
	const bytes = [...message, 0x80];
	while (bytes.length % 64 !== 56) bytes.push(0);
	const bitLength = message.length * 8;
	const high = Math.floor(bitLength / 0x100000000);
	const low = bitLength >>> 0;
	for (const word of [high, low]) bytes.push((word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff);
	let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
	const w = new Array<number>(80);
	for (let offset = 0; offset < bytes.length; offset += 64) {
		for (let i = 0; i < 16; i++) {
			const at = offset + i * 4;
			w[i] = ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
		}
		for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
		let a = h0, b = h1, c = h2, d = h3, e = h4;
		for (let i = 0; i < 80; i++) {
			let f: number, k: number;
			if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
			else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
			else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
			else { f = b ^ c ^ d; k = 0xca62c1d6; }
			const temp = (rotl(a, 5) + (f >>> 0) + e + k + w[i]!) >>> 0;
			e = d; d = c; c = rotl(b, 30); b = a; a = temp;
		}
		h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
	}
	const out: number[] = [];
	for (const word of [h0, h1, h2, h3, h4]) out.push((word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff);
	return out;
};

/** A uuid version 5 of `name` under `namespace` (RFC 4122). */
export const uuid5 = (name: string, namespace: string = STABLE_ID_NAMESPACE): string => {
	const hash = sha1([...hexBytes(namespace), ...utf8(name)]).slice(0, 16);
	hash[6] = (hash[6]! & 0x0f) | 0x50;
	hash[8] = (hash[8]! & 0x3f) | 0x80;
	const hex = hash.map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

/**
 * The id of one object: `kind` names what it is (event, run, review, notice), `parts` are the facts that identify it. The parts are
 * joined by a separator that cannot occur in a task id or a role, and each is length-prefixed, so ("a:b","c") never equals ("a","b:c").
 */
export const stableId = (kind: string, ...parts: readonly (string | number)[]): string =>
	uuid5([kind, ...parts.map((part) => `${String(part).length}:${part}`)].join("|"));
