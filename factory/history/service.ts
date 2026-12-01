import { randomUUID } from "node:crypto";
import type { Repo } from "../db/repo/index.ts";
import type { ChronicleEntryRow, HistoryEventRow } from "../db/repo/history.ts";
import { findSecret } from "../lib/secret-scan.ts";
import { INITIATOR_KINDS, isWritableKind, type InitiatorKind, type WritableKind } from "./kinds.ts";

// The one write path of the history and the chronicle (history.md rules (b) and (c)): every write is checked for size, then for
// a secret, and is refused, never cut or masked. tests/history-guard.test.ts fails when any other production file inserts into
// the two tables. The source references of history.md H5 are not written here: the database writes them in the transaction of
// the source row (migration 0012).

type Store = Pick<Repo, "history" | "settings">;

// history.md (c): "The cap is a setting". It is `history.maxEntryBytes`; while the owner has not set it the default applies. The
// number is a call, the documents give none (the same position as page.defaultLimit): 8 KiB holds about three pages of prose, more
// than a rationale of "a short rationale" (history.md H1) and a chronicle entry need, and a larger text is a document that belongs
// in the registry or an artifact, not here.
export const MAX_ENTRY_BYTES_SETTING = "history.maxEntryBytes";
export const DEFAULT_MAX_ENTRY_BYTES = 8192;

export type HistoryRefusalCode = "secret_detected" | "history_too_large" | "validation_failed";
export class HistoryRefusal extends Error {
	readonly code: HistoryRefusalCode;
	readonly pattern: string | undefined;
	constructor(code: HistoryRefusalCode, message: string, pattern?: string) {
		super(message);
		this.code = code;
		this.pattern = pattern;
	}
}

export const maxEntryBytes = async (settings: Pick<Store["settings"], "snapshot">): Promise<number> => {
	const value = (await settings.snapshot([MAX_ENTRY_BYTES_SETTING]))[MAX_ENTRY_BYTES_SETTING];
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_ENTRY_BYTES;
};

// Size first: the scan does not run over a text that is refused anyway. The refusal names the pattern, never the text.
export const checkText = (text: string, cap: number): void => {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes > cap) throw new HistoryRefusal("history_too_large", `The text is ${bytes} bytes; the cap is ${cap}`);
	const pattern = findSecret(text);
	if (pattern) throw new HistoryRefusal("secret_detected", `The text matches the secret pattern ${pattern}`, pattern);
};

export type EventInput = { initiatorKind: InitiatorKind; initiatorId: string; kind: string; rationale: string; relatedEventIds?: readonly string[] };
export type EntryInput = { authorKind: InitiatorKind; authorId: string; text: string; linkedEventIds?: readonly string[] };

const isKind = (value: string): value is InitiatorKind => (INITIATOR_KINDS as readonly string[]).includes(value);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const checkPerson = (kind: string, id: string): void => {
	if (!isKind(kind) || id.length === 0) throw new HistoryRefusal("validation_failed", "The initiator needs a kind and an id");
};
const checkLinks = (links: readonly string[]): string[] => {
	if (links.some((link) => !uuid.test(link))) throw new HistoryRefusal("validation_failed", "A link must be the id of a history event");
	return [...new Set(links.map((link) => link.toLowerCase()))];
};
// The database refuses a dangling link too (trigger af_0012_check_links); asking first turns it into a refusal the caller can read.
const checkLinksExist = async (store: Store, links: readonly string[]): Promise<void> => {
	for (const link of links) if (!await store.history.getEvent(link)) throw new HistoryRefusal("validation_failed", "A link must name an existing history event");
};

// history.md "Kinds": a caller writes the own kinds, a consequence, a correction and the selection rule; a source kind is written by
// the database in the transaction of its source and `erase` only by the erasure function.
export async function recordEvent(store: Store, input: EventInput): Promise<HistoryEventRow> {
	if (!isWritableKind(input.kind)) throw new HistoryRefusal("validation_failed", `The kind ${input.kind} is not written by a caller`);
	checkPerson(input.initiatorKind, input.initiatorId);
	const links = checkLinks(input.relatedEventIds ?? []);
	if ((input.kind === "consequence" || input.kind === "correction") && links.length === 0) throw new HistoryRefusal("validation_failed", `A ${input.kind} links the event it is about`);
	if (input.rationale.trim().length === 0) throw new HistoryRefusal("validation_failed", "A history row of an own kind keeps its text");
	checkText(input.rationale, await maxEntryBytes(store.settings));
	await checkLinksExist(store, links);
	return store.history.insertEvent({ id: randomUUID(), initiatorKind: input.initiatorKind, initiatorId: input.initiatorId, kind: input.kind as WritableKind, rationale: input.rationale, relatedEventIds: links });
}

export async function recordEntry(store: Store, input: EntryInput): Promise<ChronicleEntryRow> {
	checkPerson(input.authorKind, input.authorId);
	const links = checkLinks(input.linkedEventIds ?? []);
	if (input.text.trim().length === 0) throw new HistoryRefusal("validation_failed", "A chronicle entry keeps its text");
	checkText(input.text, await maxEntryBytes(store.settings));
	await checkLinksExist(store, links);
	return store.history.insertEntry({ id: randomUUID(), authorKind: input.authorKind, authorId: input.authorId, text: input.text, linkedEventIds: links });
}
