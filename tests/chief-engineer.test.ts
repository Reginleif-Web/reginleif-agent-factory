import { describe, expect, test } from "bun:test";
import { runCli } from "../src/cli.js";
import { createMemoryRuntime, FAKE_OWNER_START_TIME, type MemoryRuntimeHarness } from "./fakes/memory-runtime.js";

const pathFor = (harness: MemoryRuntimeHarness): string => `${harness.runtime.dataRoot}/chief-engineer.json`;
const run = async (harness: MemoryRuntimeHarness, args: string[] = []) => {
	const output: string[] = [];
	const code = await runCli(["engineer", ...args], (line) => output.push(line), harness.runtime);
	return { code, value: JSON.parse(output.join("")) };
};

describe("raf engineer", () => {
	test("Factory runs can read status but cannot mutate the owner's selection", async () => {
		const harness = createMemoryRuntime();
		harness.environment.set("AF_TASK_RUN_ID", "test-factory-run");
		expect((await run(harness)).code).toBe(0);
		const answer = await run(harness, ["codex"]);
		expect(answer.code).toBe(1);
		expect(answer.value.error.code).toBe("engineer-owner-only");
		expect(harness.fs.files.has(pathFor(harness))).toBe(false);
	});
	test("absent selection reports Claude without creating a file", async () => {
		const harness = createMemoryRuntime();
		expect(await run(harness)).toEqual({ code: 0, value: { version: 1, provider: "claude" } });
		expect(harness.fs.files.has(pathFor(harness))).toBe(false);
	});
	test("switches both directions and reads the durable selection after a fresh invocation", async () => {
		const harness = createMemoryRuntime();
		for (const provider of ["codex", "claude"] as const) {
			expect(await run(harness, [provider])).toEqual({ code: 0, value: { version: 1, provider, changed: true } });
			expect(JSON.parse(harness.fs.files.get(pathFor(harness))!)).toEqual({ version: 1, provider });
			expect(await run(harness, ["--json"])).toEqual({ code: 0, value: { version: 1, provider } });
		}
		expect(harness.fs.operations.some((operation) => operation.startsWith(`durable:${pathFor(harness)}.tmp-`))).toBe(true);
	});
	test("repeating a saved selection does not write it again", async () => {
		const harness = createMemoryRuntime();
		await run(harness, ["codex"]);
		const writes = harness.fs.operations.filter((operation) => operation.startsWith(`durable:${pathFor(harness)}`)).length;
		expect(await run(harness, ["--json", "codex"])).toEqual({ code: 0, value: { version: 1, provider: "codex", changed: false } });
		expect(harness.fs.operations.filter((operation) => operation.startsWith(`durable:${pathFor(harness)}`)).length).toBe(writes);
	});
	test("an explicit initial Claude choice is persisted and remains idempotent", async () => {
		const harness = createMemoryRuntime();
		expect(await run(harness, ["claude"])).toEqual({ code: 0, value: { version: 1, provider: "claude", changed: false } });
		expect(JSON.parse(harness.fs.files.get(pathFor(harness))!)).toEqual({ version: 1, provider: "claude" });
	});
	test("mutation takes the existing rig lock and reads the selection only after acquiring it", async () => {
		const harness = createMemoryRuntime();
		const lock = harness.runtime.lock;
		const lockPath = `${harness.runtime.dataRoot}/rig.lock`;
		harness.fs.seed(pathFor(harness), '{"version":1,"provider":"claude"}');
		harness.fs.seed(lockPath, JSON.stringify({ pid: lock.process.pid, startTime: FAKE_OWNER_START_TIME }));
		let waited = false;
		lock.clock.sleep = async () => {
			// Simulate the prior holder committing Codex before it releases the same lock.
			expect(harness.fs.textReads).not.toContain(pathFor(harness));
			waited = true;
			harness.fs.seed(pathFor(harness), '{"version":1,"provider":"codex"}');
			harness.fs.files.delete(lockPath);
		};
		expect(await run(harness, ["codex"])).toEqual({ code: 0, value: { version: 1, provider: "codex", changed: false } });
		expect(waited).toBe(true);
		expect(harness.fs.files.has(lockPath)).toBe(false);
	});
	test("invalid provider and duplicate arguments fail before writing", async () => {
		const harness = createMemoryRuntime();
		for (const args of [["other"], ["codex", "claude"], ["--json", "--json"]]) {
			const answer = await run(harness, args);
			expect(answer.code).toBe(1);
			expect(answer.value.error.code).toBe("usage");
		}
		expect(harness.fs.files.has(pathFor(harness))).toBe(false);
	});
	test("malformed or unsupported records fail read and mutation without overwrite", async () => {
		const harness = createMemoryRuntime();
		for (const text of ["broken", "null", '{"version":2,"provider":"codex"}', '{"version":1,"provider":"other"}']) {
			harness.fs.seed(pathFor(harness), text);
			for (const args of [[], ["codex"]]) {
				const answer = await run(harness, args);
				expect(answer.code).toBe(1);
				expect(answer.value.error.message).toContain("chief-engineer.json");
				expect(harness.fs.files.get(pathFor(harness))).toBe(text);
			}
		}
	});
	test("read errors are failures rather than absent defaults and prevent overwrite", async () => {
		const harness = createMemoryRuntime();
		const original = harness.fs.readText.bind(harness.fs);
		harness.fs.readText = async (path) => { if (path === pathFor(harness)) throw new Error("denied"); return original(path); };
		for (const args of [[], ["codex"]]) {
			const answer = await run(harness, args);
			expect(answer.code).toBe(1);
			expect(answer.value.error.message).toContain("denied");
		}
		expect(harness.fs.files.has(pathFor(harness))).toBe(false);
	});
	test("write failure preserves the previous selection and releases the lock", async () => {
		const harness = createMemoryRuntime();
		const previous = '{"version":1,"provider":"claude"}\n';
		harness.fs.seed(pathFor(harness), previous);
		const original = harness.fs.rename.bind(harness.fs);
		harness.fs.rename = async (from, to) => { if (to === pathFor(harness)) throw new Error("disk failure"); return original(from, to); };
		const answer = await run(harness, ["codex"]);
		expect(answer.code).toBe(1);
		expect(answer.value.error.message).toContain("disk failure");
		expect(harness.fs.files.get(pathFor(harness))).toBe(previous);
		expect(harness.fs.files.has(`${harness.runtime.dataRoot}/rig.lock`)).toBe(false);
		expect([...harness.fs.files.keys()].filter((path) => path.includes("chief-engineer.json.tmp-"))).toEqual([]);
	});
});
