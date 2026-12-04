import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli } from "../src/cli.js";
import { createMemoryRuntime } from "./fakes/memory-runtime.js";

// `raf gap add|list|close`: the shared list of tools agents were missing, `<data home>/gaps.jsonl`, append-only.

const GAP_PATH = "/home/test/.raf/gaps.jsonl";

const run = async (harness: ReturnType<typeof createMemoryRuntime>, args: string[]) => {
	const output: string[] = [];
	const code = await runCli(["gap", ...args], (line) => output.push(line), harness.runtime);
	return { code, output: output.map((line) => JSON.parse(line) as Record<string, any>) };
};

const listed = async (harness: ReturnType<typeof createMemoryRuntime>): Promise<Array<Record<string, any>>> => (await run(harness, ["list"])).output[0]?.gaps;

describe("raf gap", () => {
	test("add, list and close make a round trip", async () => {
		const harness = createMemoryRuntime();
		harness.environment.set("CLAUDE_CODE_SESSION_ID", "session-1");
		harness.runtime.currentDirectory = "/work/project";

		const empty = await run(harness, ["list"]);
		expect(empty.output[0]).toEqual({ count: 0, gaps: [] });

		const added = await run(harness, ["add", "Could not open the phone screen", "for a UI check"]);
		expect(added.code).toBe(0);
		const id = added.output[0]?.id as string;
		expect(typeof id).toBe("string");

		const open = await run(harness, ["list"]);
		expect(open.output[0]?.count).toBe(1);
		expect(open.output[0]?.gaps).toEqual([{ id, time: "2026-10-30T00:00:00.000Z", project: "/work/project", session: "session-1", text: "Could not open the phone screen for a UI check" }]);

		const closed = await run(harness, ["close", id, "Added raf phone screen"]);
		expect(closed.code).toBe(0);
		expect(await listed(harness)).toEqual([]);
		// Closing appends a line; nothing written before is rewritten.
		const lines = (harness.fs.files.get(GAP_PATH) ?? "").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(lines.map((line) => line.type)).toEqual(["gap", "close"]);
		expect(lines[1]).toMatchObject({ id, resolution: "Added raf phone screen" });
	});

	test("the session is null outside a session, and the text is stored whole with its newlines on one line", async () => {
		const harness = createMemoryRuntime();
		await run(harness, ["add", "line one\nline two"]);
		const [gap] = await listed(harness);
		expect(gap).toMatchObject({ session: null, text: "line one\nline two" });
		expect((harness.fs.files.get(GAP_PATH) ?? "").trim().split("\n")).toHaveLength(1);
	});

	test("closing an unknown or already closed entry fails and writes nothing", async () => {
		const harness = createMemoryRuntime();
		const id = (await run(harness, ["add", "a gap"])).output[0]?.id as string;
		expect((await run(harness, ["close", "nope", "done"])).code).not.toBe(0);
		expect((await run(harness, ["close", id, "done"])).code).toBe(0);
		const again = await run(harness, ["close", id, "done again"]);
		expect(again.code).not.toBe(0);
		expect(again.output[0]).toMatchObject({ error: { code: "gap-unknown" } });
		expect((harness.fs.files.get(GAP_PATH) ?? "").trim().split("\n")).toHaveLength(2);
	});

	test("bad arguments are usage errors", async () => {
		const harness = createMemoryRuntime();
		for (const args of [[], ["add"], ["add", "  "], ["list", "extra"], ["close"], ["close", "id"], ["unknown"]]) {
			const result = await run(harness, args);
			expect(result.code).not.toBe(0);
			expect(result.output[0]).toMatchObject({ error: { code: "usage" } });
		}
		expect(harness.fs.files.has(GAP_PATH)).toBe(false);
	});

	test("a torn line in the file is skipped, the other entries stay readable", async () => {
		const harness = createMemoryRuntime();
		harness.fs.seed(GAP_PATH, `${JSON.stringify({ type: "gap", id: "a1", time: "t", project: "/p", session: null, text: "first" })}\n{"type":"gap","id":"b2","ti\n`);
		expect((await listed(harness)).map((gap) => gap.id)).toEqual(["a1"]);
	});

	test("many concurrent adds all land as whole lines", async () => {
		const harness = createMemoryRuntime();
		const count = 40;
		const results = await Promise.all(Array.from({ length: count }, (_, index) => run(harness, ["add", `gap number ${index}`])));
		expect(results.every((result) => result.code === 0)).toBe(true);
		const gaps = await listed(harness);
		expect(gaps).toHaveLength(count);
		expect(new Set(gaps.map((gap) => gap.text)).size).toBe(count);
		expect(new Set(gaps.map((gap) => gap.id)).size).toBe(count);
	});
});

describe("raf gap on a real file", () => {
	let directory = "";
	afterEach(async () => { if (directory !== "") await rm(directory, { recursive: true, force: true }); directory = ""; });

	test("concurrent adds through real appends leave one valid JSON line each", async () => {
		directory = await mkdtemp(join(tmpdir(), "raf-gap-"));
		const harness = createMemoryRuntime();
		const path = join(directory, "gaps.jsonl");
		// The memory runtime with its data folder on the disk: the append and the read are node's own.
		harness.runtime.dataRoot = directory;
		harness.runtime.resolvePath = (...parts) => join(...parts);
		const fs = Object.create(harness.runtime.fs) as typeof harness.runtime.fs;
		fs.ensureDirectory = async () => undefined;
		fs.appendText = async (target, value) => { await appendFile(target, value, "utf8"); };
		fs.readText = async (target) => await readFile(target, "utf8");
		harness.runtime.fs = fs;
		const count = 60;
		const long = "x".repeat(3000);
		const results = await Promise.all(Array.from({ length: count }, (_, index) => run(harness, ["add", `${long} ${index}`])));
		expect(results.every((result) => result.code === 0)).toBe(true);
		const lines = (await readFile(path, "utf8")).split("\n").filter((line) => line !== "");
		expect(lines).toHaveLength(count);
		for (const line of lines) expect(JSON.parse(line).type).toBe("gap");
	});
});
