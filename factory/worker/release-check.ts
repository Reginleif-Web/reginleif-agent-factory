// The worker repeats the release check of `raf factory install` at its start (security.md T15; src/factory-release.ts,
// `verifyRelease`): every file of the release folder must be what its manifest says, nothing may be added under `factory/`,
// and the installed dependencies must be complete. A release that was changed after its install is never run.
import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const NODE_MODULES_MARKER = "factory/node_modules/.package-lock.json";
const EXECUTABLE_SUFFIX = "+x";

const isDir = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "EISDIR";

async function listFiles(root: string, skip: ReadonlySet<string>): Promise<string[]> {
	const found: string[] = [];
	const walk = async (directory: string, prefix: string): Promise<void> => {
		let entries;
		try {
			entries = await readdir(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (skip.has(entry.name)) continue;
			const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			if (entry.isDirectory()) await walk(join(directory, entry.name), relative);
			else found.push(relative);
		}
	};
	await walk(root, "");
	return found.sort();
}

/** Every difference between the release folder and its manifest, as single tokens; empty means intact. */
export async function verifyRelease(releaseDir: string): Promise<string[]> {
	let manifest: { commit?: unknown; files?: unknown };
	try {
		manifest = JSON.parse(await readFile(join(releaseDir, "manifest.json"), "utf8")) as typeof manifest;
	} catch {
		return ["manifest:missing"];
	}
	if (typeof manifest.commit !== "string" || typeof manifest.files !== "object" || manifest.files === null) return ["manifest:invalid"];
	const files = manifest.files as Record<string, string>;
	const found: string[] = [];
	if (!releaseDir.replace(/\\/gu, "/").replace(/\/+$/u, "").endsWith(`/${manifest.commit}`)) found.push("manifest:commit");
	for (const [relative, expected] of Object.entries(files)) {
		const path = join(releaseDir, relative);
		let bytes: Buffer;
		try {
			bytes = await readFile(path);
		} catch (error) {
			found.push(isDir(error) ? `changed:${relative}` : `missing:${relative}`);
			continue;
		}
		const wantsExecutable = expected.endsWith(EXECUTABLE_SUFFIX);
		const hash = createHash("sha256").update(bytes).digest("hex");
		let executableOk = true;
		// The executable bit is a property of a POSIX file; Windows has none to compare.
		if (process.platform !== "win32") executableOk = (((await stat(path)).mode & 0o111) !== 0) === wantsExecutable;
		if (hash !== (wantsExecutable ? expected.slice(0, -EXECUTABLE_SUFFIX.length) : expected) || !executableOk) found.push(`changed:${relative}`);
	}
	for (const relative of await listFiles(join(releaseDir, "factory"), new Set(["node_modules"]))) {
		if (files[`factory/${relative}`] === undefined) found.push(`extra:factory/${relative}`);
	}
	if (!(await readFile(join(releaseDir, NODE_MODULES_MARKER)).then(() => true, () => false))) found.push("nodeModules:missing");
	return found;
}
