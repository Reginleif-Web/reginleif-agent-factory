import { describe, expect, test } from "bun:test";

import { existsSync } from "node:fs";
import { join } from "node:path";

import { API_ENTRY, CONTROL_ENTRY, EXECUTOR_ENTRY } from "../src/factory-executor.js";
import { HOST_PROCESS_NAMES, layoutOf } from "../src/factory-release.js";
import { createFactoryWorld, WORLD_ROOT } from "./fakes/factory-world.js";
import { HOST_PROCESSES, identityFileOf, ownerTokenFlagOf, stderrFileOf, stopFileOf } from "../factory/deploy/process-contract.js";

// Rig (src/factory-release.ts) and the factory's host processes (factory/deploy/process-contract.ts) are two packages that agree on
// file names under the factory root: Rig writes `<name>.stop`, the process looks for it. This is the one place that compares the two.
describe("Rig and the factory name the same files for the same processes", () => {
	test("the three processes are the same", () => {
		expect([...HOST_PROCESS_NAMES]).toEqual([...HOST_PROCESSES]);
	});

	test("identity, stop and stderr files are the same paths", () => {
		const layout = layoutOf(createFactoryWorld().runtime);
		expect(layout.root).toBe(WORLD_ROOT);
		for (const name of HOST_PROCESSES) {
			expect(layout.processes[name]).toEqual({ identity: identityFileOf(WORLD_ROOT, name).replaceAll("\\", "/"), stop: stopFileOf(WORLD_ROOT, name).replaceAll("\\", "/"), stderr: stderrFileOf(WORLD_ROOT, name).replaceAll("\\", "/") });
		}
	});

	test("the owner-token marker is the same file for the script that writes it and the status that looks for it", () => {
		const layout = layoutOf(createFactoryWorld().runtime);
		expect(layout.ownerTokenFlag).toBe(ownerTokenFlagOf(WORLD_ROOT).replaceAll("\\", "/"));
	});

	test("each process entry Rig starts exists in the factory, under the release folder layout", () => {
		for (const entry of [EXECUTOR_ENTRY, API_ENTRY, CONTROL_ENTRY]) expect(existsSync(join(import.meta.dir, "..", entry))).toBe(true);
	});

	test("the worker's files keep their old names (`executor.json`, `executor.stop`, `executor.stderr`)", () => {
		const layout = layoutOf(createFactoryWorld().runtime);
		expect([layout.executor, layout.stop, layout.stderr]).toEqual([layout.processes.executor.identity, layout.processes.executor.stop, layout.processes.executor.stderr]);
	});
});
