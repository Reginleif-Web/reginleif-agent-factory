// A pending migration bridge is finished at boot (docs/superpowers/specs/raf-migration-design.md, "A pending bridge"): the restore task stops the
// hub, waits for its processes to exit, runs the bridge step, starts the hub, and only then reopens sessions. Real temporary home (a rename of a
// folder and a junction are the point); the hub, the process table and the restore's launches are fakes. The fake hub holds a file in the old
// folder while its process lives: the rename fails with EBUSY exactly then.
import type { FileSystem } from "../src/file-system.js";
import type { RuntimePorts } from "../src/ports.js";
import type { StationWorld } from "./fakes/station-world.js";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createNodeAssetFileSystem } from "../src/assets/node-asset-file-system.js";
import { runCli } from "../src/cli.js";
import { assistedBridge, completeBridge, liveRelayHolders, migrationPorts } from "../src/boot-bridge.js";
import { createFileSystem } from "../src/commands/real-runtime.js";
import { moveDataHome, resolveDataRoot } from "../src/data-home.js";
import { atomicWrite, toSlashPath } from "../src/file-system.js";
import { detectLayout } from "../src/migration.js";
import { messagesFor } from "../src/messages.js";
import { apiOk } from "../src/output.js";
import { err, ok } from "../src/result.js";
import { restoreSessions } from "../src/station-restore.js";
import { baseManifest, createMemoryRuntime } from "./fakes/memory-runtime.js";
import { BOOT_ZERO, createStationWorld } from "./fakes/station-world.js";

const messages = messagesFor("en");
const HOUR = 3_600_000;
const SESSION = "00000001-1111-1111-1111-111111111111";
const HUB_PIDS = [4100, 4101];
const HUB_CREATED = "2026-12-03T09:00:30.000000Z";
const RELAY_PID = 5200;

let root = "";
let home = "";
let fs: FileSystem;

const slash = (path: string): string => toSlashPath(path);
const at = (...parts: string[]): string => join(home, ...parts);
const write = async (path: string, content: string): Promise<void> => {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, content);
};
const text = (path: string): Promise<string> => readFile(path, "utf8");
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

// The hub as the restore and the install see it: a service, processes that outlive the stop for a few polls, and the file they hold.
type Hub = {
	timeline: string[];
	running: boolean;
	// The hub's processes are alive: they hold a file in the old folder, so the rename of it fails.
	processAlive: boolean;
	// createdAt polls after the stop before the processes are gone.
	linger: number;
	// A holder that the stop does not release (any other program): the rename always fails.
	stuck: boolean;
	startFails: boolean;
	// Live terminal relays: pid -> creation time.
	relays: Map<number, string>;
};

const newHub = (): Hub => ({ timeline: [], running: true, processAlive: true, linger: 2, stuck: false, startFails: false, relays: new Map() });

// Wraps the real file system: the rename of the old folder fails while a holder lives, and the steps are logged.
const holdingFs = (real: FileSystem, hub: Hub): FileSystem => ({
	...real,
	rename: async (from, to) => {
		if (from.endsWith("/.agent-rig")) {
			if (hub.processAlive || hub.stuck || hub.relays.size > 0) { hub.timeline.push("rename-refused"); throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }); }
			hub.timeline.push("bridge-rename");
		}
		return real.rename(from, to);
	},
	linkDirectory: async (target, link) => { hub.timeline.push("bridge-link"); return real.linkDirectory(target, link); },
});

const hubPorts = (hub: Hub): Pick<RuntimePorts, "service"> & { process: Pick<RuntimePorts["process"], "createdAt" | "killTree"> } => ({
	service: {
		start: async () => { hub.timeline.push("hub-start"); if (hub.startFails) return err("Start-ScheduledTask failed"); hub.running = true; hub.processAlive = true; hub.linger = 2; return ok(undefined); },
		stop: async () => { hub.timeline.push("hub-stop"); hub.running = false; return ok(undefined); },
		isRunning: async () => ok(hub.running),
		restart: async () => ok(undefined),
	},
	process: {
		createdAt: async (pids) => {
			if (!hub.running && hub.processAlive) {
				hub.linger -= 1;
				if (hub.linger < 0) { hub.processAlive = false; hub.timeline.push("hub-gone"); }
			}
			const found: Record<string, string | null> = {};
			for (const pid of pids) found[String(pid)] = hub.relays.get(pid) ?? (HUB_PIDS.includes(pid) && hub.processAlive ? HUB_CREATED : null);
			return ok(found);
		},
		killTree: async (pid) => { hub.timeline.push(`kill:${pid}`); hub.processAlive = false; return ok(undefined); },
	},
});

// What the hub-pid query prints: one pid per line while the hub's processes live.
const hubQuery = (hub: Hub) => async (command: string, args: readonly string[]) =>
	command === "powershell.exe" && String(args.at(-1)).includes("Win32_Process") ? ok({ stdout: hub.processAlive ? `${HUB_PIDS.join("\r\n")}\r\n` : "", stderr: "", exitCode: 0 }) : null;

const seedOwner = async (options: { telegram?: boolean } = {}): Promise<void> => {
	const state = { mode: "dev", paths: { repo: slash(join(root, "checkout", "raf")), hub: slash(join(root, "raf-hub")) }, features: { telegram: options.telegram !== false }, records: {}, badPairs: [], pendingHubRestart: null };
	await write(at(".agent-rig", "state.json"), `${JSON.stringify(state, null, 2)}\n`);
	await write(at(".agent-rig", "events.jsonl"), '{"id":"e1"}\n');
	await write(at(".agent-rig", "sessions", `${SESSION}.json`), JSON.stringify({ session_id: SESSION, cwd: slash(join(root, "work")), transcript_path: slash(join(root, "transcripts", `${SESSION}.jsonl`)), config_dir: "", started_at: new Date(BOOT_ZERO - 5 * HOUR).toISOString() }));
	const started = BOOT_ZERO - 3 * HOUR;
	await write(at(".agent-rig", "sessions", SESSION, "processes", "101.json"), JSON.stringify({ pid: 101, pid_created: new Date(started - 1000).toISOString().replace("Z", "123Z"), started_at: new Date(started).toISOString() }));
	await write(join(root, "transcripts", `${SESSION}.jsonl`), "{}\n");
	await mkdir(join(root, "work"), { recursive: true });
	await mkdir(join(root, "raf-hub"), { recursive: true });
};

// The state `raf install` left when the rename failed: `~/.raf` is complete and has the note without a bridge, `~/.agent-rig` is still the folder in use.
const seedPending = async (options: { telegram?: boolean } = {}): Promise<void> => {
	await seedOwner(options);
	const moved = await moveDataHome(fs, slash(home), messages, () => "2026-12-03T00:00:00.000Z");
	if (!moved.ok) throw new Error(moved.error);
};

const layout = (): Promise<string> => detectLayout({ fs, home: slash(home), platform: "windows" });

// A relay's lock: `{ pid, generation, argv }` in `terminals/<id>.lock`, written after its process was created.
const seedRelayLock = async (session: string, pid: number, createdAt: string | null): Promise<void> => {
	await write(at(".agent-rig", "terminals", `${session}.lock`), JSON.stringify({ pid, generation: "g", argv: ["x", "y"] }));
	if (createdAt !== null) { const locked = new Date(new Date(createdAt).getTime() + 5000); await utimes(at(".agent-rig", "terminals", `${session}.lock`), locked, locked); }
};

// The restore's runtime: the station world (boot log, clock, process port) on the real home.
const restoreRuntime = async (world: StationWorld, hub: Hub): Promise<RuntimePorts> => {
	const files = holdingFs(fs, hub);
	const dataRoot = await resolveDataRoot(files, slash(home));
	const ports = hubPorts(hub);
	const query = hubQuery(hub);
	return {
		...world.runtime,
		fs: files,
		home: slash(home),
		dataRoot,
		platform: "windows",
		lock: { ...world.runtime.lock, fs: files, dataRoot },
		service: ports.service,
		process: { ...world.runtime.process, ...ports.process, run: async (command, args, options) => (await query(command, args)) ?? world.runtime.process.run(command, args, options) },
	};
};

const launcher = (hub: Hub) => (async (_runtime: unknown, session: { id: string }) => { hub.timeline.push(`launch:${session.id.slice(0, 8)}`); return apiOk({}); }) as Parameters<typeof restoreSessions>[2];
const events = async (): Promise<Array<{ type: string; level: string; text: string }>> =>
	(await text(at(".agent-rig", "events.jsonl")).catch(() => "")).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { type: string; level: string; text: string });

beforeEach(async () => {
	root = slash(await mkdtemp(join(tmpdir(), "raf-boot-bridge-")));
	home = join(root, "home");
	await mkdir(home, { recursive: true });
	fs = createFileSystem(messages);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("the boot step of the restore task", () => {
	test("a pending bridge: the hub is stopped, its processes exit, the bridge runs, the hub starts, and only then are sessions reopened", async () => {
		await seedPending();
		const hub = newHub();
		const world = createStationWorld();
		expect(await layout()).toBe("bridge-pending");

		const result = await restoreSessions(await restoreRuntime(world, hub), { dryRun: false, force: false }, launcher(hub));

		expect(result).toMatchObject({ ok: true, value: { status: "done", bridge: "bridged", restored: [SESSION] } });
		expect(hub.timeline).toEqual(["hub-stop", "hub-gone", "bridge-rename", "bridge-link", "hub-start", "launch:00000001"]);
		expect(await layout()).toBe("bridged");
		expect(await exists(at(".agent-rig.pre-raf"))).toBe(true);
		expect((await events()).filter((event) => event.type === "migration-bridged")).toEqual([expect.objectContaining({ level: "info", text: expect.stringContaining("finished at boot") })]);
	});

	test("a hub process that outlives the wait is killed by its pid and the bridge goes on", async () => {
		await seedPending();
		const hub = newHub();
		hub.linger = 1_000_000;
		const world = createStationWorld();

		const result = await restoreSessions(await restoreRuntime(world, hub), { dryRun: false, force: false }, launcher(hub));

		expect(result).toMatchObject({ ok: true, value: { bridge: "bridged" } });
		expect(hub.timeline.slice(0, 4)).toEqual(["hub-stop", `kill:${HUB_PIDS[0]}`, `kill:${HUB_PIDS[1]}`, "bridge-rename"]);
		// 60 polls of half a second: the wait is bounded and runs on the injected clock, not the wall clock.
		expect(world.harness.sleeps.filter((ms) => ms === 500).length).toBeGreaterThanOrEqual(60);
	});

	test("a bridge that still fails starts the hub anyway, reports one event, and the restore goes on", async () => {
		await seedPending();
		const hub = newHub();
		hub.stuck = true;
		const world = createStationWorld();

		const result = await restoreSessions(await restoreRuntime(world, hub), { dryRun: false, force: false }, launcher(hub));

		expect(result).toMatchObject({ ok: true, value: { status: "done", bridge: "pending", restored: [SESSION] } });
		// Two attempts, each with its own stop; the hub is started once at the end, before the first launch.
		expect(hub.timeline.filter((step) => step === "hub-stop")).toHaveLength(2);
		expect(hub.timeline.slice(-2)).toEqual(["hub-start", "launch:00000001"]);
		expect(hub.running).toBe(true);
		expect(await layout()).toBe("bridge-pending");
		const pending = (await events()).filter((event) => event.type === "migration-bridge-pending");
		expect(pending).toHaveLength(1);
		expect(pending[0]).toMatchObject({ level: "warn" });
		expect(pending[0]?.text).toContain("Migration bridge still pending");
		expect(pending[0]?.text).toContain("EBUSY");
	});

	test("a hub that does not start again is named in the same event and never stops the restore", async () => {
		await seedPending();
		const hub = newHub();
		hub.startFails = true;
		const world = createStationWorld();

		const result = await restoreSessions(await restoreRuntime(world, hub), { dryRun: false, force: false }, launcher(hub));

		expect(result).toMatchObject({ ok: true, value: { bridge: "bridged", restored: [SESSION] } });
		const reported = (await events()).filter((event) => event.type === "migration-bridged");
		expect(reported).toHaveLength(1);
		expect(reported[0]).toMatchObject({ level: "warn" });
		expect(reported[0]?.text).toContain("did not start again");
	});

	test("with no pending bridge the hub is not touched", async () => {
		await seedPending();
		const first = newHub();
		await restoreSessions(await restoreRuntime(createStationWorld(), first), { dryRun: false, force: false }, launcher(first));
		expect(await layout()).toBe("bridged");

		const hub = newHub();
		const result = await restoreSessions(await restoreRuntime(createStationWorld(), hub), { dryRun: false, force: true }, launcher(hub));

		expect(result).toMatchObject({ ok: true, value: { bridge: "none" } });
		expect(hub.timeline.filter((step) => step === "hub-stop" || step === "hub-start")).toEqual([]);
	});

	test("a fresh machine and a dry run do not touch the hub either", async () => {
		await seedOwner();
		const hub = newHub();
		const fresh = await restoreSessions(await restoreRuntime(createStationWorld(), hub), { dryRun: false, force: false }, launcher(hub));
		expect(fresh).toMatchObject({ ok: true, value: { bridge: "none" } });

		await rm(at(".agent-rig"), { recursive: true });
		await seedPending();
		const dry = await restoreSessions(await restoreRuntime(createStationWorld(), hub), { dryRun: true, force: false }, launcher(hub));
		expect(dry).toMatchObject({ ok: true, value: { status: "dry-run", bridge: "none" } });
		expect(hub.timeline.filter((step) => step === "hub-stop" || step === "hub-start")).toEqual([]);
		expect(await layout()).toBe("bridge-pending");
	});

	test("without the telegram feature the hub is left alone and the bridge is tried once", async () => {
		await seedPending({ telegram: false });
		const hub = newHub();
		hub.processAlive = false;

		const result = await restoreSessions(await restoreRuntime(createStationWorld(), hub), { dryRun: false, force: false }, launcher(hub));

		expect(result).toMatchObject({ ok: true, value: { bridge: "bridged" } });
		expect(hub.timeline).toEqual(["bridge-rename", "bridge-link", "launch:00000001"]);
	});

	test("the bridge step needs the hub stopped: with the stop skipped the same rename fails (mutation check of the fake)", async () => {
		await seedPending();
		const hub = newHub();
		const runtime = await restoreRuntime(createStationWorld(), hub);

		const skipped = await completeBridge(runtime, migrationPorts(runtime), false, () => undefined);

		expect(skipped).toMatchObject({ ok: true, value: { status: "pending" } });
		expect(hub.timeline).not.toContain("hub-stop");
		expect(await layout()).toBe("bridge-pending");

		const stopped = await assistedBridge(runtime, migrationPorts(runtime), false, () => undefined);

		expect(stopped).toMatchObject({ ok: true, value: { outcome: { status: "bridged" }, hub: "started" } });
		expect(hub.timeline).toContain("hub-stop");
	});
});

describe("sessions that hold files in the old folder", () => {
	test("a live relay is named, nothing is stopped, and the restore goes on", async () => {
		await seedPending();
		const hub = newHub();
		hub.relays.set(RELAY_PID, "2026-12-03T08:00:00.000000Z");
		await seedRelayLock("s-live", RELAY_PID, "2026-12-03T08:00:00.000Z");
		const world = createStationWorld();

		const result = await restoreSessions(await restoreRuntime(world, hub), { dryRun: false, force: false }, launcher(hub));

		expect(result).toMatchObject({ ok: true, value: { bridge: "pending", restored: [SESSION] } });
		expect(hub.timeline).toEqual(["launch:00000001"]);
		const pending = (await events()).filter((event) => event.type === "migration-bridge-pending");
		expect(pending).toHaveLength(1);
		expect(pending[0]?.text).toContain("s-live");
		expect(pending[0]?.text).toContain(`pid ${RELAY_PID}`);
	});

	test("a lock whose process is gone, or whose pid now belongs to a newer process, holds nothing", async () => {
		await seedPending();
		const hub = newHub();
		await seedRelayLock("s-dead", 5300, "2026-12-03T08:00:00.000Z");
		await seedRelayLock("s-reused", RELAY_PID, "2026-12-03T08:00:00.000Z");
		// The pid of the second lock is alive, but created long after the lock was written.
		hub.relays.set(RELAY_PID, "2026-12-03T09:30:00.000000Z");
		const runtime = await restoreRuntime(createStationWorld(), hub);

		expect(await liveRelayHolders(runtime)).toEqual([]);
	});
});

// ---- raf install, rerun ---------------------------------------------------------------------------------------------

const installRuntime = async (hub: Hub): Promise<RuntimePorts> => {
	const harness = createMemoryRuntime("windows");
	const files = holdingFs(fs, hub);
	const dataRoot = await resolveDataRoot(files, slash(home));
	const repo = slash(join(root, "checkout", "raf"));
	const ports = hubPorts(hub);
	const query = hubQuery(hub);
	return {
		...harness.runtime,
		fs: files,
		assetFs: createNodeAssetFileSystem(messages),
		home: slash(home),
		dataRoot,
		currentDirectory: repo,
		resolvePath: (...parts) => slash(join(...parts)),
		lock: { ...harness.runtime.lock, fs: files, dataRoot },
		service: ports.service,
		process: {
			...harness.runtime.process,
			...ports.process,
			run: async (command, args, options) => {
				const queried = await query(command, args);
				if (queried !== null) return queried;
				return command === "git" && args.includes("--show-toplevel") ? ok({ stdout: `${repo}\n`, stderr: "", exitCode: 0 }) : harness.runtime.process.run(command, args, options);
			},
		},
		writeExecutable: async (path, content) => { const written = await atomicWrite(files, path, content, messages); return written.ok ? ok(undefined) : written; },
	};
};

const seedRepo = async (): Promise<void> => {
	const repo = join(root, "checkout", "raf");
	await write(join(repo, "base", "feature.json"), JSON.stringify(baseManifest()));
	await mkdir(join(repo, "features"), { recursive: true });
};

const installAgain = async (hub: Hub): Promise<{ code: number; value: Record<string, unknown> }> => {
	const lines: string[] = [];
	const code = await runCli(["install", "--dev"], (line) => lines.push(line), await installRuntime(hub), undefined, () => undefined);
	return { code, value: JSON.parse(lines[0] ?? "null") as Record<string, unknown> };
};
const dataHomeOf = (value: Record<string, unknown>): Record<string, unknown> => value.dataHome as Record<string, unknown>;

describe("raf install, rerun, with the hub holding the old folder", () => {
	test("the hub is stopped, the bridge is made, the hub is started again", async () => {
		await seedPending();
		await seedRepo();
		const hub = newHub();

		const rerun = await installAgain(hub);

		expect(rerun.code).toBe(0);
		expect(dataHomeOf(rerun.value)).toMatchObject({ bridge: "bridged" });
		const steps = hub.timeline.filter((step) => step !== "hub-gone");
		expect(steps.indexOf("rename-refused")).toBeLessThan(steps.indexOf("hub-stop"));
		expect(steps.indexOf("hub-stop")).toBeLessThan(steps.indexOf("bridge-rename"));
		expect(steps.indexOf("bridge-rename")).toBeLessThan(steps.indexOf("hub-start"));
		expect(hub.running).toBe(true);
		expect(await layout()).toBe("bridged");
	});

	test("a live relay is listed in the answer and the hub is not stopped", async () => {
		await seedPending();
		await seedRepo();
		const hub = newHub();
		hub.relays.set(RELAY_PID, "2026-12-03T08:00:00.000000Z");
		await seedRelayLock("s-live", RELAY_PID, "2026-12-03T08:00:00.000Z");

		const rerun = await installAgain(hub);

		expect(rerun.code).toBe(0);
		expect(dataHomeOf(rerun.value)).toMatchObject({ bridge: "pending" });
		expect(String(dataHomeOf(rerun.value).pendingReason)).toContain("s-live");
		expect(hub.timeline).not.toContain("hub-stop");
		expect(await layout()).toBe("bridge-pending");
	});
});
