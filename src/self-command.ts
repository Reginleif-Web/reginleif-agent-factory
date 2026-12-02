import type { RuntimePorts } from "./ports.js";

// The files of a program built with `bun build --compile` live in a virtual folder: `B:/~BUN/root/...` on Windows, `/$bunfs/root/...` elsewhere.
const COMPILED_MAIN = /^(?:[A-Za-z]:)?[\\/](?:~BUN|\$bunfs)[\\/]/u;

/** Whether the running program is a compiled rig (a single executable) and not `bun src/cli.ts`. */
export const runningCompiled = (main: string): boolean => COMPILED_MAIN.test(main);

/**
 * The command line that starts rig itself with `args`: the program, then (only when the program is bun) the path of cli.ts. A compiled rig
 * given the path of cli.ts would read it as the first argument of the command line and refuse it as an unknown command.
 */
export const rigCommand = (runtime: Pick<RuntimePorts, "executablePath" | "compiled">, cliPath: string, args: readonly string[]): string[] =>
	runtime.compiled ? [runtime.executablePath, ...args] : [runtime.executablePath, cliPath, ...args];
