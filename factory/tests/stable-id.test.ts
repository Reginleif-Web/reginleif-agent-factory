import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { STABLE_ID_NAMESPACE, stableId, uuid5 } from "../workflows/stable-id.ts";

// The reference: a uuid version 5 made with node:crypto, the same RFC 4122 construction.
const reference = (name: string, namespace: string): string => {
	const hash = createHash("sha1").update(Buffer.from(namespace.replace(/-/g, ""), "hex")).update(name, "utf8").digest().subarray(0, 16);
	hash[6] = (hash[6]! & 0x0f) | 0x50;
	hash[8] = (hash[8]! & 0x3f) | 0x80;
	const hex = hash.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

test("uuid5 equals the node:crypto reference for names of every length class and non-ASCII text", () => {
	// 0, 55, 56, 63, 64 and 119 bytes cross the SHA-1 padding boundaries; the last two names hold 2- and 4-byte characters.
	const names = ["", "a", "x".repeat(55), "x".repeat(56), "x".repeat(63), "x".repeat(64), "y".repeat(119), "\u00e9\u0436\u4e2d", "\u{1f600}-event"];
	for (const name of names) assert.equal(uuid5(name, STABLE_ID_NAMESPACE), reference(name, STABLE_ID_NAMESPACE), JSON.stringify(name));
	// The RFC 4122 example: uuid5 of "www.example.com" in the DNS namespace.
	assert.equal(uuid5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"), "2ed6657d-e927-568b-95e1-2665a8aea6a2");
});

test("stableId repeats for the same facts and differs for any other, separators included", () => {
	assert.equal(stableId("event", "task", "lifecycle:3"), stableId("event", "task", "lifecycle:3"));
	assert.notEqual(stableId("event", "task", "lifecycle:3"), stableId("event", "task", "lifecycle:4"));
	assert.notEqual(stableId("event", "task", "x"), stableId("run", "task", "x"));
	assert.notEqual(stableId("run", "a:b", "c"), stableId("run", "a", "b:c"));
	assert.notEqual(stableId("run", "t", 1), stableId("run", "t", 11));
	assert.match(stableId("run", "t", 1), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
