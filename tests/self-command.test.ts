import { describe, expect, test } from "bun:test";

import { brokerArguments } from "../src/commands/windows-spawn.js";
import { launcherText, unitText } from "../src/factory-autostart.js";
import { rigCommand, runningCompiled } from "../src/self-command.js";
import { startExec, startRigExec } from "../src/exec-core.js";
import { createMemoryRuntime } from "./fakes/memory-runtime.js";

// Where Bun puts the main file of a program built with `bun build --compile` (measured with Bun 1.4.5: Bun.main of a compiled program).
const COMPILED_MAIN_WINDOWS = "B:/~BUN/root/raf.exe";
const COMPILED_MAIN_POSIX = "/$bunfs/root/raf";

// The runner confirms its start by writing identity.json, which a start waits for; the replaced spawn stands in for that.
const confirm = (h: ReturnType<typeof seed>): void => { h.fs.seed("/home/test/.raf/exec/event-1/identity.json", JSON.stringify({ pid: 4, pidCreated: "born" })); };

const seed = (compiled: boolean) => {
	const h = createMemoryRuntime("linux");
	h.fs.seed("/home/test/.raf/state.json", JSON.stringify({ mode: "dev", paths: { repo: "/repo", hub: "/hub" }, features: {}, records: {}, badPairs: [], pendingHubRestart: null }));
	h.fs.directories.add("/work");
	h.runtime.compiled = compiled;
	return h;
};

describe("a compiled rig starts itself without the path of cli.ts", () => {
	test("a compiled program is told from bun running a script", () => {
		expect(runningCompiled(COMPILED_MAIN_WINDOWS)).toBe(true);
		expect(runningCompiled(COMPILED_MAIN_POSIX)).toBe(true);
		expect(runningCompiled("E:\\repo\\src\\cli.ts")).toBe(false);
		expect(runningCompiled("/repo/src/cli.ts")).toBe(false);
	});

	test("the command line names cli.ts only when the program is bun", () => {
		expect(rigCommand({ executablePath: "/bun/bun", compiled: false }, "/repo/src/cli.ts", ["exec-runner", "x"])).toEqual(["/bun/bun", "/repo/src/cli.ts", "exec-runner", "x"]);
		expect(rigCommand({ executablePath: "/bin/raf", compiled: true }, "/repo/src/cli.ts", ["exec-runner", "x"])).toEqual(["/bin/raf", "exec-runner", "x"]);
	});

	test("the exec runner is started as `<raf> exec-runner <id>` when raf is compiled", async () => {
		for (const [compiled, expected] of [[false, ["/bun/bun", "/repo/src/cli.ts", "exec-runner", "event-1"]], [true, ["/bun/bun", "exec-runner", "event-1"]]] as const) {
			const h = seed(compiled);
			const spawned: string[][] = [];
			h.runtime.process.spawnDetached = async (command) => { spawned.push([...command]); confirm(h); return { ok: true, value: { exited: false, exitCode: null, stderr: "", pid: 4 } };};
			expect(await startRigExec(h.runtime, ["status"])).toMatchObject({ ok: true });
			expect(spawned).toEqual([[...expected]]);
		}
	});

	test("a shell run is started the same way", async () => {
		const h = seed(true);
		const spawned: string[][] = [];
		h.runtime.process.spawnDetached = async (command) => { spawned.push([...command]); confirm(h); return { ok: true, value: { exited: false, exitCode: null, stderr: "", pid: 4 } };};
		expect(await startExec(h.runtime, "bash", "/work", "echo hi")).toMatchObject({ ok: true });
		expect(spawned).toEqual([["/bun/bun", "exec-runner", "event-1"]]);
	});

	test("the autostart launcher and unit, and the broker, name no script for a compiled rig", () => {
		expect(launcherText("C:/rig/raf.exe", null)).toBe("@echo off\r\n\"C:\\rig\\raf.exe\" factory start\r\nexit /b %ERRORLEVEL%\r\n");
		expect(unitText("/rig/raf", null)).toContain("ExecStart=/rig/raf factory start\n");
		expect(brokerArguments(true, "C:/rig/raf.exe", "C:/s.json")).toEqual(["C:/rig/raf.exe", "spawn-broker", "C:/s.json"]);
		expect(brokerArguments(false, "C:/bun.exe", "C:/s.json")[1]).toMatch(/windows-spawn-broker\.ts$/u);
	});
});
