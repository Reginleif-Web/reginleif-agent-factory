// Helper of no-console-window-real.test.ts, run as a child process (never imported by a test).
//   leaf:     writes whether the console this process runs in has a window.
//   launcher: runs detached (no console of its own), as the product starts its runners; starts the leaf the way production
//             code starts processes (the hidden-process helper) and writes its own console state when the leaf has ended.
import { dlopen, FFIType } from "bun:ffi";
import { writeFileSync } from "node:fs";

import { spawnHidden } from "../../src/hidden-process.js";

const [, , role, outPath] = process.argv;
if (outPath === undefined) process.exit(2);

const hasConsoleWindow = (): boolean => {
	const kernel = dlopen("kernel32.dll", { GetConsoleWindow: { args: [], returns: FFIType.u64 } });
	return kernel.symbols.GetConsoleWindow() !== 0n;
};

if (role === "leaf") {
	writeFileSync(outPath, JSON.stringify({ consoleWindow: hasConsoleWindow() }));
} else {
	const launcherWindow = hasConsoleWindow();
	const leaf = spawnHidden(process.execPath, [import.meta.path, "leaf", `${outPath}.leaf`], { stdio: "ignore" });
	leaf.once("exit", () => {
		writeFileSync(outPath, JSON.stringify({ launcherConsoleWindow: launcherWindow }));
	});
}
