import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_MAX_ENTRY_BYTES, HistoryRefusal, checkText, maxEntryBytes, recordEntry, recordEvent } from "../history/service.ts";
import { HISTORY_KINDS, OWN_KINDS, WRITABLE_KINDS } from "../history/kinds.ts";

type Written = { events: Record<string, unknown>[]; entries: Record<string, unknown>[] };
const store = (settings: Record<string, unknown> = {}, existing: string[] = []) => {
	const written: Written = { events: [], entries: [] };
	return {
		written,
		store: {
			settings: { snapshot: async (keys: readonly string[]) => Object.fromEntries(keys.filter((key) => key in settings).map((key) => [key, settings[key]])) },
			history: {
				getEvent: async (id: string) => (existing.includes(id) ? { id } : undefined),
				insertEvent: async (input: Record<string, unknown>) => { written.events.push(input); return input; },
				insertEntry: async (input: Record<string, unknown>) => { written.entries.push(input); return input; },
			},
		} as any,
	};
};
const refusal = async (promise: Promise<unknown>, code: string) => {
	await assert.rejects(promise, (error: unknown) => error instanceof HistoryRefusal && error.code === code);
};
const event = { initiatorKind: "agent" as const, initiatorId: "a1", kind: "own_initiative", rationale: "tried a smaller change first" };

test("the size cap is a setting with a default, counted in bytes", async () => {
	assert.equal(await maxEntryBytes({ snapshot: async () => ({}) }), DEFAULT_MAX_ENTRY_BYTES);
	for (const value of [0, -1, 1.5, "100", null]) assert.equal(await maxEntryBytes({ snapshot: async () => ({ "history.maxEntryBytes": value }) }), DEFAULT_MAX_ENTRY_BYTES);
	assert.equal(await maxEntryBytes({ snapshot: async () => ({ "history.maxEntryBytes": 100 }) }), 100);
});

test("a text above the cap is refused, not cut; at the cap it is written", async () => {
	const { store: s, written } = store({ "history.maxEntryBytes": 10 });
	await recordEvent(s, { ...event, rationale: "x".repeat(10) });
	await refusal(recordEvent(s, { ...event, rationale: "x".repeat(11) }), "history_too_large");
	await refusal(recordEntry(s, { authorKind: "agent", authorId: "a1", text: "x".repeat(11) }), "history_too_large");
	// two-byte characters: 6 characters are 12 bytes
	await refusal(recordEntry(s, { authorKind: "agent", authorId: "a1", text: "é".repeat(6) }), "history_too_large");
	assert.equal(written.events.length, 1);
	assert.equal(written.entries.length, 0);
	assert.equal((written.events[0] as { rationale: string }).rationale.length, 10, "stored whole");
});

test("a secret is refused in the history and in the chronicle, and nothing is written", async () => {
	const { store: s, written } = store();
	const text = "the key is AKIA" + "ABCDEFGHIJKLMNOP and the rest";
	await refusal(recordEvent(s, { ...event, rationale: text }), "secret_detected");
	await refusal(recordEntry(s, { authorKind: "agent", authorId: "a1", text }), "secret_detected");
	assert.deepEqual([written.events.length, written.entries.length], [0, 0]);
	await assert.rejects(recordEvent(s, { ...event, rationale: text }), (error: unknown) => error instanceof HistoryRefusal && error.pattern === "aws_access_key_id" && !error.message.includes("AKIA"));
});

test("the size is checked before the scan: a refused size never reaches the patterns", () => {
	assert.throws(() => checkText("AKIA" + "ABCDEFGHIJKLMNOP" + "x".repeat(100), 10), (error: unknown) => error instanceof HistoryRefusal && error.code === "history_too_large");
});

test("a caller writes only the own kinds, a consequence, a correction and the selection rule", async () => {
	const { store: s } = store();
	for (const kind of HISTORY_KINDS) {
		const writable = (WRITABLE_KINDS as readonly string[]).includes(kind);
		if (writable) continue;
		await refusal(recordEvent(s, { ...event, kind }), "validation_failed");
	}
	for (const kind of OWN_KINDS) await recordEvent(s, { ...event, kind });
	await refusal(recordEvent(s, { ...event, kind: "invented" }), "validation_failed");
});

test("consequences and corrections link existing events; a link is a history event id", async () => {
	const known = "3f0c2d1e-5b7a-4c9d-8e6f-0a1b2c3d4e5f";
	const { store: s, written } = store({}, [known]);
	await refusal(recordEvent(s, { ...event, kind: "consequence" }), "validation_failed");
	await refusal(recordEvent(s, { ...event, kind: "correction", relatedEventIds: ["not-an-id"] }), "validation_failed");
	await refusal(recordEvent(s, { ...event, kind: "correction", relatedEventIds: ["11111111-1111-4111-8111-111111111111"] }), "validation_failed");
	await refusal(recordEntry(s, { authorKind: "agent", authorId: "a1", text: "view", linkedEventIds: ["11111111-1111-4111-8111-111111111111"] }), "validation_failed");
	await recordEvent(s, { ...event, kind: "consequence", relatedEventIds: [known, known.toUpperCase()] });
	assert.deepEqual((written.events[0] as { relatedEventIds: string[] }).relatedEventIds, [known], "duplicates are folded");
	await recordEntry(s, { authorKind: "agent", authorId: "a1", text: "my view" });
});

test("the initiator needs a known kind and an id, and the text must not be empty", async () => {
	const { store: s } = store();
	await refusal(recordEvent(s, { ...event, initiatorKind: "robot" as never }), "validation_failed");
	await refusal(recordEvent(s, { ...event, initiatorId: "" }), "validation_failed");
	await refusal(recordEvent(s, { ...event, rationale: "   " }), "validation_failed");
	await refusal(recordEntry(s, { authorKind: "agent", authorId: "a1", text: "" }), "validation_failed");
});
