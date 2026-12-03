// The silent migration of a station from the installed Rig (~/.agent-rig) to raf (~/.raf): docs/superpowers/specs/raf-migration-design.md.
// Everything runs on a real temporary home (a rename of a folder and a junction are the point), with the owner's layout:
// state in dev mode with a hub path, sessions, terminals, exec runs (one still running), an open file, the Claude and Codex
// files that install rewrites, and the old `rig` command. No process starts: git and the claude CLI are the memory fakes.
import type { FileHandle } from "node:fs/promises";
import type { FileSystem } from "../src/file-system.js";
import type { ProgressEvent } from "../src/output.js";
import type { RuntimePorts } from "../src/ports.js";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createNodeAssetFileSystem } from "../src/assets/node-asset-file-system.js";
import { runCli } from "../src/cli.js";
import { createFileSystem } from "../src/commands/real-runtime.js";
import { moveDataHome, resolveDataRoot } from "../src/data-home.js";
import { atomicWrite, toSlashPath } from "../src/file-system.js";
import { bridgeLegacyHome, detectLayout } from "../src/migration.js";
import { messagesFor } from "../src/messages.js";
import { ok } from "../src/result.js";
import { baseManifest, createMemoryRuntime } from "./fakes/memory-runtime.js";

const messages = messagesFor("en");
const HOST: RuntimePorts["platform"] = process.platform === "win32" ? "windows" : "linux";
const WINDOWS_HOST = process.platform === "win32";

const OLD_SETTINGS = '{"enabledPlugins":{"telegram-hub@telegram-hub":true},"autoUpdatesChannel":"stable"}\n';
const OLD_CLAUDE_MD = "@../.codex/AGENTS.md\n@../.agent-rig/generated/CLAUDE.md\nmine\n";
const OLD_AGENTS_MD = "personal\n<!-- rig:begin -->\nold block\n<!-- rig:end -->\n";
const OLD_RIG_SHIM = "#!/usr/bin/env bash\nexec old-rig-program\n";
const RULE_CHUNK = "- To reopen a session give the user `raf session run <session id>`.\n";

let root = "";
let home = "";
let repo = "";
let hub = "";
let fs: FileSystem;
let openHandle: FileHandle | null = null;

const slash = (path: string): string => toSlashPath(path);
const at = (...parts: string[]): string => join(home, ...parts);
const write = async (path: string, content: string | Uint8Array): Promise<void> => {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, content);
};
const text = (path: string): Promise<string> => readFile(path, "utf8");
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

// Every file and link under a folder, without following links: what a "nothing changed" claim compares.
const tree = async (directory: string, prefix = ""): Promise<string[]> => {
	const lines: string[] = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const relative = `${prefix}${entry.name}`;
		if (entry.isSymbolicLink()) lines.push(`${relative} -> link`);
		else if (entry.isDirectory()) lines.push(`${relative}/`, ...await tree(join(directory, entry.name), `${relative}/`));
		else lines.push(`${relative} (${(await stat(join(directory, entry.name))).size})`);
	}
	return lines.sort();
};

// What a station that ran the installed Rig in dev mode looks like.
const seedOwner = async (options: { hubRecorded?: boolean } = {}): Promise<void> => {
	const state = { mode: "dev", paths: { repo: "E:/old/clone", hub: options.hubRecorded === false ? "" : hub }, features: {}, records: {}, badPairs: [], pendingHubRestart: null };
	await write(at(".agent-rig", "state.json"), `${JSON.stringify(state, null, 2)}\n`);
	await write(at(".agent-rig", "generated", "CLAUDE.md"), "- reopen with `rig session run <id>`\n");
	await write(at(".agent-rig", "events.jsonl"), '{"id":"e1"}\n');
	await write(at(".agent-rig", "sessions", "s1.json"), '{"session_id":"s1"}');
	await write(at(".agent-rig", "sessions", "s1", "processes", "1.json"), "{}");
	await write(at(".agent-rig", "terminals", "t1.json"), '{"terminal":"t1"}');
	await write(at(".agent-rig", "exec", "ended-1", "record.json"), "{}");
	await write(at(".agent-rig", "exec", "ended-1", "exit.json"), "{}");
	await write(at(".agent-rig", "exec", "running-1", "record.json"), "{}");
	await write(at(".agent-rig", "exec", "running-1", "log"), "still running");
	await write(at(".claude", "settings.json"), OLD_SETTINGS);
	await write(at(".claude", "CLAUDE.md"), OLD_CLAUDE_MD);
	await write(at(".codex", "AGENTS.md"), OLD_AGENTS_MD);
	await write(at(".claude", "plugins", "known_marketplaces.json"), JSON.stringify({ "telegram-hub": { source: { source: "directory", path: hub } } }));
	await write(at(".local", "bin", "rig"), OLD_RIG_SHIM);
	if (WINDOWS_HOST) await write(at(".local", "bin", "rig.cmd"), "@echo off\r\nold-rig\r\n");
};

// The raf checkout the install runs from: the base feature with one rule chunk.
const seedRepo = async (): Promise<void> => {
	await write(join(repo, "base", "feature.json"), JSON.stringify({ ...baseManifest(), rules: [{ path: "rules/reopen.md", target: "claude" }] }));
	await write(join(repo, "base", "rules", "reopen.md"), RULE_CHUNK);
	await mkdir(join(repo, "features"), { recursive: true });
};

type Run = { code: number; value: Record<string, unknown>; progress: ProgressEvent[]; sleeps: number[] };

// One command run as a new process would see it: the data folder is resolved from what is on disk now.
const runtimeFor = async (wrap: (fs: FileSystem) => FileSystem = (value) => value): Promise<{ runtime: RuntimePorts; sleeps: number[] }> => {
	const harness = createMemoryRuntime(HOST);
	const files = wrap(fs);
	const dataRoot = await resolveDataRoot(files, slash(home));
	const process: RuntimePorts["process"] = {
		...harness.runtime.process,
		run: async (command, args, options) => command === "git" && args.includes("--show-toplevel")
			? ok({ stdout: `${slash(repo)}\n`, stderr: "", exitCode: 0 })
			: harness.runtime.process.run(command, args, options),
	};
	const runtime: RuntimePorts = {
		...harness.runtime,
		fs: files,
		assetFs: createNodeAssetFileSystem(messages),
		process,
		home: slash(home),
		dataRoot,
		currentDirectory: slash(repo),
		resolvePath: (...parts) => slash(resolve(...parts)),
		lock: { ...harness.runtime.lock, fs: files, dataRoot },
		writeExecutable: async (path, content) => {
			const written = await atomicWrite(files, path, content, messages);
			return written.ok ? ok(undefined) : written;
		},
	};
	return { runtime, sleeps: harness.sleeps };
};

const run = async (args: string[], wrap?: (fs: FileSystem) => FileSystem): Promise<Run> => {
	const { runtime, sleeps } = await runtimeFor(wrap);
	const lines: string[] = [];
	const progress: ProgressEvent[] = [];
	const code = await runCli(args, (line) => lines.push(line), runtime, undefined, (event) => progress.push(event));
	return { code, value: JSON.parse(lines[0] ?? "null") as Record<string, unknown>, progress, sleeps };
};

const dataHomeOf = (value: Record<string, unknown>): Record<string, unknown> => value.dataHome as Record<string, unknown>;
const errorMessage = (value: Record<string, unknown>): string => String((value.error as { message: string }).message);

beforeEach(async () => {
	root = slash(await mkdtemp(join(tmpdir(), "raf-migration-")));
	home = join(root, "home");
	repo = join(root, "checkout", "raf");
	hub = slash(join(root, "elsewhere", "raf-hub"));
	await mkdir(home, { recursive: true });
	await mkdir(hub, { recursive: true });
	await seedRepo();
	fs = createFileSystem(messages);
});

afterEach(async () => {
	await openHandle?.close().catch(() => undefined);
	openHandle = null;
	await rm(root, { recursive: true, force: true });
});

// An old process that never learned the new name: it writes through `~/.agent-rig`. The question is where the bytes land.
const oldPathWriterLands = async (): Promise<boolean> => {
	await mkdir(at(".agent-rig", "sessions"), { recursive: true });
	await writeFile(at(".agent-rig", "sessions", "written-by-old-hook.json"), "late");
	await appendFile(at(".agent-rig", "events.jsonl"), '{"id":"from-old-hub"}\n');
	return await exists(at(".raf", "sessions", "written-by-old-hook.json")) && (await text(at(".raf", "events.jsonl"))).includes("from-old-hub");
};

describe("raf install --check", () => {
	test("lists what the migration would do and changes nothing", async () => {
		await seedOwner();
		const before = [...await tree(home)];

		const checked = await run(["install", "--check", "--dev"]);

		expect(checked.code).toBe(0);
		expect(checked.value).toMatchObject({ mode: "dev", layout: "legacy-only", hubFrom: "state", paths: { repo: slash(repo), hub } });
		const steps = (checked.value.steps as Array<{ action: string; from?: string; to?: string; paths?: string[] }>);
		expect(steps.map((step) => step.action)).toEqual(["backup-outside-files", "copy-data-folder", "apply", "write-commands", "rename-old-folder", "link-old-folder", "carry-late-files"]);
		expect(steps.find((step) => step.action === "rename-old-folder")).toMatchObject({ from: `${slash(home)}/.agent-rig`, to: `${slash(home)}/.agent-rig.pre-raf` });
		expect(steps.find((step) => step.action === "link-old-folder")).toMatchObject({ from: `${slash(home)}/.agent-rig`, to: `${slash(home)}/.raf` });
		expect(steps.find((step) => step.action === "backup-outside-files")?.paths).toContain(`${slash(home)}/.claude/settings.json`);
		expect(steps.find((step) => step.action === "write-commands")?.paths).toContain(`${slash(home)}/.local/bin/raf`);
		expect(await tree(home)).toEqual(before);
		expect(await exists(at(".raf"))).toBe(false);
		expect(await exists(at(".raf.moving"))).toBe(false);
	});

	test("refuses when the hub folder is missing, and names it", async () => {
		await seedOwner();
		await rm(hub, { recursive: true });
		const before = await tree(home);

		const checked = await run(["install", "--check", "--dev"]);

		expect(checked.code).toBe(1);
		expect(checked.value).toMatchObject({ error: { code: "install-check-refused" } });
		expect(errorMessage(checked.value)).toContain(`The hub folder ${hub} does not exist`);
		expect(await tree(home)).toEqual(before);
	});

	test("refuses when no hub is recorded and none is given; an explicit --hub makes it pass", async () => {
		await seedOwner({ hubRecorded: false });

		const refused = await run(["install", "--check", "--dev"]);
		expect(refused.code).toBe(1);
		expect(errorMessage(refused.value)).toContain("--hub <path>");

		const named = await run(["install", "--check", "--dev", "--hub", hub]);
		expect(named.code).toBe(0);
		expect(named.value).toMatchObject({ hubFrom: "option", paths: { hub } });
	});

	test("refuses a ~/.raf that the raf move did not make while ~/.agent-rig is a real folder", async () => {
		await seedOwner();
		await write(at(".raf", "state.json"), "{}");
		const before = await tree(home);

		const checked = await run(["install", "--check", "--dev"]);

		expect(checked.code).toBe(1);
		expect(errorMessage(checked.value)).toContain("~/.raf and ~/.agent-rig both exist");
		expect(await tree(home)).toEqual(before);
	});

	test("refuses when the backup name is already taken", async () => {
		await seedOwner();
		await write(at(".agent-rig.pre-raf", "something"), "x");

		const checked = await run(["install", "--check", "--dev"]);

		expect(checked.code).toBe(1);
		expect(errorMessage(checked.value)).toContain(".agent-rig.pre-raf already exists");
	});

	test("an install that would be refused changes nothing either", async () => {
		await seedOwner();
		await write(at(".raf", "state.json"), "{}");
		const before = await tree(home);

		const installed = await run(["install", "--dev"]);

		expect(installed.code).toBe(1);
		expect(installed.value).toMatchObject({ error: { code: "install-failed" } });
		expect(await tree(home)).toEqual(before);
	});
});

describe("the migration", () => {
	test("moves the data, keeps the recorded hub, links the old name to ~/.raf and keeps the old folder as a backup", async () => {
		await seedOwner();

		const installed = await run(["install", "--dev"]);

		expect(installed.code).toBe(0);
		expect(installed.value).toMatchObject({ mode: "dev", paths: { repo: slash(repo), hub } });
		expect(dataHomeOf(installed.value)).toMatchObject({ moved: true, bridge: "bridged", backup: `${slash(home)}/.agent-rig.pre-raf`, pendingReason: null });
		// The hub path is the recorded one, never a guess from the clone's neighbours.
		const state = JSON.parse(await text(at(".raf", "state.json"))) as { paths: { repo: string; hub: string } };
		expect(state.paths).toEqual({ repo: slash(repo), hub });
		expect(state.paths.hub).not.toContain("claude-telegram-hub");
		expect((await fs.linkTarget(at(".agent-rig")))?.toLowerCase()).toBe(`${slash(home)}/.raf`.toLowerCase());
		expect(await detectLayout({ fs, home: slash(home), platform: HOST })).toBe("bridged");
		// Everything the owner had is in ~/.raf and, under the backup name, untouched.
		for (const kept of ["sessions/s1.json", "sessions/s1/processes/1.json", "terminals/t1.json", "exec/ended-1/exit.json", "events.jsonl"]) {
			expect(await exists(at(".raf", ...kept.split("/")))).toBe(true);
			expect(await exists(at(".agent-rig.pre-raf", ...kept.split("/")))).toBe(true);
		}
		expect(JSON.parse(await text(at(".agent-rig.pre-raf", "state.json"))).paths.repo).toBe("E:/old/clone");
		// The exec run that had not ended is carried too, so its runner finds its folder through the old name.
		expect(await text(at(".raf", "exec", "running-1", "log"))).toBe("still running");
		expect(await text(at(".agent-rig", "exec", "running-1", "log"))).toBe("still running");
		// The rules say `raf`, and the generated file imported by Claude is the new one.
		expect(await text(at(".raf", "generated", "CLAUDE.md"))).toContain("`raf session run <session id>`");
		expect(await text(at(".claude", "CLAUDE.md"))).toContain("@../.raf/generated/CLAUDE.md");
		// Both commands exist; `rig` is the alias.
		expect(await text(at(".local", "bin", "raf"))).toBe(await text(at(".local", "bin", "rig")));
		expect(installed.progress.map((event) => event.code)).toEqual(expect.arrayContaining(["data-moved", "data-bridged"]));
	});

	test("backs up the Claude and Codex files before rewriting them", async () => {
		await seedOwner();

		await run(["install", "--dev"]);

		const directory = at(".agent-rig.pre-raf", "pre-raf-external");
		const manifest = JSON.parse(await text(join(directory, "manifest.json"))) as Array<{ key: string; existed: boolean }>;
		expect(manifest.filter((entry) => entry.existed).map((entry) => entry.key).sort()).toEqual(WINDOWS_HOST
			? ["claude-rules", "claude-settings", "codex-rules", "known-marketplaces", "shim-rig", "shim-rig-cmd"]
			: ["claude-rules", "claude-settings", "codex-rules", "known-marketplaces", "shim-rig"]);
		expect(await text(join(directory, "files", "claude-settings"))).toBe(OLD_SETTINGS);
		expect(await text(join(directory, "files", "claude-rules"))).toBe(OLD_CLAUDE_MD);
		expect(await text(join(directory, "files", "codex-rules"))).toBe(OLD_AGENTS_MD);
		expect(await text(join(directory, "files", "shim-rig"))).toBe(OLD_RIG_SHIM);
		// The rewrite really happened, so the backup is not a copy of what is there now.
		expect(await text(at(".claude", "CLAUDE.md"))).not.toBe(OLD_CLAUDE_MD);
		expect(await text(at(".codex", "AGENTS.md"))).not.toBe(OLD_AGENTS_MD);
	});

	test("a rerun is a no-op for the migration: same link, same backup, nothing moved again", async () => {
		await seedOwner();
		await run(["install", "--dev"]);
		const backupBefore = await tree(at(".agent-rig.pre-raf"));
		const markerBefore = await text(at(".raf", "migration.json"));

		const again = await run(["install", "--dev"]);

		expect(again.code).toBe(0);
		expect(dataHomeOf(again.value)).toEqual({ moved: false, bridge: "already", backup: null, carriedFiles: 0, pendingReason: null });
		expect(await tree(at(".agent-rig.pre-raf"))).toEqual(backupBefore);
		expect(await text(at(".raf", "migration.json"))).toBe(markerBefore);
		expect(await detectLayout({ fs, home: slash(home), platform: HOST })).toBe("bridged");
		expect((await readdir(home)).sort()).toEqual([".agent-rig", ".agent-rig.pre-raf", ".claude", ".codex", ".local", ".raf"]);
		const state = JSON.parse(await text(at(".raf", "state.json"))) as { paths: { hub: string } };
		expect(state.paths.hub).toBe(hub);
	});

	test("an old process that still writes to ~/.agent-rig writes into ~/.raf", async () => {
		await seedOwner();
		await run(["install", "--dev"]);

		expect(await oldPathWriterLands()).toBe(true);
		// And it reads what the new side wrote: one folder under two names.
		expect(await text(at(".agent-rig", "state.json"))).toBe(await text(at(".raf", "state.json")));
	});

	test("mutation check: with a plain folder in place of the link the same check fails", async () => {
		await seedOwner();
		const mutant = (real: FileSystem): FileSystem => ({ ...real, linkDirectory: async (_target, link) => { await mkdir(link, { recursive: true }); } });

		const installed = await run(["install", "--dev"], mutant);

		expect(installed.code).toBe(0);
		expect(await fs.linkTarget(at(".agent-rig"))).toBeNull();
		expect(await oldPathWriterLands()).toBe(false);
	});

	test("an explicit --hub replaces the recorded hub path; without it the recorded one stays on every run", async () => {
		await seedOwner();
		const other = slash(join(root, "another", "hub"));
		await mkdir(other, { recursive: true });

		await run(["install", "--dev", "--hub", other]);
		expect((JSON.parse(await text(at(".raf", "state.json"))) as { paths: { hub: string } }).paths.hub).toBe(other);

		await run(["install", "--dev"]);
		expect((JSON.parse(await text(at(".raf", "state.json"))) as { paths: { hub: string } }).paths.hub).toBe(other);
	});

	test("a dev install without a recorded hub and without --hub stops with a clear message and writes nothing", async () => {
		const installed = await run(["install", "--dev"]);

		expect(installed.code).toBe(1);
		expect(errorMessage(installed.value)).toContain("--hub <path>");
		expect(await readdir(home)).toEqual([]);
	});

	test("files the old folder gets between the copy and the switch are carried over, never overwriting", async () => {
		await seedOwner();
		const ports = { fs, home: slash(home), platform: HOST, sleep: async () => undefined, now: () => "2026-12-03T00:00:00.000Z", messages };
		await moveDataHome(fs, slash(home), messages);
		await write(at(".agent-rig", "sessions", "late.json"), "late");
		await write(at(".agent-rig", "state.json"), "changed after the copy");

		const bridged = await bridgeLegacyHome(ports);

		// The late session file and the two files of the exec run that had not ended (the move leaves those behind).
		expect(bridged.ok && bridged.value).toMatchObject({ status: "bridged", carried: 3 });
		expect(await text(at(".raf", "sessions", "late.json"))).toBe("late");
		expect(await text(at(".raf", "state.json"))).toContain('"mode": "dev"');
	});

	test("a rename that fails twice and then works is retried, with pauses, and the switch completes", async () => {
		await seedOwner();
		let failures = 2;
		const flaky = (real: FileSystem): FileSystem => ({ ...real, rename: async (from, to) => {
			if (from.endsWith("/.agent-rig") && failures > 0) { failures -= 1; throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }); }
			return real.rename(from, to);
		} });

		const installed = await run(["install", "--dev"], flaky);

		expect(installed.code).toBe(0);
		expect(dataHomeOf(installed.value)).toMatchObject({ bridge: "bridged" });
		expect(installed.sleeps).toEqual([300, 300]);
		expect(await oldPathWriterLands()).toBe(true);
	});

	test("a rename that keeps failing leaves everything consistent and reports it; a rerun finishes the switch", async () => {
		await seedOwner();
		const stuck = (real: FileSystem): FileSystem => ({ ...real, rename: async (from, to) => {
			if (from.endsWith("/.agent-rig")) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
			return real.rename(from, to);
		} });

		const first = await run(["install", "--dev"], stuck);

		expect(first.code).toBe(0);
		expect(dataHomeOf(first.value)).toMatchObject({ moved: true, bridge: "pending", backup: null });
		expect(String(dataHomeOf(first.value).pendingReason)).toContain("EBUSY");
		expect(first.sleeps).toEqual([300, 300, 300, 300]);
		expect(first.progress.map((event) => event.code)).toContain("data-bridge-pending");
		// Old folder untouched and still a real folder; ~/.raf complete; no link, no backup name taken.
		expect(await fs.linkTarget(at(".agent-rig"))).toBeNull();
		expect(await exists(at(".agent-rig.pre-raf"))).toBe(false);
		expect(await text(at(".agent-rig", "state.json"))).toContain("E:/old/clone");
		expect(JSON.parse(await text(at(".raf", "state.json"))).paths.hub).toBe(hub);
		expect(await detectLayout({ fs, home: slash(home), platform: HOST })).toBe("bridge-pending");

		const second = await run(["install", "--dev"]);

		expect(second.code).toBe(0);
		expect(dataHomeOf(second.value)).toMatchObject({ moved: false, bridge: "bridged" });
		expect(await oldPathWriterLands()).toBe(true);
	});

	test.skipIf(!WINDOWS_HOST)("a real file held open by a running program blocks the rename on Windows; closing it lets the rerun finish", async () => {
		await seedOwner();
		openHandle = await open(at(".agent-rig", "events.jsonl"), "r+");

		const first = await run(["install", "--dev"]);

		expect(dataHomeOf(first.value)).toMatchObject({ moved: true, bridge: "pending" });
		expect(await fs.linkTarget(at(".agent-rig"))).toBeNull();
		expect(await text(at(".agent-rig", "events.jsonl"))).toBe('{"id":"e1"}\n');
		await openHandle.close();
		openHandle = null;

		const second = await run(["install", "--dev"]);

		expect(dataHomeOf(second.value)).toMatchObject({ bridge: "bridged" });
		expect(await oldPathWriterLands()).toBe(true);
	});

	test("a link that cannot be made puts the old folder back and ~/.raf stays complete", async () => {
		await seedOwner();
		const broken = (real: FileSystem): FileSystem => ({ ...real, linkDirectory: async () => { throw new Error("EPERM: link refused"); } });

		const installed = await run(["install", "--dev"], broken);

		expect(installed.code).toBe(1);
		expect(errorMessage(installed.value)).toContain("The old folder was put back");
		expect(await fs.linkTarget(at(".agent-rig"))).toBeNull();
		expect(await text(at(".agent-rig", "state.json"))).toContain("E:/old/clone");
		expect(await exists(at(".agent-rig.pre-raf"))).toBe(false);
		expect(await exists(at(".raf", "state.json"))).toBe(true);
		const again = await run(["install", "--dev"]);
		expect(again.code).toBe(0);
		expect(dataHomeOf(again.value)).toMatchObject({ bridge: "bridged" });
	});
});

describe("the rollback", () => {
	test("restores the old folder, the Claude and Codex files and the old command, and removes the link and ~/.raf", async () => {
		await seedOwner();
		await run(["install", "--dev"]);
		expect(await exists(at(".local", "bin", "raf"))).toBe(true);

		const rolled = await run(["install", "--rollback"]);

		expect(rolled.code).toBe(0);
		expect(rolled.value).toMatchObject({ unlinked: true, backup: `${slash(home)}/.agent-rig.pre-raf` });
		expect(await fs.linkTarget(at(".agent-rig"))).toBeNull();
		expect(await exists(at(".raf"))).toBe(false);
		expect(await exists(at(".agent-rig.pre-raf"))).toBe(false);
		expect(JSON.parse(await text(at(".agent-rig", "state.json"))).paths.repo).toBe("E:/old/clone");
		expect(await text(at(".agent-rig", "exec", "running-1", "log"))).toBe("still running");
		expect(await text(at(".claude", "settings.json"))).toBe(OLD_SETTINGS);
		expect(await text(at(".claude", "CLAUDE.md"))).toBe(OLD_CLAUDE_MD);
		expect(await text(at(".codex", "AGENTS.md"))).toBe(OLD_AGENTS_MD);
		expect(await text(at(".local", "bin", "rig"))).toBe(OLD_RIG_SHIM);
		expect(await exists(at(".local", "bin", "raf"))).toBe(false);
		expect(JSON.parse(await text(at(".claude", "plugins", "known_marketplaces.json")))).toEqual({ "telegram-hub": { source: { source: "directory", path: hub } } });
	});

	test("after a rollback the migration can be done again", async () => {
		await seedOwner();
		await run(["install", "--dev"]);
		await run(["install", "--rollback"]);

		const again = await run(["install", "--dev"]);

		expect(again.code).toBe(0);
		expect(dataHomeOf(again.value)).toMatchObject({ moved: true, bridge: "bridged" });
	});

	test("refuses, changing nothing, when ~/.raf holds anything written after the migration", async () => {
		await seedOwner();
		await run(["install", "--dev"]);
		expect(await oldPathWriterLands()).toBe(true);
		const before = [await tree(at(".raf")), await tree(at(".agent-rig.pre-raf")), await text(at(".claude", "CLAUDE.md"))];

		const rolled = await run(["install", "--rollback"]);

		expect(rolled.code).toBe(1);
		expect(rolled.value).toMatchObject({ error: { code: "install-rollback-failed" } });
		expect(errorMessage(rolled.value)).toContain("Rollback refused");
		expect(errorMessage(rolled.value)).toMatch(/sessions\/written-by-old-hook\.json|events\.jsonl/);
		expect(await fs.linkTarget(at(".agent-rig"))).not.toBeNull();
		expect([await tree(at(".raf")), await tree(at(".agent-rig.pre-raf")), await text(at(".claude", "CLAUDE.md"))]).toEqual(before);
	});

	test("a rollback that stops while restoring the outside files can be run again and finishes", async () => {
		await seedOwner();
		await run(["install", "--dev"]);
		const failing = (real: FileSystem): FileSystem => ({ ...real, writeDurable: async (path, value, mode) => {
			if (path.includes("CLAUDE.md")) throw new Error("EACCES: denied");
			return real.writeDurable(path, value, mode);
		} });

		const stopped = await run(["install", "--rollback"], failing);

		expect(stopped.code).toBe(1);
		expect(errorMessage(stopped.value)).toContain("Rollback stopped");
		expect(await fs.linkTarget(at(".agent-rig"))).toBeNull();
		expect(await exists(at(".raf", "state.json"))).toBe(true);

		const again = await run(["install", "--rollback"]);

		expect(again.code).toBe(0);
		expect(await exists(at(".raf"))).toBe(false);
		expect(await text(at(".claude", "CLAUDE.md"))).toBe(OLD_CLAUDE_MD);
		expect(await text(at(".local", "bin", "rig"))).toBe(OLD_RIG_SHIM);
	});

	test("with a pending switch the rollback removes ~/.raf and leaves the real old folder alone", async () => {
		await seedOwner();
		const stuck = (real: FileSystem): FileSystem => ({ ...real, rename: async (from, to) => {
			if (from.endsWith("/.agent-rig")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
			return real.rename(from, to);
		} });
		await run(["install", "--dev"], stuck);

		const rolled = await run(["install", "--rollback"]);

		expect(rolled.code).toBe(0);
		expect(rolled.value).toMatchObject({ unlinked: false, backup: null });
		expect(await exists(at(".raf"))).toBe(false);
		expect(await text(at(".claude", "CLAUDE.md"))).toBe(OLD_CLAUDE_MD);
		expect(JSON.parse(await text(at(".agent-rig", "state.json"))).paths.repo).toBe("E:/old/clone");
	});

	test("without a migration there is nothing to roll back", async () => {
		const none = await run(["install", "--rollback"]);
		expect(none.code).toBe(1);
		expect(errorMessage(none.value)).toContain("nothing to roll back");

		await write(at(".raf", "state.json"), "{}");
		const unmarked = await run(["install", "--rollback"]);
		expect(unmarked.code).toBe(1);
		expect(errorMessage(unmarked.value)).toContain("no migration note");
		expect(await exists(at(".raf", "state.json"))).toBe(true);
	});
});
