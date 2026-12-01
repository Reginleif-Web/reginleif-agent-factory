import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import type { TerminalInput, TerminalOutput } from "../src/commands/terminal.js";

import { createTerminal } from "../src/commands/terminal.js";

// The real prompt (src/commands/terminal.ts) over fake streams: a hidden answer must never reach the output, not even as stars, and the
// stream must be left as it was found (raw mode off, paused, no listener).
class FakeInput extends EventEmitter implements TerminalInput {
	isTTY = true;
	raw = false;
	paused = true;
	setRawMode = (mode: boolean): void => { this.raw = mode; };
	override on(event: "data", listener: (chunk: Buffer | string) => void): this { return super.on(event, listener); }
	override off(event: "data", listener: (chunk: Buffer | string) => void): this { return super.off(event, listener); }
	resume = (): void => { this.paused = false; };
	pause = (): void => { this.paused = true; };
	type = (text: string): void => { this.emit("data", text); };
}
class FakeOutput implements TerminalOutput {
	isTTY = true;
	text = "";
	write = (text: string): void => { this.text += text; };
}
const SECRET = "afj_TYPEDSECRET0123";

const prompt = (options?: { hidden?: boolean; defaultValue?: string }) => {
	const input = new FakeInput();
	const output = new FakeOutput();
	const terminal = createTerminal(input, output);
	const answer = terminal.ask("Join code", options);
	return { input, output, answer };
};

describe("the terminal prompt", () => {
	test("a hidden answer is read in raw mode and never written to the output, backspace included", async () => {
		const { input, output, answer } = prompt({ hidden: true });
		expect(input.raw).toBe(true);
		input.type(`${SECRET}x`);
		input.type("\u007f");
		input.type("\r");
		expect(await answer).toBe(SECRET);
		expect(output.text).not.toContain(SECRET);
		expect(output.text).not.toContain("*");
		expect(output.text).toBe("Join code: \n");
		expect(input.raw).toBe(false);
		expect(input.paused).toBe(true);
		expect(input.listenerCount("data")).toBe(0);
	});

	test("a visible answer is echoed as it is typed, and an empty line takes the default shown in the prompt", async () => {
		const typed = prompt({ defaultValue: "mikhail" });
		typed.input.type("Ad");
		typed.input.type("x\u007fa\n");
		expect(await typed.answer).toBe("Ada");
		expect(typed.output.text).toBe("Join code [mikhail]: Adx\b \ba\n");
		const empty = prompt({ defaultValue: "mikhail" });
		empty.input.type("\r");
		expect(await empty.answer).toBe("mikhail");
	});

	test("Ctrl+C and Ctrl+D give up, escape sequences (arrow keys) are not typed, other control keys are ignored", async () => {
		for (const key of ["\u0003", "\u0004"]) {
			const { input, answer } = prompt({ hidden: true });
			input.type(`${SECRET}${key}`);
			expect(await answer).toBeNull();
			expect(input.listenerCount("data")).toBe(0);
		}
		const keys = prompt({ hidden: true });
		keys.input.type(`a\u001b[Ab\u0009c\r`);
		expect(await keys.answer).toBe("abc");
	});

	test("a person is there only when both streams are terminals", () => {
		const input = new FakeInput();
		const output = new FakeOutput();
		expect(createTerminal(input, output).interactive()).toBe(true);
		input.isTTY = false;
		expect(createTerminal(input, output).interactive()).toBe(false);
		input.isTTY = true;
		output.isTTY = false;
		expect(createTerminal(input, output).interactive()).toBe(false);
	});
});
