import type { ApiResult, JsonValue } from "../output.js";
import type { RuntimePorts } from "../ports.js";

import { joinPath } from "../file-system.js";
import { messagesFor } from "../messages.js";
import { apiFail, apiOk, ERROR_CODE_USAGE } from "../output.js";
import { errorText } from "../result.js";

// The shared list of tools and capabilities agents were missing, `<data home>/gaps.jsonl`. The file is append-only: an entry and its
// closing are both lines added with one append each (the same way events.jsonl grows), so concurrent writers never rewrite or
// interleave a line. A reader folds the lines: an entry is open until a closing line names its id.
export const GAP_FILE = "gaps.jsonl";
// The session an agent runs in, as Claude Code names it for the tools it starts.
export const SESSION_ID_VARIABLE = "CLAUDE_CODE_SESSION_ID";
// One entry is written by one append; a line this size stays one atomic write for the platform's append.
const MAX_TEXT_LENGTH = 4000;
const ID_LENGTH = 8;

export const GAP_SUBCOMMANDS = ["add", "list", "close"] as const;
export type GapSubcommand = (typeof GAP_SUBCOMMANDS)[number];
export const isGapSubcommand = (value: unknown): value is GapSubcommand => GAP_SUBCOMMANDS.some((name) => name === value);

export type Gap = { id: string; time: string; project: string; session: string | null; text: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const missing = (error: unknown): boolean => isObject(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");

// The open entries in the order they were added. A line that does not parse (a write cut short by a crash) is skipped.
const readOpen = async (runtime: RuntimePorts): Promise<ApiResult<Gap[]>> => {
	let text: string;
	try { text = await runtime.fs.readText(joinPath(runtime.dataRoot, GAP_FILE)); }
	catch (error) { return missing(error) ? apiOk([]) : apiFail("gap-io", messagesFor(runtime.language).gap.io(errorText(error))); }
	const gaps = new Map<string, Gap>();
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		let value: unknown;
		try { value = JSON.parse(line); } catch { continue; }
		if (!isObject(value) || typeof value.id !== "string") continue;
		if (value.type === "close") gaps.delete(value.id);
		else if (value.type === "gap" && typeof value.time === "string" && typeof value.project === "string" && (value.session === null || typeof value.session === "string") && typeof value.text === "string") {
			gaps.set(value.id, { id: value.id, time: value.time, project: value.project, session: value.session, text: value.text });
		}
	}
	return apiOk([...gaps.values()]);
};

const append = async (runtime: RuntimePorts, entry: Record<string, JsonValue>): Promise<ApiResult<null>> => {
	try {
		await runtime.fs.ensureDirectory(runtime.dataRoot);
		await runtime.fs.appendText(joinPath(runtime.dataRoot, GAP_FILE), `${JSON.stringify(entry)}\n`);
		return apiOk(null);
	} catch (error) {
		return apiFail("gap-io", messagesFor(runtime.language).gap.io(errorText(error)));
	}
};

export const runGapCommand = async (runtime: RuntimePorts, subcommand: GapSubcommand, args: readonly string[]): Promise<ApiResult<JsonValue>> => {
	const messages = messagesFor(runtime.language).gap;
	if (subcommand === "list") {
		if (args.length !== 0) return apiFail(ERROR_CODE_USAGE, messages.usage());
		const open = await readOpen(runtime);
		return open.ok ? apiOk({ count: open.value.length, gaps: open.value }) : open;
	}
	if (subcommand === "add") {
		const text = args.join(" ").trim();
		if (text === "") return apiFail(ERROR_CODE_USAGE, messages.usage());
		if (text.length > MAX_TEXT_LENGTH) return apiFail("gap-too-long", messages.tooLong(MAX_TEXT_LENGTH));
		const gap: Gap = { id: runtime.ids.next().slice(0, ID_LENGTH), time: runtime.clock.nowText(), project: runtime.currentDirectory, session: runtime.environment.get(SESSION_ID_VARIABLE) || null, text };
		const written = await append(runtime, { type: "gap", ...gap });
		return written.ok ? apiOk({ id: gap.id, message: messages.recorded(gap.id) }) : written;
	}
	const [id, ...rest] = args;
	const resolution = rest.join(" ").trim();
	if (id === undefined || resolution === "") return apiFail(ERROR_CODE_USAGE, messages.usage());
	const open = await readOpen(runtime);
	if (!open.ok) return open;
	if (!open.value.some((gap) => gap.id === id)) return apiFail("gap-unknown", messages.unknown(id));
	const written = await append(runtime, { type: "close", id, time: runtime.clock.nowText(), resolution });
	return written.ok ? apiOk({ id, message: messages.closed(id) }) : written;
};
