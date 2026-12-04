import { describe, expect, test } from "bun:test";

import { buildLaunchCommand } from "../src/launch-command.js";
import { transcriptInterrupted, transcriptLinesBackwards } from "../src/transcript-tail.js";
import { createMemoryRuntime } from "./fakes/memory-runtime.js";

// Transcript records as the CLI writes them (docs/superpowers/specs/telegram-hub-design.md, "Transcript file"). Mutation checks by hand:
// treating every assistant record as interrupted fails the end_turn cases; dropping the service-record skip fails the meta and local-command cases.
const assistant = (stop: string | null, extra: Record<string, unknown> = {}) => ({ type: "assistant", message: { id: "m", role: "assistant", stop_reason: stop, content: [{ type: "text", text: "x" }] }, ...extra });
const human = (text: string) => ({ type: "user", origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content: text } });
const toolResult = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } };

const verdict = async (records: unknown[], raw = ""): Promise<boolean> => {
	const h = createMemoryRuntime();
	h.fs.seed("/t.jsonl", records.map((record) => JSON.stringify(record)).join("\n") + "\n" + raw);
	return transcriptInterrupted(h.runtime, "/t.jsonl");
};

describe("is the work at the end of the transcript unfinished", () => {
	test("an assistant message that stopped for a tool call, with no answer after it, is interrupted", async () => {
		expect(await verdict([human("go"), assistant("tool_use")])).toBe(true);
	});

	test("an assistant message that ended its turn is idle, whatever came before it", async () => {
		expect(await verdict([human("go"), assistant("tool_use"), toolResult, assistant("end_turn")])).toBe(false);
		expect(await verdict([assistant("tool_use"), assistant("end_turn")])).toBe(false);
	});

	test("a tool result or a typed message that the model never answered is interrupted", async () => {
		expect(await verdict([human("go"), assistant("tool_use"), toolResult])).toBe(true);
		expect(await verdict([assistant("end_turn"), human("next")])).toBe(true);
	});

	test("a message from a channel counts as a message, a meta line of the CLI does not", async () => {
		const channel = { type: "user", isMeta: true, origin: { kind: "channel", server: "plugin:telegram-hub@telegram-hub" }, message: { role: "user", content: "<channel>hi</channel>" } };
		expect(await verdict([assistant("end_turn"), channel])).toBe(true);
		expect(await verdict([assistant("end_turn"), { type: "user", isMeta: true, message: { role: "user", content: "Caveat" } }])).toBe(false);
	});

	test("a pressed Esc, a compact summary and a local command end nothing and start nothing", async () => {
		expect(await verdict([human("go"), assistant("tool_use"), { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }])).toBe(false);
		expect(await verdict([human("go"), { type: "user", isCompactSummary: true, message: { role: "user", content: "summary" } }])).toBe(false);
		expect(await verdict([assistant("end_turn"), { type: "user", message: { role: "user", content: "<command-name>/model</command-name>" } }, { type: "user", message: { role: "user", content: "<local-command-stdout>ok</local-command-stdout>" } }])).toBe(false);
	});

	test("records that are not the conversation are looked through: titles, modes, sub-agent lines", async () => {
		const sideLines = [assistant("end_turn", { isSidechain: true }), { ...human("side"), isSidechain: true }];
		expect(await verdict([human("go"), assistant("tool_use"), ...sideLines, { type: "ai-title", aiTitle: "t" }, { type: "permission-mode", permissionMode: "auto" }])).toBe(true);
		expect(await verdict([assistant("end_turn"), { type: "permission-mode", permissionMode: "auto" }, { type: "custom-title", customTitle: "t" }])).toBe(false);
	});

	test("a last line the reboot cut in half is skipped", async () => {
		expect(await verdict([human("go"), assistant("tool_use")], "{\"type\":\"assistant\",\"message\":{\"sto")).toBe(true);
	});

	test("no transcript, an unreadable one and one with no conversation are not interrupted", async () => {
		const h = createMemoryRuntime();
		expect(await transcriptInterrupted(h.runtime, null)).toBe(false);
		expect(await transcriptInterrupted(h.runtime, "/missing.jsonl")).toBe(false);
		expect(await verdict([{ type: "permission-mode", permissionMode: "auto" }])).toBe(false);
	});

	test("the verdict comes from the end of a file bigger than one read block", async () => {
		const filler = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x".repeat(2 * 1024 * 1024) }] } };
		expect(await verdict([human("go"), assistant("end_turn"), filler, filler, assistant("tool_use")])).toBe(true);
		expect(await verdict([human("go"), assistant("tool_use"), filler, filler, assistant("end_turn")])).toBe(false);
	});

	test("the lines come last first, each whole, across block edges", async () => {
		const h = createMemoryRuntime();
		const lines = ["a".repeat(700_000), "b".repeat(700_000), "c".repeat(700_000)];
		h.fs.seed("/t.jsonl", lines.join("\n") + "\n");
		const seen: string[] = [];
		for await (const line of transcriptLinesBackwards(h.runtime, "/t.jsonl")) if (line !== "") seen.push(line);
		expect(seen).toEqual([...lines].reverse());
	});
});

describe("the first message on the launch line", () => {
	const facts = { platform: "linux" as const, cwd: "/work", session: "sid", account: "", mode: "auto", plugins: ["telegram-hub@telegram-hub"], approvedChannels: ["telegram-hub@telegram-hub"], cswap: null, terminal: "/usr/bin/term", tmux: null };
	const prompt = "The station rebooted; continue the interrupted work from where it stopped.";

	test("it is the last argument of the resume, after the mode, and absent when there is none", () => {
		expect(buildLaunchCommand({ ...facts, prompt })!.slice(-8)).toEqual(["claude", "--channels", "plugin:telegram-hub@telegram-hub", "--resume", "sid", "--permission-mode", "auto", prompt]);
		const without = buildLaunchCommand({ ...facts })!;
		expect(without.at(-1)).toBe("auto");
		expect(buildLaunchCommand({ ...facts, prompt: null })).toEqual(without);
	});

	test("on Windows without the relay it is one quoted argument of the cmd line, with the cswap account too", () => {
		const windows = { ...facts, platform: "windows" as const };
		expect(buildLaunchCommand({ ...windows, prompt })!.at(-1)).toBe(`claude --channels plugin:telegram-hub@telegram-hub --resume sid --permission-mode auto "${prompt}" & exit /b 0`);
		expect(buildLaunchCommand({ ...windows, cswap: "cswap.exe", account: "12", prompt })!.at(-1)).toBe(`"cswap.exe" run 12 --share-history -- --channels plugin:telegram-hub@telegram-hub --resume sid --permission-mode auto "${prompt}" & exit /b 0`);
		expect(buildLaunchCommand({ ...windows })!.at(-1)).toBe("claude --channels plugin:telegram-hub@telegram-hub --resume sid --permission-mode auto & exit /b 0");
	});

	test("through the terminal relay it is the last of the claude arguments, as one array element", () => {
		const relay = { node: "/bin/node", script: "/hub/terminal/main.mjs", home: "/home/owner", transcript: null, claude: "/bin/claude" };
		const command = buildLaunchCommand({ ...facts, relay, prompt })!;
		expect(JSON.parse(Buffer.from(command[2]!, "base64url").toString()).args.at(-1)).toBe(prompt);
	});

	test("on macOS it is one quoted shell word", () => {
		expect(buildLaunchCommand({ ...facts, platform: "darwin", prompt })!.at(-1)).toEndWith(`'--permission-mode' 'auto' '${prompt}'`);
	});
});
