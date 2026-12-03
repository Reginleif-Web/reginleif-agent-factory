import type { RuntimePorts } from "./ports.js";

// Reads a session transcript (JSON lines) from its end, so the question "what happened last" costs the tail, not the file.

// The transcript is read backwards in blocks of this size (1 MiB).
const BLOCK_BYTES = 1024 * 1024;

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// The lines of the file, last first. A line split by a block edge is joined before it is yielded; an unreadable file ends the stream.
export async function* transcriptLinesBackwards(runtime: RuntimePorts, path: string): AsyncGenerator<string> {
	try {
		const stat = await runtime.fs.stat(path);
		if (stat === null) return;
		let end = stat.size;
		let suffix = Buffer.alloc(0);
		while (end > 0) {
			const start = Math.max(0, end - BLOCK_BYTES);
			const block = Buffer.concat([await runtime.fs.readRange(path, start, end - start), suffix]);
			const boundary = start === 0 ? 0 : block.indexOf("\n") + 1;
			if (start !== 0 && boundary === 0) { suffix = block; end = start; continue; }
			for (const line of block.subarray(boundary).toString("utf8").split("\n").reverse()) yield line;
			suffix = block.subarray(0, boundary);
			end = start;
		}
	} catch { /* a transcript that cannot be read has no tail to show */ }
}

// A user record's text, whether the content is a string or a list of blocks.
const userText = (content: unknown): string => typeof content === "string" ? content
	: Array.isArray(content) ? content.map((block) => object(block) && typeof block.text === "string" ? block.text : "").join("") : "";

type Verdict = "interrupted" | "idle" | "skip";

// What one record says about the end of the conversation (record facts: docs/superpowers/specs/telegram-hub-design.md, "Transcript file").
//  - an assistant record whose message stopped for `tool_use`: the tool call was made and no answer followed: interrupted; any other stop (`end_turn`...) is idle;
//  - a user record (a typed message, a tool result, a message from a channel): the model never answered it: interrupted,
//    except a pressed Esc ("[Request interrupted by user") and a compact summary, which end the turn on purpose;
//  - service records (meta lines of the CLI, local-command echoes, sub-agent lines, titles, mode records) say nothing about it.
const verdictOf = (record: Record<string, unknown>): Verdict => {
	if (record.isSidechain === true) return "skip";
	const message = object(record.message) ? record.message : {};
	if (record.type === "assistant") return message.stop_reason === "tool_use" ? "interrupted" : "idle";
	if (record.type !== "user") return "skip";
	if (record.isCompactSummary === true) return "idle";
	const origin = object(record.origin) ? record.origin : {};
	if (record.isMeta === true && origin.kind !== "channel") return "skip";
	const text = userText(message.content).trimStart();
	if (text.startsWith("[Request interrupted by user")) return "idle";
	if (text.startsWith("<local-command-") || text.startsWith("<command-name>")) return "skip";
	return "interrupted";
};

// Whether the last thing in the transcript is work cut off before the model finished it. False when there is no transcript, it cannot be read, or it holds no conversation.
export const transcriptInterrupted = async (runtime: RuntimePorts, path: string | null): Promise<boolean> => {
	if (path === null) return false;
	for await (const line of transcriptLinesBackwards(runtime, path)) {
		let record: unknown;
		try { record = JSON.parse(line); } catch { continue; }
		if (!object(record)) continue;
		const verdict = verdictOf(record);
		if (verdict !== "skip") return verdict === "interrupted";
	}
	return false;
};
