// Started detached by a test process that ends (or is told to end) while its stacks still exist (helpers.ts,
// leaveReaperBehind). It waits until that process is gone, then runs the same sweep that every run starts with: the
// stacks of the gone process now have a dead owner, so they and their secrets directories are removed through
// removeOwned and OwnedDir like any other dead owner's. No removal code of its own.
//
// Usage: node tests/reap-after-exit.ts <pid of the ending process>
import { sweepStale } from "./dead-owners.ts";

const WAIT_STEP_MS = 100;
// The ending process only has to run its exit handlers; a process that is still alive after this long is not ending
// (the sweep would keep its stack anyway, it is alive).
const WAIT_MAX_MS = 30_000;

const gone = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
};

const parent = Number(process.argv[2]);
if (!Number.isInteger(parent) || parent <= 0) throw new Error(`usage: reap-after-exit.ts <pid>, got ${process.argv[2]}`);
const deadline = Date.now() + WAIT_MAX_MS;
while (!gone(parent) && Date.now() < deadline) await new Promise((resolvePromise) => setTimeout(resolvePromise, WAIT_STEP_MS));
// A sweep fails when docker answers an error (a listing under load, a removal that another process raced): the next try
// sees the rest. After the last try the stack is still labelled with a dead owner, so the next run's sweep removes it.
const TRIES = 3;
const RETRY_MS = 1_000;
for (let attempt = 1; attempt <= TRIES; attempt += 1) {
	try {
		console.log(JSON.stringify(await sweepStale()));
		break;
	} catch (error) {
		console.error(`sweep ${attempt} of ${TRIES}: ${error instanceof Error ? error.message : String(error)}`);
		if (attempt === TRIES) process.exitCode = 1;
		else await new Promise((resolvePromise) => setTimeout(resolvePromise, RETRY_MS));
	}
}
