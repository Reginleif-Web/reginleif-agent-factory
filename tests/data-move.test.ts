import type { FileSystem } from "../src/file-system.js";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createFileSystem } from "../src/commands/real-runtime.js";
import { moveDataHome, resolveDataRoot } from "../src/data-home.js";
import { statusExec } from "../src/exec-core.js";
import { messagesFor } from "../src/messages.js";
import { ok } from "../src/result.js";
import { createMemoryRuntime } from "./fakes/memory-runtime.js";

// The data move works on a real temporary home: a directory rename and byte-for-byte copies are the point.
const messages = messagesFor("en");
let home = "";
let fs: FileSystem;

const slash = (path: string): string => path.replaceAll("\\", "/");
const write = async (relative: string, content: string | Uint8Array): Promise<void> => {
	const target = join(home, relative);
	await mkdir(join(target, ".."), { recursive: true });
	await writeFile(target, content);
};
const exists = async (relative: string): Promise<boolean> => stat(join(home, relative)).then(() => true, () => false);
const text = (relative: string): Promise<string> => readFile(join(home, relative), "utf8");

// A data folder as an installed rig leaves it: state, a clone with a binary file, sessions, an ended and a running exec run, the lock.
const seedOld = async (): Promise<void> => {
	await write(".agent-rig/state.json", '{"mode":"server"}');
	await write(".agent-rig/repo/src/cli.ts", "export {};\n");
	await write(".agent-rig/repo/.git/objects/pack/p.pack", new Uint8Array([0, 255, 1, 254, 2, 253]));
	await write(".agent-rig/sessions/s1/processes/1.json", "{}");
	await write(".agent-rig/exec/ended-1/record.json", "{}");
	await write(".agent-rig/exec/ended-1/exit.json", "{}");
	await write(".agent-rig/exec/running-1/record.json", "{}");
	await write(".agent-rig/exec/running-1/log", "live");
	await write(".agent-rig/rig.lock", "{}");
};

beforeEach(async () => {
	home = slash(await mkdtemp(join(tmpdir(), "raf-move-")));
	fs = createFileSystem(messages);
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

describe("the data folder moves from ~/.agent-rig to ~/.raf", () => {
	test("a fresh machine has nothing to move and creates nothing", async () => {
		const moved = await moveDataHome(fs, home, messages);
		expect(moved).toEqual(ok({ moved: false, root: `${home}/.raf`, files: 0 }));
		expect(await readdir(home)).toEqual([]);
	});

	test("old-only: every file arrives with the same bytes, the old folder is untouched, the staging folder is gone", async () => {
		await seedOld();
		const moved = await moveDataHome(fs, home, messages);
		expect(moved.ok && moved.value).toMatchObject({ moved: true, root: `${home}/.raf` });
		expect(await text(".raf/state.json")).toBe('{"mode":"server"}');
		expect([...await readFile(join(home, ".raf/repo/.git/objects/pack/p.pack"))]).toEqual([0, 255, 1, 254, 2, 253]);
		expect(await exists(".raf/sessions/s1/processes/1.json")).toBe(true);
		expect(await exists(".raf/exec/ended-1/exit.json")).toBe(true);
		// Left behind on purpose: the lock of the running command and an exec run that has not ended.
		expect(await exists(".raf/rig.lock")).toBe(false);
		expect(await exists(".raf/exec/running-1")).toBe(false);
		expect(await exists(".raf.moving")).toBe(false);
		// Nothing is deleted from the backup.
		for (const kept of ["state.json", "repo/src/cli.ts", "exec/running-1/log", "exec/ended-1/exit.json", "rig.lock"]) expect(await exists(`.agent-rig/${kept}`)).toBe(true);
	});

	test("a second run is a no-op and changes nothing, even when the old folder changed meanwhile", async () => {
		await seedOld();
		await moveDataHome(fs, home, messages);
		await write(".raf/state.json", '{"mode":"server","changed":true}');
		await write(".agent-rig/state.json", "old again");
		const again = await moveDataHome(fs, home, messages);
		expect(again).toEqual(ok({ moved: false, root: `${home}/.raf`, files: 0 }));
		expect(await text(".raf/state.json")).toBe('{"mode":"server","changed":true}');
		expect(await text(".agent-rig/state.json")).toBe("old again");
	});

	test("interrupted before the final rename: ~/.raf does not exist, both names still mean the old data, the next run completes", async () => {
		await seedOld();
		const failing: FileSystem = { ...fs, rename: async () => { throw new Error("killed"); } };
		const first = await moveDataHome(failing, home, messages);
		expect(first.ok).toBe(false);
		expect(await exists(".raf")).toBe(false);
		expect(await resolveDataRoot(fs, home)).toBe(`${home}/.agent-rig`);
		const second = await moveDataHome(fs, home, messages);
		expect(second.ok && second.value.moved).toBe(true);
		expect(await text(".raf/repo/src/cli.ts")).toBe("export {};\n");
		expect(await exists(".raf.moving")).toBe(false);
	});

	test("interrupted mid-copy: a half-written staging folder with a wrong and a missing file is repaired, not trusted", async () => {
		await seedOld();
		await write(".raf.moving/state.json", '{"mode":"serv');
		await write(".raf.moving/repo/src/cli.ts", "export {};\n");
		const moved = await moveDataHome(fs, home, messages);
		expect(moved.ok && moved.value.moved).toBe(true);
		expect(await text(".raf/state.json")).toBe('{"mode":"server"}');
		expect(await exists(".raf/sessions/s1/processes/1.json")).toBe(true);
		expect(await exists(".raf.moving")).toBe(false);
	});

	test("a file that keeps changing while it is copied is a failure that leaves ~/.raf absent and the old folder intact", async () => {
		await seedOld();
		let reads = 0;
		const racing: FileSystem = { ...fs, readRange: async (path, start, length) => {
			if (path.endsWith(".agent-rig/state.json")) { reads += 1; await writeFile(path, `changed ${reads}`); }
			return fs.readRange(path, start, length);
		} };
		const moved = await moveDataHome(racing, home, messages);
		expect(moved.ok).toBe(false);
		expect(await exists(".raf")).toBe(false);
		expect(await exists(".agent-rig/repo/src/cli.ts")).toBe(true);
	});

	test("where the data is: ~/.raf when it exists, else the old folder while only that exists, else ~/.raf", async () => {
		expect(await resolveDataRoot(fs, home)).toBe(`${home}/.raf`);
		await write(".agent-rig/state.json", "{}");
		expect(await resolveDataRoot(fs, home)).toBe(`${home}/.agent-rig`);
		await write(".raf/state.json", "{}");
		expect(await resolveDataRoot(fs, home)).toBe(`${home}/.raf`);
	});

	// Every file has one live home: while the bridge is pending the old programs still write to the old folder, so the copy in
	// ~/.raf is not the folder in use until the old folder is renamed and ~/.agent-rig links to it.
	test("a pending bridge keeps the old folder in use; a recorded bridge, a link, or a ~/.raf without the note switches to ~/.raf", async () => {
		await seedOld();
		await moveDataHome(fs, home, messages);
		expect(await resolveDataRoot(fs, home)).toBe(`${home}/.agent-rig`);

		const marker = JSON.parse(await text(".raf/migration.json")) as Record<string, unknown>;
		await write(".raf/migration.json", JSON.stringify({ ...marker, bridge: { backup: `${home}/.agent-rig.pre-raf`, at: "now" } }));
		expect(await resolveDataRoot(fs, home)).toBe(`${home}/.raf`);

		await write(".raf/migration.json", JSON.stringify(marker));
		await rename(join(home, ".agent-rig"), join(home, ".agent-rig.pre-raf"));
		expect(await resolveDataRoot(fs, home)).toBe(`${home}/.raf`);
		await fs.linkDirectory(`${home}/.raf`, `${home}/.agent-rig`);
		expect(await resolveDataRoot(fs, home)).toBe(`${home}/.raf`);
	});

	test("the move records what it copied, per file, for the bridge to compare with", async () => {
		await seedOld();
		await moveDataHome(fs, home, messages);
		const marker = JSON.parse(await text(".raf/migration.json")) as { copied: Record<string, { source: { size: number; mtimeMs: number }; copy: { size: number } }> };
		expect(Object.keys(marker.copied).sort()).toEqual(["exec/ended-1/exit.json", "exec/ended-1/record.json", "repo/.git/objects/pack/p.pack", "repo/src/cli.ts", "sessions/s1/processes/1.json", "state.json"]);
		expect(marker.copied["state.json"]?.source.size).toBe('{"mode":"server"}'.length);
		expect(marker.copied["state.json"]?.copy.size).toBe('{"mode":"server"}'.length);
		expect(marker.copied["state.json"]?.source.mtimeMs).toBe((await stat(join(home, ".agent-rig/state.json"))).mtimeMs);
	});
});

describe("exec runs across the move", () => {
	const record = JSON.stringify({ id: "event-1", shell: "rig", args: ["status"], startedAt: "2026-10-30T00:00:00.000Z" });
	const seedRun = (fsHarness: ReturnType<typeof createMemoryRuntime>, root: string): void => {
		fsHarness.fs.seed(`${root}/exec/event-1/record.json`, record);
		fsHarness.fs.seed(`${root}/exec/event-1/heartbeat`, "2026-10-30T00:00:00.000Z");
		fsHarness.fs.seed(`${root}/exec/event-1/log`, "still running");
		fsHarness.fs.seed(`${root}/exec/event-1/identity.json`, JSON.stringify({ pid: 100, pidCreated: "born" }));
	};

	test("old-only with a running rig exec record: raf finds it in the old folder (the record names the shell `rig`)", async () => {
		const h = createMemoryRuntime("linux");
		h.runtime.process.createdAt = async () => ok({ 100: "born" });
		const runtime = { ...h.runtime, dataRoot: "/home/test/.agent-rig" };
		seedRun(h, runtime.dataRoot);
		const status = await statusExec(runtime, "event-1", 0);
		expect(status.ok && status.value).toMatchObject({ id: "event-1", shell: "raf", state: "running", log: { text: "still running" } });
	});

	test("moved, but the run had not ended: it stays in the old folder and is still found there, and is not pruned", async () => {
		const h = createMemoryRuntime("linux");
		h.runtime.process.createdAt = async () => ok({ 100: "born" });
		seedRun(h, "/home/test/.agent-rig");
		const status = await statusExec(h.runtime, "event-1", 0);
		expect(h.runtime.dataRoot).toBe("/home/test/.raf");
		expect(status.ok && status.value).toMatchObject({ id: "event-1", shell: "raf", state: "running", log: { text: "still running" } });
	});
});
