import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnDetached } from "../src/commands/process-runner.js";

// The path production code takes for a detached start on Windows (spawnDetached: no console of its own) and then starts
// children from: no process in that tree may end up in a console with a window. The launcher below is started the way the
// product starts its runners and supervisors; it starts a leaf through the hidden-process helper; the leaf asks Windows
// whether the console it runs in has a window (GetConsoleWindow). Before the fix, a start without CREATE_NO_WINDOW from such a
// parent gave the child a console of its own, which on a machine whose default terminal is Windows Terminal is a visible
// window (measured: 349 console hosts for one test file of the factory suite).
const ON_WINDOWS = process.platform === "win32";
const PROBE = join(import.meta.dir, "helpers", "console-window-probe.ts");
const LAUNCH_GRACE_MS = 200;
const STDERR_LIMIT = 2000;
const RESULT_BOUND_MS = 60_000;
const POLL_MS = 50;

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 40, retryDelay: POLL_MS });
});

const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, milliseconds); });
const waitForFile = async (path: string): Promise<boolean> => {
	const deadline = Date.now() + RESULT_BOUND_MS;
	while (Date.now() < deadline) {
		if (existsSync(path)) return true;
		await sleep(POLL_MS);
	}
	return existsSync(path);
};

describe.skipIf(!ON_WINDOWS)("a detached start", () => {
	test("opens no console window for the process it starts, nor for that process's own children", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rig-nowindow-"));
		directories.push(directory);
		const out = join(directory, "launcher.json");
		const started = await spawnDetached([process.execPath, PROBE, "launcher", out], LAUNCH_GRACE_MS, STDERR_LIMIT, join(directory, "stderr.log"), "en", { windowsHide: true });
		expect(started.ok).toBe(true);
		expect(await waitForFile(out)).toBe(true);
		const launcher: unknown = JSON.parse(readFileSync(out, "utf8"));
		expect(launcher).toEqual({ launcherConsoleWindow: false });
		expect(existsSync(`${out}.leaf`)).toBe(true);
		const leaf: unknown = JSON.parse(readFileSync(`${out}.leaf`, "utf8"));
		expect(leaf).toEqual({ consoleWindow: false });
	}, RESULT_BOUND_MS + 10_000);
});
