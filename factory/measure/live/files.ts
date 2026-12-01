// The few file writes of the live driver, all synchronous on purpose: a harness that runs once has nothing to gain from async
// writes, and a synchronous write leaves no half-done work for a virtual-clock test to race against.
// A result or a budget is written to a temporary file in the same folder and renamed over the target, so a reader (or a crash)
// sees the old file or the whole new one, never a torn one. Lines of a log are appended one per call.
import { appendFileSync, lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Nothing in this package deletes by path (deploy/owned.ts is the only place that removes, by recorded identity), so a write that
// is bound to fail is refused before the temporary file exists: a target that is a directory (the one rename failure that can be
// told in advance). A write that fails some other way (a full disk, a locked target) leaves its temporary file; the name is fixed
// per process and target, so the next write of the same target reuses it (writeFileSync truncates), and a reader never takes it
// for the result.
export function writeJsonAtomic(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${path} is a directory, not a result file`);
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(value, null, "\t")}\n`, "utf8");
	renameSync(temporary, path);
}

export function appendLine(path: string, line: string): void {
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${line}\n`, "utf8");
}

export function appendJsonLine(path: string, value: unknown): void {
	appendLine(path, JSON.stringify(value));
}
