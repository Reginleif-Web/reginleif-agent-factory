import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
	createGuard,
	evaluateGuard,
	liveStarted,
	spawnHidden,
	START_TOLERANCE_MS,
	sweepLedger,
	withHiddenWindow,
	type GuardLimits,
	type GuardViolation,
	type LedgerEntry,
	type ProcessRow,
} from "../process-hygiene/hidden-process.ts";
import { OwnedDir } from "../deploy/owned.ts";

const FIXTURE = fileURLToPath(new URL("./process-hygiene-fixture.ts", import.meta.url));
const T0 = 1_000_000;
const LIMITS: GuardLimits = { maxNewConsoleWindows: 3, maxLiveStarted: 2 };
const DEAD_WAIT_MS = 15_000;
const POLL_MS = 50;

const row = (pid: number, parentPid: number, createdMs: number, name = "node.exe", commandLine = `${name} ${pid}`): ProcessRow => ({ pid, parentPid, createdMs, name, commandLine });
const entry = (pid: number, startedAtMs: number, owner = 1): LedgerEntry => ({ pid, startedAtMs, owner, command: `cmd ${pid}` });

const directories: OwnedDir[] = [];
const tracked: number[] = [];
afterEach(async () => {
	for (const pid of tracked.splice(0)) { try { process.kill(pid); } catch { /* Already gone. */ } }
	for (const directory of directories.splice(0)) { await directory.adoptChildren(); await directory.remove(); }
});
const makeDirectory = async (): Promise<OwnedDir> => {
	const directory = await OwnedDir.make(tmpdir(), "hidden-process-test-");
	directories.push(directory);
	return directory;
};
const makeLedger = async (entries: readonly LedgerEntry[]): Promise<string> => {
	const path = join((await makeDirectory()).path, "ledger.jsonl");
	writeFileSync(path, entries.map((value) => `${JSON.stringify(value)}\n`).join(""));
	return path;
};

describe("withHiddenWindow", () => {
	test("forces windowsHide into every call shape, over a caller's false", () => {
		assert.deepEqual(withHiddenWindow(["git"]), ["git", { windowsHide: true }]);
		assert.deepEqual(withHiddenWindow(["git", ["status"]]), ["git", ["status"], { windowsHide: true }]);
		assert.deepEqual(withHiddenWindow(["git", ["status"], { cwd: "x", windowsHide: false }]), ["git", ["status"], { cwd: "x", windowsHide: true }]);
		assert.deepEqual(withHiddenWindow(["git", { cwd: "x" }]), ["git", { cwd: "x", windowsHide: true }]);
		const callback = (): void => undefined;
		assert.deepEqual(withHiddenWindow(["git", ["status"], callback]), ["git", ["status"], { windowsHide: true }, callback]);
		assert.deepEqual(withHiddenWindow(["git", ["status"], { timeout: 1 }, callback]), ["git", ["status"], { timeout: 1, windowsHide: true }, callback]);
	});
});

describe("sweepLedger", async () => {
	test("closes a recorded process that is still alive, with its descendants, children first", async () => {
		const path = await makeLedger([entry(100, T0)]);
		const table = [row(100, 1, T0 - 5), row(101, 100, T0 + 10), row(102, 101, T0 + 20), row(200, 1, T0 - 99)];
		const killed: number[] = [];
		const result = sweepLedger(path, {}, { table: () => table, kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, [102, 101, 100]);
		assert.deepEqual(result, killed);
	});

	test("never closes a pid the system reused for a newer process, nor what hangs below it", async () => {
		const path = await makeLedger([entry(100, T0)]);
		const reused = [row(100, 1, T0 + START_TOLERANCE_MS + 1), row(101, 100, T0 + START_TOLERANCE_MS + 50)];
		const killed: number[] = [];
		sweepLedger(path, {}, { table: () => reused, kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, []);
	});

	test("a process created within the clock tolerance after the recorded start is still the recorded one", async () => {
		const path = await makeLedger([entry(100, T0)]);
		const killed: number[] = [];
		sweepLedger(path, {}, { table: () => [row(100, 1, T0 + START_TOLERANCE_MS)], kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, [100]);
	});

	test("a child whose parent pid was reused (the child is older than the parent) is not followed", async () => {
		const path = await makeLedger([entry(100, T0)]);
		const killed: number[] = [];
		sweepLedger(path, {}, { table: () => [row(100, 1, T0 - 5), row(300, 100, T0 - 500)], kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, [100]);
	});

	// The class: a process that is not in the ledger got a freed pid and was closed by a sweep (measured: a bystander that
	// lived 3 to 19 s was closed with exit code 1 at the end of the process that had recorded a short child under that pid).
	test("a process that took a recorded pid right after it was freed is not closed while the owner lives: it is not the owner's child", async () => {
		const path = await makeLedger([entry(100, T0, 7)]);
		const killed: number[] = [];
		const table = [row(7, 1, T0 - 1000), row(100, 55, T0 + 10), row(101, 100, T0 + 20)];
		sweepLedger(path, { owner: 7 }, { table: () => table, kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, []);
	});

	test("the owner's own child under the recorded pid is closed, with what hangs below it", async () => {
		const path = await makeLedger([entry(100, T0, 7)]);
		const killed: number[] = [];
		const table = [row(7, 1, T0 - 1000), row(100, 7, T0 - 2), row(101, 100, T0 + 20)];
		sweepLedger(path, { owner: 7 }, { table: () => table, kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, [101, 100]);
	});

	test("once the owner is gone its child has another parent, so the creation time alone identifies it", async () => {
		const path = await makeLedger([entry(100, T0, 7)]);
		const killed: number[] = [];
		sweepLedger(path, {}, { table: () => [row(100, 1, T0 - 2)], kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, [100]);
		const reusedOwner = [row(7, 1, T0 + 5000), row(100, 55, T0 - 2)];
		const killedWithReusedOwner: number[] = [];
		sweepLedger(path, {}, { table: () => reusedOwner, kill: (pid) => killedWithReusedOwner.push(pid) });
		assert.deepEqual(killedWithReusedOwner, [100], "a newer process under the owner's pid is not the owner");
	});

	// Windows hands a freed pid out again within 1.6 s at the soonest (measured, see START_TOLERANCE_MS): the margin is far below it.
	test("on Windows the margin after the recorded start is far below the soonest measured pid reuse, also for the owner's child", { skip: process.platform !== "win32" }, async () => {
		assert.ok(START_TOLERANCE_MS <= 100, `margin ${START_TOLERANCE_MS} ms`);
		const path = await makeLedger([entry(100, T0, 7)]);
		const killed: number[] = [];
		sweepLedger(path, { owner: 7 }, { table: () => [row(7, 1, T0 - 1000), row(100, 7, T0 + 1500)], kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, []);
	});

	test("with an owner it closes only that owner's entries; without one it closes all", async () => {
		const path = await makeLedger([entry(100, T0, 7), entry(200, T0, 8)]);
		const table = [row(100, 1, T0), row(200, 1, T0)];
		const killed: number[] = [];
		sweepLedger(path, { owner: 7 }, { table: () => table, kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, [100]);
		sweepLedger(path, {}, { table: () => table, kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed.sort(), [100, 100, 200]);
	});

	test("never closes the sweeping process or its ancestors, and reads the table only when the ledger has entries", async () => {
		const path = await makeLedger([entry(process.pid, T0), entry(1, T0)]);
		const table = [row(1, 0, T0 - 10), row(process.pid, 1, T0 - 5)];
		const killed: number[] = [];
		sweepLedger(path, {}, { table: () => table, kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, []);
		let reads = 0;
		sweepLedger(await makeLedger([]), {}, { table: () => { reads += 1; return []; }, kill: () => undefined });
		assert.equal(reads, 0);
	});

	test("a torn last line in the ledger is ignored", async () => {
		const path = await makeLedger([entry(100, T0)]);
		appendFileSync(path, "{\"pid\":101,\"start");
		const killed: number[] = [];
		sweepLedger(path, {}, { table: () => [row(100, 1, T0), row(101, 1, T0)], kill: (pid) => killed.push(pid) });
		assert.deepEqual(killed, [100]);
	});
});

describe("evaluateGuard", () => {
	const window = (pid: number, createdMs: number, extra = "-Embedding"): ProcessRow => row(pid, 900, createdMs, "OpenConsole.exe", `"C:\\Terminal\\OpenConsole.exe" ${extra} ${pid}`);

	test("aborts above the window bound and names the newest command line; at the bound it does not", () => {
		const atBound = [window(1, T0 + 1), window(2, T0 + 2), window(3, T0 + 3)];
		assert.equal(evaluateGuard(atBound, [], T0, LIMITS), null);
		const above = [...atBound, window(4, T0 + 4)];
		const violation = evaluateGuard(above, [], T0, LIMITS);
		assert.equal(violation?.kind, "windows");
		assert.equal(violation?.count, 4);
		assert.equal(violation?.newest?.pid, 4);
		assert.match(violation?.report ?? "", /OpenConsole\.exe" -Embedding 4/u);
	});

	test("counts only -Embedding hosts created since the run began", () => {
		const rows = [window(1, T0 - 1), window(2, T0 - 2), window(3, T0 - 3), window(4, T0 - 4), window(5, T0 + 5, "--headless"), window(6, T0 + 6, "--headless"), window(7, T0 + 7, "--headless"), window(8, T0 + 8, "--headless")];
		assert.equal(evaluateGuard(rows, [], T0, LIMITS), null);
	});

	test("aborts when more processes of the run are alive than the bound, descendants included, console hosts left out", () => {
		const entries = [entry(10, T0), entry(11, T0)];
		const rows = [row(10, 1, T0), row(11, 1, T0), row(12, 11, T0 + 1), row(13, 12, T0 + 2), row(20, 10, T0 + 1, "conhost.exe"), row(21, 10, T0 + 1, "conhost.exe")];
		const violation = evaluateGuard(rows, entries, T0, LIMITS, []);
		assert.equal(violation?.kind, "live-processes");
		assert.equal(violation?.count, 4);
		assert.equal(violation?.newest?.pid, 13);
		assert.equal(evaluateGuard(rows, entries, T0, { ...LIMITS, maxLiveStarted: 4 }, []), null);
	});

	test("the subtree of the guard's own process counts as the run's", () => {
		const rows = [row(1, 0, T0 - 9), row(2, 1, T0 - 8), row(3, 2, T0 - 7), row(4, 2, T0 - 6), row(5, 2, T0 - 5), row(6, 99, T0)];
		const violation = evaluateGuard(rows, [], T0, LIMITS, [2]);
		assert.equal(violation?.kind, "live-processes");
		assert.equal(violation?.count, 3);
	});

	test("aborts on console hosts created by the run's processes, not on hosts of other sessions", () => {
		const entries = [entry(10, T0)];
		const ours = Array.from({ length: 6 }, (_, index) => row(500 + index, 10, T0 + index, "conhost.exe"));
		const theirs = Array.from({ length: 20 }, (_, index) => row(600 + index, 77, T0 + index, "conhost.exe"));
		assert.equal(evaluateGuard([row(10, 1, T0), ...theirs], entries, T0, LIMITS, []), null);
		const violation = evaluateGuard([row(10, 1, T0), ...ours], entries, T0, LIMITS, []);
		assert.equal(violation?.kind, "console-hosts");
		assert.equal(violation?.bound, LIMITS.maxLiveStarted + LIMITS.maxNewConsoleWindows);
	});

	test("a reused pid in the ledger is not counted as the run's process", () => {
		const entries = [entry(10, T0), entry(11, T0), entry(12, T0)];
		const rows = [row(10, 1, T0 + 5000), row(11, 1, T0 + 5000), row(12, 1, T0 + 5000)];
		assert.equal(evaluateGuard(rows, entries, T0, { ...LIMITS, maxLiveStarted: 0 }, []), null);
	});
});

describe("createGuard", () => {
	// A scheduled check reads the process table asynchronously (createGuard.check), so its verdict lands after the tick returns:
	// the test lets the pending read finish (`settled`) before it looks.
	test("checks on the schedule, reports the first violation once, then stops", async () => {
		const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
		let now = T0;
		let rows: ProcessRow[] = [];
		const seen: GuardViolation[] = [];
		let tick: () => void = () => undefined;
		let cancelled = false;
		const guard = createGuard({ table: () => rows, ledger: () => [], now: () => now, onViolation: (violation) => seen.push(violation) }, LIMITS, 5000, (run, ms) => {
			assert.equal(ms, 5000);
			tick = run;
			return () => { cancelled = true; };
		});
		guard.start();
		now += 5000;
		tick();
		await settled();
		assert.equal(seen.length, 0);
		rows = Array.from({ length: 5 }, (_, index) => row(10 + index, 900, T0 + 1 + index, "OpenConsole.exe", "OpenConsole.exe -Embedding"));
		tick();
		await settled();
		tick();
		await settled();
		assert.equal(seen.length, 1);
		assert.equal(seen[0]?.kind, "windows");
		assert.equal(cancelled, true);
	});

	test("liveStarted lists parents before children", () => {
		const ordered = liveStarted([entry(1, T0)], [row(1, 0, T0), row(2, 1, T0 + 1), row(3, 2, T0 + 2)]).map((value) => value.pid);
		assert.deepEqual(ordered, [1, 2, 3]);
	});
});

const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const untilDead = async (pids: readonly number[]): Promise<number[]> => {
	const deadline = Date.now() + DEAD_WAIT_MS;
	let alive = pids.filter(isAlive);
	while (alive.length > 0 && Date.now() < deadline) {
		await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
		alive = pids.filter(isAlive);
	}
	return alive;
};
const runFixture = (mode: string, count: number, ledgerPath: string): Promise<{ pids: number[]; code: number | null }> => new Promise((resolve, reject) => {
	const child = spawnHidden(process.execPath, [FIXTURE, mode, String(count), ledgerPath], { env: { ...process.env, RIG_PROCESS_LEDGER: ledgerPath }, stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	let err = "";
	child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
	child.stderr?.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
	child.once("error", reject);
	child.once("close", (code) => {
		const pids: unknown = JSON.parse(out.trim().split("\n")[0] ?? "[]");
		if (!Array.isArray(pids)) { reject(new Error(`no pids from the fixture: ${out} ${err}`)); return; }
		tracked.push(...pids.map(Number));
		resolve({ pids: pids.map(Number), code });
	});
});

describe("real processes", () => {
	test("a test file process that leaves a child alive has it closed when the file's process ends", async () => {
		const directory = await makeDirectory();
		const { pids, code } = await runFixture("leak", 2, join(directory.path, "ledger.jsonl"));
		assert.equal(code, 0);
		assert.equal(pids.length, 2);
		assert.deepEqual(await untilDead(pids), []);
	});

	test("a survivor (a reaper left behind by an exit handler) is not closed by the exit sweep that closes the recorded children", async () => {
		const directory = await makeDirectory();
		const ledger = join(directory.path, "ledger.jsonl");
		const { pids, code } = await runFixture("survive", 0, ledger);
		const [survivor, ordinary] = pids as [number, number];
		assert.equal(code, 0);
		assert.deepEqual(await untilDead([ordinary]), [], "the recorded child is closed");
		// The exit sweep has run (the recorded child is gone); a survivor it would close is closed by now as well.
		assert.equal(isAlive(survivor), true, "the survivor is still alive");
		assert.equal(readFileSync(ledger, "utf8").includes(`"pid":${survivor},`), false, "the survivor is not in the ledger");
	});

	test("an aborted run closes the processes it started and exits non-zero", async () => {
		const directory = await makeDirectory();
		const { pids, code } = await runFixture("abort", 3, join(directory.path, "ledger.jsonl"));
		assert.equal(code, 1);
		assert.deepEqual(await untilDead(pids), []);
	});
});
