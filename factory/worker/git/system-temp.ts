// A worktree an agent works in must never be under a system temp root. Factory agents are ordinary Rig sessions and load the
// owner's global hooks by design (architecture.md "Factory sessions"); one of those hooks (system-temp-guard) refuses every write
// under the system temp folder, so an agent in such a worktree can write nothing. One shared check, used by the worker at start
// and by PrepareWorkspace; the live measurement harness takes its root from its own work folder and calls it too.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export class SystemTempRootError extends Error {
	readonly code = "SystemTempRoot";
	readonly candidate: string;
	readonly resolved: string;
	readonly tempRoot: string;
	constructor(candidate: string, resolved: string, tempRoot: string, what: string) {
		super(`${what} ${candidate} (resolves to ${resolved}) is under the system temp folder ${tempRoot}: the owner's global hooks refuse every write there, so an agent could write nothing in it; choose a folder outside every system temp root`);
		this.name = "SystemTempRootError";
		this.candidate = candidate;
		this.resolved = resolved;
		this.tempRoot = tempRoot;
	}
}

/** The system temp roots of this process: TEMP, TMP, TMPDIR, `%LOCALAPPDATA%\Temp` (Windows) and the OS temp directory. */
export function systemTempRoots(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
	const found = [env.TEMP, env.TMP, env.TMPDIR, env.LOCALAPPDATA === undefined ? undefined : path.join(env.LOCALAPPDATA, "Temp"), os.tmpdir()];
	return [...new Set(found.filter((value): value is string => value !== undefined && value !== "" && path.isAbsolute(value)))];
}

/** realpath of the deepest existing ancestor plus the rest, so a folder that does not exist yet is judged by where it will be. */
function resolveReal(target: string): string {
	let current = path.resolve(target);
	const rest: string[] = [];
	for (;;) {
		try {
			return path.join(fs.realpathSync.native(current), ...rest.reverse());
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return path.resolve(target);
			rest.push(path.basename(current));
			current = parent;
		}
	}
}

const fold = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);

/** Throws SystemTempRootError when `candidate` resolves (realpath, case folded on Windows) under any of `roots`. */
export function assertNotUnderSystemTemp(candidate: string, what: string, roots: readonly string[] = systemTempRoots()): void {
	const resolved = resolveReal(candidate);
	for (const root of roots) {
		const real = resolveReal(root);
		const relative = path.relative(fold(real), fold(resolved));
		if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) throw new SystemTempRootError(candidate, resolved, real, what);
	}
}
