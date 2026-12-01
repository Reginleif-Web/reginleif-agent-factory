import type { RuntimePorts } from "../ports.js";

// The real person at the keyboard (RuntimePorts.terminal). Both streams are parameters so a test drives the key handling with fakes.
export type TerminalInput = {
	isTTY?: boolean;
	setRawMode?: (mode: boolean) => unknown;
	on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
	off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
	resume(): unknown;
	pause(): unknown;
};
export type TerminalOutput = { isTTY?: boolean; write(text: string): unknown };

const ENTER = new Set(["\r", "\n"]);
const GIVE_UP = new Set(["\u0003", "\u0004"]);
const BACKSPACE = new Set(["\u007f", "\b"]);
const ESCAPE = "\u001b";
const ENDS_ESCAPE_SEQUENCE = /[A-Za-z~]/u;

// Raw mode, so nothing is echoed by the terminal: a hidden answer is never on the screen, and a visible one is echoed by this code alone.
export const createTerminal = (input: TerminalInput = process.stdin, output: TerminalOutput = process.stderr): RuntimePorts["terminal"] => ({
	interactive: () => input.isTTY === true && output.isTTY === true && typeof input.setRawMode === "function",
	ask: (question, options = {}) => new Promise<string | null>((resolve) => {
		const hidden = options.hidden === true;
		output.write(options.defaultValue === undefined || hidden ? `${question}: ` : `${question} [${options.defaultValue}]: `);
		let typed = "";
		let inEscape = false;
		const finish = (answer: string | null): void => {
			input.off("data", onData);
			input.setRawMode?.(false);
			input.pause();
			output.write("\n");
			resolve(answer);
		};
		const onData = (chunk: Buffer | string): void => {
			for (const key of chunk.toString()) {
				if (inEscape) { inEscape = key === "[" || !ENDS_ESCAPE_SEQUENCE.test(key); continue; }
				if (key === ESCAPE) { inEscape = true; continue; }
				if (ENTER.has(key)) return finish(typed === "" ? options.defaultValue ?? "" : typed);
				if (GIVE_UP.has(key)) return finish(null);
				if (BACKSPACE.has(key)) {
					if (typed !== "") { typed = typed.slice(0, -1); if (!hidden) output.write("\b \b"); }
					continue;
				}
				if (key < " ") continue;
				typed += key;
				if (!hidden) output.write(key);
			}
		};
		input.setRawMode?.(true);
		input.resume();
		input.on("data", onData);
	}),
});
