// Run as a child by hidden-process.test.ts: a process that starts long-living children through the hidden-spawn helper and then
// either ends (leaving them) or stays until the run guard aborts it.
import { beginGuardedRun, spawnHidden, spawnSurvivor } from "../process-hygiene/hidden-process.ts";
import { writeSync } from "node:fs";

const [, , mode, countText, ledgerPath] = process.argv;
const count = Number(countText ?? "1");
const STAY_ALIVE_SOURCE = "setInterval(() => undefined, 1 << 30)";
const GUARD_INTERVAL_MS = 200;

// A bound of 1 live process with three children: the guard must abort this run and close the children.
if (mode === "abort" && ledgerPath !== undefined) beginGuardedRun(ledgerPath, { maxNewConsoleWindows: 3, maxLiveStarted: 1 }, async () => undefined, GUARD_INTERVAL_MS);

// Like tests/helpers.ts: the exit handler that leaves a survivor behind is registered BEFORE the first recorded start, so the
// exit sweep (armed by that start) runs after it. Prints the survivor first, then the recorded child.
const SURVIVE_SOURCE = "setInterval(() => undefined, 1 << 30)";
let survivor: number | undefined;
let ordinary: number | undefined;
if (mode === "survive") {
	process.once("exit", () => {
		survivor = spawnSurvivor(process.execPath, ["-e", SURVIVE_SOURCE], { detached: true, stdio: "ignore" }).pid;
		writeSync(1, `${JSON.stringify([survivor, ordinary])}\n`);
	});
	ordinary = spawnHidden(process.execPath, ["-e", STAY_ALIVE_SOURCE], { stdio: "ignore" }).pid;
	process.exit(0);
}

const children = Array.from({ length: count }, () => spawnHidden(process.execPath, ["-e", STAY_ALIVE_SOURCE], { stdio: "ignore" }));
process.stdout.write(`${JSON.stringify(children.map((child) => child.pid))}\n`);

if (mode === "abort") setInterval(() => undefined, 1 << 30);
else process.exit(0);
