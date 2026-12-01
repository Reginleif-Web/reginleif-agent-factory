import { describe, expect, test } from "bun:test";
import { spawnSyncHidden as spawnSync } from "../src/hidden-process.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { validateFeature } from "../src/feature.js";
import { isAlwaysOn } from "../src/feature.js";
import { messagesFor } from "../src/messages.js";

// Every hook entry of the factory feature, started as Claude Code starts it (the command of the manifest, the event on
// stdin), in a process of its own: what the owner sees is the real stdout and exit code.
const REPOSITORY_ROOT = join(import.meta.dir, "..").replaceAll("\\", "/");
const manifestText = readFileSync(join(REPOSITORY_ROOT, "features", "factory", "feature.json"), "utf8");
const manifest = validateFeature(JSON.parse(manifestText), messagesFor("en"));
if (!manifest.ok) throw new Error(manifest.error);
const hooks = manifest.value.hooks;

const withoutFactory = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
	const environment: NodeJS.ProcessEnv = { ...process.env };
	for (const name of Object.keys(environment)) if (name.startsWith("AF_")) delete environment[name];
	return { ...environment, ...extra };
};

const runHook = (index: number, environment: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } => {
	const hook = hooks[index];
	if (hook === undefined) throw new Error("no such hook");
	const args = (hook.args ?? []).map((argument) => argument.replace("{{CLONE}}", REPOSITORY_ROOT));
	const event = hook.args?.[1] ?? "PreToolUse";
	const input = JSON.stringify({ session_id: "session-1", hook_event_name: event, tool_name: "Bash", tool_input: { command: "ls" } });
	const result = spawnSync(process.execPath, args, { input, env: environment, encoding: "utf8", timeout: 30_000 });
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

describe("the factory feature is always on and silent until a Factory is configured", () => {
	test("the manifest has four hook entries, SessionStart, UserPromptSubmit and PreToolUse twice, and cannot be switched off", () => {
		expect(hooks.map((hook) => hook.event)).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "PreToolUse"]);
		expect(isAlwaysOn(manifest.value)).toBe(true);
	});

	test.each([0, 1, 2, 3])("hook entry %i prints nothing and exits 0 when no address and no key are set", (index) => {
		const result = runHook(index, withoutFactory());
		expect(result).toEqual({ status: 0, stdout: "", stderr: "" });
	});

	test.each([0, 1, 2, 3])("hook entry %i stays silent with an address but no key, and with a key but no address", (index) => {
		for (const environment of [withoutFactory({ AF_API_URL: "http://127.0.0.1:9" }), withoutFactory({ AF_REGISTRY_TOKEN: "k", AF_READER_TOKEN: "k" })]) {
			expect(runHook(index, environment)).toEqual({ status: 0, stdout: "", stderr: "" });
		}
	});

	test("configured with a server nobody answers: an ordinary session is asked (prompt), a Factory run is denied", () => {
		const unreachable = { AF_API_URL: "http://127.0.0.1:9", AF_REGISTRY_TOKEN: "k" };
		const ordinary = runHook(3, withoutFactory(unreachable));
		expect(ordinary.status).toBe(0);
		expect(JSON.parse(ordinary.stdout).hookSpecificOutput.permissionDecision).toBe("ask");
		const run = runHook(3, withoutFactory({ ...unreachable, AF_TASK_RUN_ID: "run-1" }));
		expect(run.status).toBe(0);
		expect(JSON.parse(run.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
	});

	test("the regulation hooks stay silent on stdout when configured but the server is unreachable (they fail open)", () => {
		for (const index of [0, 1, 2]) {
			const result = runHook(index, withoutFactory({ AF_API_URL: "http://127.0.0.1:9", AF_READER_TOKEN: "k" }));
			expect(result.status).toBe(0);
			expect(result.stdout).toBe("");
		}
	});
});
