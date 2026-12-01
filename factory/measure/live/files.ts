// The few file writes of the live driver. A result or a budget is written by deploy/owned-write.ts `writeFileAtomic`: a temporary file
// in the same folder, renamed over the target, so a reader (or a crash) sees the old file or the whole new one, never a torn one;
// when the write or the rename fails, the temporary file is removed by its recorded identity (nothing in this package deletes by
// path; deploy/owned.ts is the only place that removes). Lines of a log are appended one per call.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../../deploy/owned-write.ts";

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
	mkdirSync(dirname(path), { recursive: true });
	await writeFileAtomic(path, `${JSON.stringify(value, null, "\t")}\n`);
}

export function appendLine(path: string, line: string): void {
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${line}\n`, "utf8");
}

export function appendJsonLine(path: string, value: unknown): void {
	appendLine(path, JSON.stringify(value));
}
