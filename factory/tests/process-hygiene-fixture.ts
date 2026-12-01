// Run as a child by hidden-process.test.ts: a process that starts long-living children through the hidden-spawn helper and then
// either ends (leaving them) or stays until the run guard aborts it.
import { beginGuardedRun, spawnHidden } from "../process-hygiene/hidden-process.ts";

const [, , mode, countText, ledgerPath] = process.argv;
const count = Number(countText ?? "1");
const STAY_ALIVE_SOURCE = "setInterval(() => undefined, 1 << 30)";
const GUARD_INTERVAL_MS = 200;

// A bound of 1 live process with three children: the guard must abort this run and close the children.
if (mode === "abort" && ledgerPath !== undefined) beginGuardedRun(ledgerPath, { maxNewConsoleWindows: 3, maxLiveStarted: 1 }, async () => undefined, GUARD_INTERVAL_MS);

const children = Array.from({ length: count }, () => spawnHidden(process.execPath, ["-e", STAY_ALIVE_SOURCE], { stdio: "ignore" }));
process.stdout.write(`${JSON.stringify(children.map((child) => child.pid))}\n`);

if (mode === "abort") setInterval(() => undefined, 1 << 30);
else process.exit(0);
